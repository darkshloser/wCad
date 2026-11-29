// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { Pool, PoolClient } from 'pg';
import type { BBox } from '@wcad/geo-core';
import {
  type Change,
  type NewElement,
  ELEMENTS_MEDIA_TYPE,
  WORKING_SET_LIMIT,
  compactCurve,
  encodeElements,
  textProblem,
} from '@wcad/store-contract';
import { PostgresStore, ProjectRegistry, decodeEwkb, fromHex } from '@wcad/store-postgis';
import { cellLod, isInPyramid, tileBBox } from '@wcad/tiling';
import {
  type Permission,
  type Principal,
  type TokenVerifier,
  type UserContext,
  asService,
  bearerToken,
  isRole,
  transactionPool,
  userScopedPool,
  withUser,
} from '@wcad/access';
import {
  type ApiRequest,
  type ApiResponse,
  HttpError,
  Router,
  bbox,
  fromDatabaseError,
  idParam,
  obj,
  ok,
  str,
} from './http.ts';
import { type CellCache, MemoryCellCache, ReplicaBehind, cellKey, gzip } from './cells.ts';
import { type ImportSettings, addImportRoutes, removeProjectUploads } from './imports.ts';
import { type Directory, KeycloakError } from './keycloak.ts';
import { CONSENT_VERSION, RateLimiter, parseRegistration } from './registration.ts';

/**
 * The wCAD API (knowledge/access-control-spec.md).
 *
 * Every authenticated request:
 *   1. verifies the Keycloak token (signature, issuer, audience, expiry);
 *   2. maps the token's subject to a wCAD user id (cached briefly);
 *   3. runs its database work as that user under row-level security — `withUser` for SQL written
 *      here, `userScopedPool` for the PostGIS store — so the database enforces the rights even if
 *      this code had a bug. Project routes also check the permission first, for a clear 403.
 */

export interface ApiDeps {
  readonly pool: Pool;
  /** Read-only replica for read routes (performance spec N); defaults to `pool`. */
  readonly readPool?: Pool;
  readonly verify: TokenVerifier;
  readonly directory: Directory;
  readonly fallbackExtent: BBox;
  /** Upload and import settings (import-into-project spec); routes are off without them. */
  readonly imports?: ImportSettings;
  /** Built cells of the editable copy (performance spec S); in memory when not given. */
  readonly cellCache?: CellCache;
  /** Clock for tests. */
  readonly now?: () => number;
}

export interface Auth {
  readonly principal: Principal;
  readonly ctx: UserContext;
}

const USER_CACHE_MS = 5 * 60_000;
/** Project rights per user (performance spec B). The database still enforces them on every query. */
const RIGHTS_CACHE_MS = 30_000;
const MAX_QUERY_LIMIT = 20_000;
const READ = { readOnly: true } as const;
const MAX_EXACT_IDS = 2_000;
const MAX_CHANGES = 5_000;

export function createApi(deps: ApiDeps): (req: ApiRequest) => Promise<ApiResponse> {
  const { pool, verify, directory } = deps;
  const readPool = deps.readPool ?? pool;
  const now = deps.now ?? Date.now;
  const registry = new ProjectRegistry(pool, deps.fallbackExtent);
  const userCache = new Map<string, { id: string; email: string | null; name: string | null; at: number }>();
  const registrations = new RateLimiter(5, 10 * 60_000);
  const cellCache = deps.cellCache ?? new MemoryCellCache();

  async function authenticate(req: ApiRequest): Promise<Auth> {
    const token = bearerToken(req.headers['authorization']);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in required.');
    let principal: Principal;
    try {
      principal = await verify(token);
    } catch {
      throw new HttpError(401, 'invalid_token', 'Your session has expired. Sign in again.');
    }
    const cached = userCache.get(principal.subject);
    let userId: string;
    if (cached && now() - cached.at < USER_CACHE_MS && cached.email === principal.email && cached.name === principal.name) {
      userId = cached.id;
    } else {
      userId = await asService(pool, async (c) =>
        String(
          (await c.query('SELECT app_upsert_user($1, $2, $3) AS id', [principal.subject, principal.email, principal.name]))
            .rows[0].id,
        ),
      );
      userCache.set(principal.subject, { id: userId, email: principal.email, name: principal.name, at: now() });
    }
    return { principal, ctx: { userId, groups: principal.groups, isAdmin: principal.isAdmin } };
  }

  const rightsCache = new Map<string, { perms: ReadonlySet<string>; at: number }>();
  const forgetRights = (projectId?: string) => {
    if (!projectId) return rightsCache.clear();
    for (const k of rightsCache.keys()) if (k.endsWith(`:${projectId}`)) rightsCache.delete(k);
  };

  async function checkProject(auth: Auth, c: PoolClient, projectId: string, perm: Permission): Promise<void> {
    const key = `${auth.ctx.userId}:${auth.ctx.isAdmin ? 'a' : ''}${auth.ctx.groups.join(',')}:${projectId}`;
    let entry = rightsCache.get(key);
    if (!entry || now() - entry.at > RIGHTS_CACHE_MS) {
      const r = await c.query('SELECT app_permissions($1) AS p', [projectId]);
      entry = { perms: new Set((r.rows[0]?.p as string[] | null) ?? []), at: now() };
      rightsCache.set(key, entry);
    }
    if (!entry.perms.has('view')) throw new HttpError(404, 'not_found', 'Project not found.');
    if (!entry.perms.has(perm)) throw new HttpError(403, 'forbidden', 'You do not have permission to do that.');
  }

  /**
   * Runs `fn` as the user after checking a project permission, in ONE transaction (performance
   * spec B). 404 hides projects you can't see. Read routes may run on the replica (N).
   */
  async function inProject<T>(
    auth: Auth,
    projectId: string,
    perm: Permission,
    fn: (c: PoolClient) => Promise<T>,
    opts: { readOnly?: boolean } = {},
  ): Promise<T> {
    return withUser(
      opts.readOnly ? readPool : pool,
      auth.ctx,
      async (c) => {
        await checkProject(auth, c, projectId, perm);
        return fn(c);
      },
      opts,
    );
  }

  /** inProject with the PostGIS store running inside the same transaction. */
  async function withStore<T>(
    auth: Auth,
    projectId: string,
    perm: Permission,
    fn: (store: PostgresStore, c: PoolClient) => Promise<T>,
    opts: { readOnly?: boolean } = {},
  ): Promise<T> {
    return inProject(
      auth,
      projectId,
      perm,
      async (c) => {
        const db = transactionPool(c);
        const project = await registry.get(projectId, db);
        if (!project) throw new HttpError(404, 'not_found', 'Project not found.');
        return fn(new PostgresStore(db, project.scheme, project.info.srid, { attributesViaFunction: true }), c);
      },
      opts,
    );
  }

  const router = new Router();
  const authed = (h: (req: ApiRequest, auth: Auth) => Promise<ApiResponse>) => async (req: ApiRequest) =>
    h(req, await authenticate(req));

  // ------------------------------------------------------------------------- health

  router.add('GET', '/health', async () => {
    await pool.query('SELECT 1');
    return ok({ status: 'ok', service: 'api' });
  });

  // ------------------------------------------------------------------------- registration

  router.add('POST', '/register', async (req) => {
    if (!registrations.allow(req.ip)) {
      throw new HttpError(429, 'rate_limited', 'Too many registration attempts. Try again in a few minutes.');
    }
    const parsed = parseRegistration(req.body);
    if (!parsed.ok) return { status: 400, body: { error: 'invalid', field: parsed.field, message: parsed.message } };
    const r = parsed.value;
    let subject: string;
    try {
      subject = await directory.createUser(r);
    } catch (err) {
      if (err instanceof KeycloakError) {
        const field = err.status === 409 ? 'email' : err.status === 400 ? 'password' : undefined;
        return { status: err.status === 409 || err.status === 400 ? err.status : 502, body: { error: 'registration_failed', field, message: err.message } };
      }
      throw err;
    }
    const name = [r.firstName, r.lastName].filter(Boolean).join(' ');
    await asService(pool, (c) => c.query('SELECT app_register_user($1, $2, $3, $4)', [subject, r.email, name, CONSENT_VERSION]));
    return ok({ status: 'registered', email: r.email }, 201);
  });

  // ------------------------------------------------------------------------- me

  router.add('GET', '/me', authed(async (_req, auth) => {
    return ok({
      id: auth.ctx.userId,
      email: auth.principal.email,
      name: auth.principal.name,
      groups: auth.principal.groups,
      isAdmin: auth.principal.isAdmin,
    });
  }));

  router.add('GET', '/me/export', authed(async (_req, auth) => {
    const data = await withUser(pool, auth.ctx, async (c) => (await c.query('SELECT app_my_export() AS x')).rows[0].x);
    return ok(data);
  }));

  router.add('DELETE', '/me', authed(async (_req, auth) => {
    await withUser(pool, auth.ctx, (c) => c.query('SELECT app_erase_me()'));
    userCache.delete(auth.principal.subject);
    return ok({ status: 'erased' });
  }));

  // ------------------------------------------------------------------------- projects

  router.add('GET', '/projects', authed(async (_req, auth) => {
    const rows = await withUser(pool, auth.ctx, async (c) =>
      (
        await c.query(
          `SELECT p.id::text AS id, p.name, p.crs_code AS crs, p.created_at, app_permissions(p.id) AS permissions
             FROM projects p ORDER BY lower(p.name), p.id`,
        )
      ).rows,
    );
    return ok({ projects: rows });
  }));

  router.add('POST', '/projects', authed(async (req, auth) => {
    const b = obj(req.body);
    const name = str(b['name'], 'Name', { max: 120 });
    const crs = str(b['crs'], 'CRS', { max: 40 });
    if (!/^EPSG:\d{4,6}$/.test(crs)) throw new HttpError(400, 'bad_request', 'CRS must be an EPSG code such as EPSG:7801.');
    const id = await withUser(pool, auth.ctx, async (c) =>
      String((await c.query('SELECT app_create_project($1, $2) AS id', [name, crs])).rows[0].id),
    );
    return ok({ id, name, crs }, 201);
  }));

  router.add('GET', '/projects/:id', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    return ok(
      await inProject(auth, id, 'view', async (c) => {
        const row = (
          await c.query(
            `SELECT p.id::text AS id, p.name, p.crs_code AS crs, p.created_at, p.edit_seq::text AS "editSeq", p.tile_epoch::text AS "tileEpoch",
                    app_permissions(p.id) AS permissions,
                    CASE WHEN p.data_extent IS NULL THEN NULL
                         ELSE ARRAY[ST_XMin(p.data_extent::box3d), ST_YMin(p.data_extent::box3d),
                                    ST_XMax(p.data_extent::box3d), ST_YMax(p.data_extent::box3d)] END AS "dataExtent"
               FROM projects p WHERE p.id = $1`,
            [id],
          )
        ).rows[0];
        // Zoom to data (selection spec §4.3): all objects; null for an empty project.
        if (!(row.permissions as string[]).includes('view_geometry')) row.dataExtent = null;
        // Tile grid parameters, so the client builds the same grid as the tile service.
        let tiling: { srid: number; extent: BBox } | null = null;
        if ((row.permissions as string[]).includes('view_geometry')) {
          registry.invalidate(id);
          const p = await registry.get(id, transactionPool(c));
          if (p) tiling = { srid: p.info.srid, extent: p.info.extent };
        }
        return { ...row, tiling };
      }),
    );
  }));

  router.add('PATCH', '/projects/:id', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const name = str(obj(req.body)['name'], 'Name', { max: 120 });
    await inProject(auth, id, 'manage', async (c) => {
      await c.query('UPDATE projects SET name = $2 WHERE id = $1', [id, name]);
      await c.query("SELECT app_audit($1, 'project.renamed', NULL, $2)", [id, { name }]);
    });
    return ok({ id, name });
  }));

  router.add('DELETE', '/projects/:id', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    await inProject(auth, id, 'delete', async (c) => {
      await c.query("SELECT app_audit($1, 'project.deleted', NULL, NULL)", [id]);
      const r = await c.query('DELETE FROM projects WHERE id = $1', [id]);
      if (r.rowCount !== 1) throw new HttpError(403, 'forbidden', 'You do not have permission to do that.');
    });
    registry.invalidate(id);
    forgetRights(id);
    // Uploaded import files hold the customer's data too (import spec §2.7).
    if (deps.imports) await removeProjectUploads(deps.imports.objectStore, id);
    return ok({ status: 'deleted' });
  }));

  // ------------------------------------------------------------------------- members

  router.add('GET', '/projects/:id/members', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const rows = await inProject(auth, id, 'view', async (c) =>
      (await c.query('SELECT * FROM app_project_members($1)', [id])).rows,
    );
    return ok({
      members: rows.map((r) => ({
        principalType: r.principal_type,
        principal: r.principal,
        role: r.role,
        email: r.email,
        name: r.display_name,
        addedAt: r.added_at,
      })),
    });
  }));

  router.add('GET', '/projects/:id/groups', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    await inProject(auth, id, 'manage', async () => undefined);
    return ok({ groups: await directory.listGroups() });
  }));

  router.add('POST', '/projects/:id/members', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const b = obj(req.body);
    const role = b['role'];
    if (!isRole(role)) throw new HttpError(400, 'bad_request', 'Unknown role.');
    const type = b['type'] === 'group' ? 'group' : 'user';

    const member = await inProject(auth, id, 'manage', async (c) => {
      let principal: string;
      let label: string;
      if (type === 'group') {
        principal = str(b['group'], 'Group', { max: 200 });
        const groups = await directory.listGroups();
        if (!groups.includes(principal)) throw new HttpError(404, 'not_found', `There is no group called "${principal}".`);
        label = principal;
      } else {
        const email = str(b['email'], 'Email', { max: 254 }).toLowerCase();
        const found = (await c.query('SELECT id::text FROM app_find_user($1, $2)', [id, email])).rows[0];
        if (found) {
          principal = found.id as string;
        } else {
          // Not signed in to wCAD yet: look the person up in Keycloak and register them here.
          const kc = await directory.findUserByEmail(email);
          if (!kc) throw new HttpError(404, 'not_found', 'No account with that email. Ask them to register first.');
          principal = String((await c.query('SELECT app_upsert_user($1, $2, $3) AS id', [kc.id, kc.email, kc.name])).rows[0].id);
        }
        label = email;
      }
      await c.query(
        'INSERT INTO project_members (project_id, principal_type, principal, role, added_by) VALUES ($1, $2, $3, $4, $5)',
        [id, type, principal, role, auth.ctx.userId],
      );
      await c.query("SELECT app_audit($1, 'member.added', NULL, $2)", [id, { type, principal, role }]);
      return { principalType: type, principal, role, label };
    });
    forgetRights(id);
    return ok(member, 201);
  }));

  router.add('PATCH', '/projects/:id/members/:type/:principal', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const type = req.params['type'] === 'group' ? 'group' : 'user';
    const principal = req.params['principal']!;
    const role = obj(req.body)['role'];
    if (!isRole(role)) throw new HttpError(400, 'bad_request', 'Unknown role.');
    await inProject(auth, id, 'manage', async (c) => {
      const r = await c.query(
        'UPDATE project_members SET role = $4 WHERE project_id = $1 AND principal_type = $2 AND principal = $3',
        [id, type, principal, role],
      );
      if (r.rowCount !== 1) throw new HttpError(404, 'not_found', 'Member not found.');
      await c.query("SELECT app_audit($1, 'member.role_changed', NULL, $2)", [id, { type, principal, role }]);
    });
    forgetRights(id);
    return ok({ principalType: type, principal, role });
  }));

  router.add('DELETE', '/projects/:id/members/:type/:principal', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const type = req.params['type'] === 'group' ? 'group' : 'user';
    const principal = req.params['principal']!;
    await inProject(auth, id, 'manage', async (c) => {
      const r = await c.query('DELETE FROM project_members WHERE project_id = $1 AND principal_type = $2 AND principal = $3', [
        id,
        type,
        principal,
      ]);
      if (r.rowCount !== 1) throw new HttpError(404, 'not_found', 'Member not found.');
      await c.query("SELECT app_audit($1, 'member.removed', NULL, $2)", [id, { type, principal }]);
    });
    forgetRights(id);
    return ok({ status: 'removed' });
  }));

  // ------------------------------------------------------------------------- objects

  router.add('POST', '/projects/:id/query', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const b = obj(req.body);
    const box = bbox(b['bbox']);
    const limit = Math.min(Number(b['limit'] ?? 5_000) || 5_000, MAX_QUERY_LIMIT);
    const elements = await withStore(auth, id, 'view_geometry', (store) => store.queryBBox(id, box, { limit }), READ);
    return ok({ elements });
  }));

  // The working copy (performance spec H, P, I, G): bounded, optionally excluding an area the
  // client already holds, and in the binary wire format when the client asks for it.
  router.add('POST', '/projects/:id/working-set', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const b = obj(req.body);
    const box = bbox(b['bbox']);
    const exclude = b['exclude'] === undefined || b['exclude'] === null ? undefined : bbox(b['exclude']);
    const limit = Math.min(Math.max(1, Number(b['limit'] ?? WORKING_SET_LIMIT) || WORKING_SET_LIMIT), WORKING_SET_LIMIT);
    const result = await withStore(
      auth,
      id,
      'view_geometry',
      (store) => store.workingSet(id, box, { limit, ...(exclude ? { exclude } : {}) }),
      READ,
    );
    const elements = result.elements.map(compactCurve);
    if ((req.headers['accept'] ?? '').includes(ELEMENTS_MEDIA_TYPE)) {
      return { status: 200, body: encodeElements({ truncated: result.truncated, elements }), contentType: ELEMENTS_MEDIA_TYPE };
    }
    return ok({ truncated: result.truncated, elements });
  }));

  // One cell of the editable copy (performance spec S, U, X): a tile of the project's pyramid,
  // built once per project version, kept compressed in the shared cache and in the browser.
  router.add('GET', '/projects/:id/cells/:z/:x/:y', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const [z, x, y] = (['z', 'x', 'y'] as const).map((k) => Number(req.params[k]));
    const v = req.query.get('v') ?? '';
    const e = req.query.get('e') ?? '';
    if (![z, x, y].every((n) => Number.isSafeInteger(n) && n! >= 0) || !/^\d{1,18}$/.test(v) || !/^\d{1,18}$/.test(e)) {
      throw new HttpError(400, 'bad_request', 'A cell is /cells/z/x/y?v=<edit counter>&e=<tile epoch>.');
    }
    const tile = { z: z!, x: x!, y: y! };
    const build = (readOnly: boolean) =>
      inProject(
        auth,
        id,
        'view_geometry',
        async (c) => {
          const db = transactionPool(c);
          let project = await registry.get(id, db);
          // The registry keeps projects a minute; a client that saw a newer import re-reads it.
          if (project && BigInt(e) > BigInt(project.info.tileEpoch)) {
            registry.invalidate(id);
            project = await registry.get(id, db);
          }
          if (!project) throw new HttpError(404, 'not_found', 'Project not found.');
          if (e !== project.info.tileEpoch) {
            throw new HttpError(409, 'stale_epoch', 'The project changed (an import or undo); reload it.');
          }
          if (!isInPyramid(project.scheme, tile)) throw new HttpError(404, 'not_found', 'Cell outside the project.');
          const lod = cellLod(project.scheme, tile.z);
          const key = cellKey(id, e, tile.z, tile.x, tile.y, lod, v);
          const cached = await cellCache.get(key);
          if (cached) return { bytes: cached, hit: true };
          // The answer must be at least as new as `v`: a read copy that is behind cannot build it.
          const seq = (await c.query('SELECT edit_seq::text AS s FROM projects WHERE id = $1', [id])).rows[0]?.s as string | undefined;
          if (seq !== undefined && BigInt(seq) < BigInt(v)) {
            if (readOnly) throw new ReplicaBehind();
            throw new HttpError(409, 'stale_version', 'That version of the project does not exist yet.');
          }
          const store = new PostgresStore(db, project.scheme, project.info.srid, { attributesViaFunction: true });
          const r = await store.cell(id, tileBBox(project.scheme, tile), { limit: WORKING_SET_LIMIT, lod });
          const bytes = new Uint8Array(await gzip(encodeElements({ truncated: r.truncated, elements: r.elements.map(compactCurve) }), { level: 6 }));
          await cellCache.set(key, bytes);
          return { bytes, hit: false };
        },
        readOnly ? READ : {},
      );
    let result: { bytes: Uint8Array; hit: boolean };
    try {
      result = await build(true);
    } catch (err) {
      if (!(err instanceof ReplicaBehind)) throw err;
      result = await build(false);
    }
    return {
      status: 200,
      body: result.bytes,
      contentType: ELEMENTS_MEDIA_TYPE,
      gzipped: true,
      // The address carries the version: the browser may keep it (performance spec S).
      headers: { 'cache-control': 'private, max-age=31536000, immutable', 'x-wcad-cache': result.hit ? 'hit' : 'miss' },
    };
  }));

  router.add('POST', '/projects/:id/exact', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const raw = obj(req.body)['ids'];
    if (!Array.isArray(raw) || raw.length > MAX_EXACT_IDS) throw new HttpError(400, 'bad_request', `ids must be an array of at most ${MAX_EXACT_IDS}.`);
    const ids = raw.map((v) => idParam(String(v), 'element id'));
    const elements = await withStore(auth, id, 'view_geometry', async (store) => (await store.getExact(ids)).filter((e) => e.projectId === id), READ);
    return ok({ elements });
  }));

  router.add('POST', '/projects/:id/snap', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const b = obj(req.body);
    const box = bbox(b['bbox']);
    const limit = Math.min(Number(b['limit'] ?? 500) || 500, 2_000);
    return ok({ candidates: await withStore(auth, id, 'view_geometry', (store) => store.snapCandidates(id, box, limit), READ) });
  }));

  router.add('GET', '/projects/:id/count', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    return ok({ count: await withStore(auth, id, 'view_geometry', (store) => store.count(id), READ) });
  }));

  // Colleagues' edits since the client's last look (performance spec O).
  router.add('GET', '/projects/:id/changes', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const since = req.query.get('since') ?? '0';
    if (!/^\d{1,18}$/.test(since)) throw new HttpError(400, 'bad_request', 'since must be a change number.');
    const area = req.query.get('bbox');
    const box = area ? bbox(area.split(',').map(Number)) : undefined;
    const result = await withStore(auth, id, 'view_geometry', (store) => store.changesSince(id, since, box ? { bbox: box } : {}), READ);
    return ok(result);
  }));

  router.add('GET', '/projects/:id/elements/:eid/metadata', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const eid = idParam(req.params['eid'], 'element id');
    // Not read-only: element_metadata() writes the audit entry for the read.
    return ok({ metadata: (await withStore(auth, id, 'view_attributes', (store) => store.getMetadata(eid))) ?? null });
  }));

  // ------------------------------------------------------------------------- blocks (block-management spec)

  // The project's block definitions with their reference counts (spec §6): everyone who sees the
  // drawing. Attribute tags only; prompts and defaults are for Owners.
  router.add('GET', '/projects/:id/blocks', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const rows = await inProject(
      auth,
      id,
      'view_geometry',
      async (c) =>
        (
          await c.query(
            `SELECT b.id::text AS id, b.name, b.entity_count,
                    coalesce((b.definition->>'incomplete')::boolean, true) AS incomplete,
                    coalesce((SELECT array_agg(a->>'tag') FROM jsonb_array_elements(b.definition->'attributeDefinitions') a), '{}') AS tags,
                    (SELECT count(*) FROM elements e
                      WHERE e.project_id = b.project_id AND e.block_id = b.id AND e.deleted_at IS NULL)::int AS refs
               FROM block_definitions b
              WHERE b.project_id = $1
              ORDER BY lower(b.name)`,
            [id],
          )
        ).rows,
      READ,
    );
    return ok({
      blocks: rows.map((r) => ({
        id: r.id,
        name: r.name,
        references: Number(r.refs),
        entityCount: Number(r.entity_count),
        incomplete: r.incomplete === true,
        attributeTags: r.tags ?? [],
      })),
    });
  }));

  // Exact definitions for drawing references (spec §2.1, §4). Definitions from before this change
  // are "incomplete": their stored outline is sent as plain lines and points instead.
  router.add('POST', '/projects/:id/block-definitions', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const raw = obj(req.body)['ids'];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) throw new HttpError(400, 'bad_request', 'ids must list 1–500 block ids.');
    const ids = raw.map((v) => idParam(String(v), 'block id'));
    const rows = await inProject(
      auth,
      id,
      'view_geometry',
      async (c) =>
        (
          await c.query(
            `SELECT b.id::text AS id, b.name, b.definition,
                    CASE WHEN coalesce((b.definition->>'incomplete')::boolean, true) AND b.geometry IS NOT NULL
                         THEN (SELECT array_agg(encode(ST_AsEWKB(d.geom), 'hex')) FROM ST_Dump(b.geometry) d) END AS outline
               FROM block_definitions b
              WHERE b.project_id = $1 AND b.id = ANY($2::bigint[])`,
            [id, ids],
          )
        ).rows,
      READ,
    );
    return ok({
      definitions: rows.map((r) => {
        const def = (r.definition ?? {}) as Record<string, unknown>;
        const outline = ((r.outline as string[] | null) ?? []).map((hex) => {
          const g = decodeEwkb(fromHex(hex));
          const kind = g.type === 'Point' ? 'point' : g.type === 'Polygon' ? 'polygon' : 'polyline';
          return { kind, coords: g.coordinates.map((c) => [c[0], c[1], 0]) };
        });
        return {
          id: r.id,
          name: r.name,
          incomplete: def['incomplete'] !== false,
          basePoint: def['basePoint'] ?? [0, 0, 0],
          entities: def['incomplete'] === false ? (def['entities'] ?? []) : outline,
          attributeDefinitions: def['attributeDefinitions'] ?? [],
        };
      }),
    });
  }));

  // A block reference's ATTRIB values (spec §5): Owners only; the database checks and audits.
  router.add('GET', '/projects/:id/elements/:eid/block-attributes', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const eid = idParam(req.params['eid'], 'element id');
    const value = await inProject(auth, id, 'delete', async (c) =>
      (await c.query('SELECT app_block_attributes($1, $2) AS a', [id, eid])).rows[0]?.a ?? null,
    );
    return ok({ attributes: value ?? [] });
  }));

  router.add('POST', '/projects/:id/commit', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const raw = obj(req.body)['changes'];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CHANGES) {
      throw new HttpError(400, 'bad_request', `changes must be a non-empty array of at most ${MAX_CHANGES}.`);
    }
    // One transaction for the check, the write, the change log and the audit entry (spec B).
    const result = await withStore(auth, id, 'edit', async (store, c) => {
      const defaultLayer = String(
        (await c.query("SELECT id FROM layers WHERE project_id = $1 ORDER BY (name = 'default') DESC, id LIMIT 1", [id])).rows[0]?.id ?? '',
      );
      const changes = raw.map((ch) => normalizeChange(ch, id, defaultLayer));
      // Updates and deletes may only touch this project's objects.
      const touched = changes.filter((ch) => ch.op !== 'create').map((ch) => (ch as { id: string }).id);
      if (touched.length > 0) {
        const found = (await c.query('SELECT id::text FROM elements WHERE project_id = $1 AND id = ANY ($2::bigint[])', [id, touched])).rows;
        if (found.length !== new Set(touched).size) throw new HttpError(404, 'not_found', 'Some objects are not in this project.');
      }
      const r = await store.commit(id, changes);
      const attributeChanges = changes.filter((ch) => ch.op !== 'delete' && ch.element.metadata !== undefined);
      if (r.ok && attributeChanges.length > 0) {
        await c.query("SELECT app_audit($1, 'attributes.changed', NULL, $2)", [id, { count: attributeChanges.length, ids: r.ids }]);
      }
      return r;
    });
    return ok(result);
  }));

  // ------------------------------------------------------------------------- GDPR

  router.add('GET', '/projects/:id/audit', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const limit = Number(req.query.get('limit') ?? 200) || 200;
    const rows = await inProject(auth, id, 'gdpr', async (c) => (await c.query('SELECT * FROM app_audit_entries($1, $2)', [id, limit])).rows);
    return ok({ entries: rows });
  }));

  router.add('POST', '/projects/:id/gdpr/search', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const term = str(obj(req.body)['term'], 'Search term', { min: 3, max: 200 });
    const rows = await inProject(auth, id, 'gdpr', async (c) =>
      (await c.query('SELECT element_id::text, kind, metadata FROM app_gdpr_search($1, $2)', [id, term])).rows,
    );
    return ok({ results: rows });
  }));

  router.add('POST', '/projects/:id/gdpr/erase', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const raw = obj(req.body)['elementIds'];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5_000) throw new HttpError(400, 'bad_request', 'elementIds must be a non-empty array.');
    const ids = raw.map((v) => idParam(String(v), 'element id'));
    const n = await inProject(auth, id, 'gdpr', async (c) =>
      (await c.query('SELECT app_gdpr_erase($1, $2::bigint[]) AS n', [id, ids])).rows[0].n as number,
    );
    return ok({ erased: n });
  }));

  // ------------------------------------------------------------------------- import into project

  if (deps.imports) {
    addImportRoutes(
      router,
      authed as unknown as Parameters<typeof addImportRoutes>[1],
      inProject as unknown as Parameters<typeof addImportRoutes>[2],
      deps.imports,
    );
  }

  // ------------------------------------------------------------------------- dispatch

  return async (req: ApiRequest): Promise<ApiResponse> => {
    const match = router.match(req.method, req.path);
    if (match.kind === 'not-found') return { status: 404, body: { error: 'not_found', message: 'No such endpoint.' } };
    if (match.kind === 'method-not-allowed') return { status: 405, body: { error: 'method_not_allowed' } };
    try {
      return await match.handler({ ...req, params: match.params });
    } catch (err) {
      const http = err instanceof HttpError ? err : fromDatabaseError(err);
      if (http) return { status: http.status, body: { error: http.code, message: http.message } };
      console.error('[api] unexpected error', err);
      return { status: 500, body: { error: 'internal', message: 'Something went wrong.' } };
    }
  };
}

/** Validates one change from the client and pins it to this project and a real layer id. */
function normalizeChange(raw: unknown, projectId: string, defaultLayer: string): Change {
  const ch = obj(raw);
  const op = ch['op'];
  const version = (v: unknown) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'bad_request', 'baseVersion must be a positive integer.');
    return n;
  };
  if (op === 'delete') {
    return { op: 'delete', id: idParam(String(ch['id']), 'element id'), baseVersion: version(ch['baseVersion']) };
  }
  const el = obj(ch['element']);
  // 'default' (what the client uses before it knows layer ids) means the project's default layer.
  const resolveLayer = (v: unknown) => (v === undefined || v === 'default' ? defaultLayer : idParam(String(v), 'layer id'));
  // Texts (text spec §1, §5): 1–100 characters and valid parameters; other kinds carry no text.
  const checkText = (kind: unknown) => {
    if (kind === 'text' || el['text'] !== undefined) {
      const problem = textProblem(el['text'], el['params'] as Record<string, number> | undefined);
      if (problem) throw new HttpError(400, 'bad_request', problem);
    }
  };
  if (op === 'create') {
    const layerId = resolveLayer(el['layerId']);
    if (!layerId) throw new HttpError(400, 'bad_request', 'The project has no layer.');
    if (el['kind'] !== 'text') delete el['text'];
    checkText(el['kind']);
    return { op: 'create', element: { ...(el as unknown as NewElement), projectId, layerId } };
  }
  if (op === 'update') {
    // A new content comes with the text's parameters, so both are checked together.
    checkText(el['kind']);
    // An update moves an object to another layer only when it says so.
    const element: Partial<NewElement> = { ...(el as Partial<NewElement>), projectId };
    if (el['layerId'] !== undefined) (element as { layerId?: string }).layerId = resolveLayer(el['layerId']);
    return { op: 'update', id: idParam(String(ch['id']), 'element id'), baseVersion: version(ch['baseVersion']), element };
  }
  throw new HttpError(400, 'bad_request', 'op must be create, update or delete.');
}
