// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { PoolClient } from 'pg';
import { PostgresStore, ProjectRegistry } from '@wcad/store-postgis';
import { type Permission, type Principal, asService, bearerToken, transactionPool, withUser } from '@wcad/access';
import { type ApiRequest, type ApiResponse, HttpError, Router, fromDatabaseError, ok } from './http.ts';
import { MemoryCellCache } from './cells.ts';
import { addAccountRoutes } from './routes/account.ts';
import { addBlockRoutes } from './routes/blocks.ts';
import { addCellRoutes } from './routes/cells.ts';
import type { ApiDeps, Auth, RouteContext } from './routes/context.ts';
import { addGdprRoutes } from './routes/gdpr.ts';
import { addImportRoutes } from './routes/imports.ts';
import { addMemberRoutes } from './routes/members.ts';
import { addObjectRoutes } from './routes/objects.ts';
import { addProjectRoutes } from './routes/projects.ts';

export type { ApiDeps, Auth } from './routes/context.ts';

/**
 * The wCAD API (knowledge/access-control-spec.md). This file signs users in, checks project
 * rights and wires the routes; each area's routes are in routes/ (see apps/api/README.md).
 *
 * Every authenticated request:
 *   1. verifies the Keycloak token (signature, issuer, audience, expiry);
 *   2. maps the token's subject to a wCAD user id (cached briefly);
 *   3. runs its database work as that user under row-level security — `withUser` for SQL written
 *      here, `userScopedPool` for the PostGIS store — so the database enforces the rights even if
 *      this code had a bug. Project routes also check the permission first, for a clear 403.
 */

const USER_CACHE_MS = 5 * 60_000;
/** Project rights per user (performance spec B). The database still enforces them on every query. */
const RIGHTS_CACHE_MS = 30_000;

export function createApi(deps: ApiDeps): (req: ApiRequest) => Promise<ApiResponse> {
  const { pool, verify } = deps;
  const readPool = deps.readPool ?? pool;
  const now = deps.now ?? Date.now;
  const registry = new ProjectRegistry(pool, deps.fallbackExtent);
  const userCache = new Map<string, { id: string; email: string | null; name: string | null; at: number }>();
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

  // inProject and withStore are described on RouteContext (routes/context.ts).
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

  router.add('GET', '/health', async () => {
    await pool.query('SELECT 1');
    return ok({ status: 'ok', service: 'api' });
  });

  const ctx: RouteContext = {
    router,
    deps,
    registry,
    cellCache,
    authed,
    inProject,
    withStore,
    forgetRights,
    forgetUser: (subject) => userCache.delete(subject),
  };
  addAccountRoutes(ctx);
  addProjectRoutes(ctx);
  addMemberRoutes(ctx);
  addObjectRoutes(ctx);
  addCellRoutes(ctx);
  addBlockRoutes(ctx);
  addGdprRoutes(ctx);
  if (deps.imports) addImportRoutes(ctx, deps.imports);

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
