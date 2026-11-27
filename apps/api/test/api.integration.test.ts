// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
/**
 * The API end to end against a real database (access-control spec). Tokens are replaced by a
 * stand-in verifier and Keycloak by an in-memory directory, so what is under test is the API's own
 * logic plus the database's enforcement — the two things wCAD owns.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Principal } from '@wcad/access';
import { type TestDb, startTestDb } from '../../../packages/access/test/testDb.ts';
import { createApi } from '../src/app.ts';
import type { ApiResponse } from '../src/http.ts';
import { type Directory, KeycloakError, type NewKeycloakUser } from '../src/keycloak.ts';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expireImportFiles, uploadFile } from '../src/imports.ts';

let db: TestDb;
let handle: ReturnType<typeof createApi>;
const created: NewKeycloakUser[] = [];

/** "Bearer <name>" is the test token; the verifier turns it into that user. */
const principals: Record<string, Principal> = {};
const person = (name: string, extra: Partial<Principal> = {}): Principal =>
  (principals[name] = { subject: `api-sub-${name}`, email: `${name}@api.test`, name, groups: [], isAdmin: false, ...extra });

const directory: Directory = {
  async createUser(u) {
    if (u.email === 'taken@api.test') throw new KeycloakError(409, 'An account with this email already exists.');
    created.push(u);
    return `kc-${u.email}`;
  },
  async findUserByEmail(email) {
    return email === 'newcomer@api.test' ? { id: 'kc-newcomer', email, name: 'New Comer' } : null;
  },
  async listGroups() {
    return ['GIS team', 'Survey team'];
  },
};

let ip = 0;
async function call(who: string | null, method: string, path: string, body?: unknown): Promise<ApiResponse> {
  return handle({
    method,
    path: path.split('?')[0]!,
    params: {},
    query: new URLSearchParams(path.split('?')[1] ?? ''),
    headers: who ? { authorization: `Bearer ${who}` } : {},
    body,
    ip: `10.0.0.${ip++ % 250}`,
  });
}
const b = (r: ApiResponse) => r.body as Record<string, any>;

let P = '';
let STORE = '';

beforeAll(async () => {
  db = await startTestDb();
  STORE = await mkdtemp(join(tmpdir(), 'wcad-store-'));
  for (const n of ['owner', 'editor', 'viewer', 'outsider']) person(n);
  person('admin', { isAdmin: true });
  person('grouped', { groups: ['Survey team'] });
  handle = createApi({
    pool: db.app,
    verify: async (token) => {
      const p = principals[token];
      if (!p) throw new Error('bad token');
      return p;
    },
    directory,
    fallbackExtent: [490_000, 4_640_000, 510_000, 4_660_000],
    // Small chunks and limit, so the upload rules are exercised with tiny bodies.
    imports: { objectStore: STORE, maxBytes: 1000, chunkBytes: 16 },
  });
}, 240_000);

afterAll(async () => {
  await db?.stop();
  if (STORE) await rm(STORE, { recursive: true, force: true });
});

describe('authentication', () => {
  it('rejects missing and invalid tokens', async () => {
    expect((await call(null, 'GET', '/projects')).status).toBe(401);
    expect((await call('forged', 'GET', '/projects')).status).toBe(401);
  });

  it('/me reflects the token', async () => {
    const r = await call('grouped', 'GET', '/me');
    expect(r.status).toBe(200);
    expect(b(r)).toMatchObject({ email: 'grouped@api.test', groups: ['Survey team'], isAdmin: false });
  });
});

describe('projects', () => {
  it('creating a project makes you its owner', async () => {
    const r = await call('owner', 'POST', '/projects', { name: 'Survey 2026', crs: 'EPSG:7801' });
    expect(r.status).toBe(201);
    P = b(r).id;
    const list = b(await call('owner', 'GET', '/projects')).projects;
    expect(list.map((p: any) => p.id)).toEqual([P]);
    expect(list[0].permissions).toContain('manage');
  });

  it('rejects a bad CRS', async () => {
    expect((await call('owner', 'POST', '/projects', { name: 'x', crs: 'WGS84' })).status).toBe(400);
  });

  it('outsiders neither see nor reach it', async () => {
    expect(b(await call('outsider', 'GET', '/projects')).projects).toEqual([]);
    expect((await call('outsider', 'GET', `/projects/${P}/members`)).status).toBe(404);
    expect((await call('outsider', 'POST', `/projects/${P}/query`, { bbox: [0, 0, 1, 1] })).status).toBe(404);
  });

  it('administrators see it in the list, without data rights', async () => {
    const list = b(await call('admin', 'GET', '/projects')).projects;
    expect(list.find((p: any) => p.id === P).permissions).toEqual(['manage', 'view']);
  });
});

describe('members', () => {
  it('owners add users (signed in before or known only to Keycloak) and groups', async () => {
    await call('editor', 'GET', '/me'); // signs in once, so wCAD knows the user
    await call('viewer', 'GET', '/me');
    expect((await call('owner', 'POST', `/projects/${P}/members`, { type: 'user', email: 'EDITOR@api.test', role: 'editor' })).status).toBe(201);
    expect((await call('owner', 'POST', `/projects/${P}/members`, { type: 'user', email: 'viewer@api.test', role: 'viewer' })).status).toBe(201);
    expect((await call('owner', 'POST', `/projects/${P}/members`, { type: 'user', email: 'newcomer@api.test', role: 'geometry_viewer' })).status).toBe(201);
    expect((await call('owner', 'POST', `/projects/${P}/members`, { type: 'group', group: 'Survey team', role: 'viewer' })).status).toBe(201);

    const members = b(await call('viewer', 'GET', `/projects/${P}/members`)).members;
    expect(members.map((m: any) => `${m.role}:${m.email ?? m.principal}`)).toEqual([
      'owner:owner@api.test',
      'editor:editor@api.test',
      'viewer:Survey team',
      'viewer:viewer@api.test',
      'geometry_viewer:newcomer@api.test',
    ]);
  });

  it('explains unknown people and groups, duplicates and bad roles', async () => {
    expect((await call('owner', 'POST', `/projects/${P}/members`, { type: 'user', email: 'ghost@api.test', role: 'viewer' })).status).toBe(404);
    expect((await call('owner', 'POST', `/projects/${P}/members`, { type: 'group', group: 'Nobody', role: 'viewer' })).status).toBe(404);
    expect((await call('owner', 'POST', `/projects/${P}/members`, { type: 'user', email: 'viewer@api.test', role: 'viewer' })).status).toBe(409);
    expect((await call('owner', 'POST', `/projects/${P}/members`, { type: 'user', email: 'viewer@api.test', role: 'boss' })).status).toBe(400);
  });

  it('only owners manage members', async () => {
    expect((await call('editor', 'POST', `/projects/${P}/members`, { type: 'user', email: 'outsider@api.test', role: 'viewer' })).status).toBe(403);
    expect((await call('editor', 'GET', `/projects/${P}/groups`)).status).toBe(403);
    expect(b(await call('owner', 'GET', `/projects/${P}/groups`)).groups).toEqual(['GIS team', 'Survey team']);
  });

  it('a group member gets the group role', async () => {
    const list = b(await call('grouped', 'GET', '/projects')).projects;
    expect(list.find((p: any) => p.id === P).permissions).toEqual(['view', 'view_attributes', 'view_geometry']);
  });

  it('the last owner cannot step down; roles change and members leave', async () => {
    const ownerId = b(await call('owner', 'GET', '/me')).id;
    const demote = await call('owner', 'PATCH', `/projects/${P}/members/user/${ownerId}`, { role: 'editor' });
    expect(demote.status).toBe(409);
    expect(b(demote).error).toBe('last_owner');

    const editorId = b(await call('editor', 'GET', '/me')).id;
    expect((await call('owner', 'PATCH', `/projects/${P}/members/user/${editorId}`, { role: 'viewer' })).status).toBe(200);
    expect((await call('owner', 'DELETE', `/projects/${P}/members/group/Survey%20team`)).status).toBe(200);
    expect((await call('owner', 'DELETE', `/projects/${P}/members/group/Survey%20team`)).status).toBe(404);
    expect((await call('owner', 'PATCH', `/projects/${P}/members/user/${editorId}`, { role: 'editor' })).status).toBe(200);
  });
});

describe('objects', () => {
  it('only editors commit; viewers are refused before anything is written', async () => {
    const change = { op: 'create', element: { layerId: 'default', kind: 'point', crs: 'EPSG:7801', coords: [[1, 2, 0]] } };
    expect((await call('viewer', 'POST', `/projects/${P}/commit`, { changes: [change] })).status).toBe(403);
    expect((await call('outsider', 'POST', `/projects/${P}/commit`, { changes: [change] })).status).toBe(404);
  });
});

describe('working copy and change log (performance-and-sync spec)', () => {
  const point = (x: number, y: number) => ({ op: 'create', element: { layerId: 'default', kind: 'point', crs: 'EPSG:7801', coords: [[x, y, 0]] } });
  let first = '';

  it('a commit returns the edit counter and is logged as a change (O)', async () => {
    const before = b(await call('owner', 'GET', `/projects/${P}`)).editSeq as string;
    const r = await call('editor', 'POST', `/projects/${P}/commit`, { changes: [point(500_000, 4_650_000), point(500_010, 4_650_000)] });
    expect(r.status).toBe(200);
    expect(BigInt(b(r).seq)).toBe(BigInt(before) + 2n);
    first = b(r).ids[0];
    const changes = b(await call('viewer', 'GET', `/projects/${P}/changes?since=${before}`));
    expect(changes).toMatchObject({ reload: false, seq: b(r).seq });
    expect(changes.changes).toEqual(b(r).ids.map((id: string) => ({ id, op: 'create' })));
    // Only changes inside the asked area.
    const far = b(await call('viewer', 'GET', `/projects/${P}/changes?since=${before}&bbox=0,0,1,1`));
    expect(far.changes).toEqual([]);
    expect((await call('outsider', 'GET', `/projects/${P}/changes?since=0`)).status).toBe(404);
  });

  it('the project extent for Zoom to data grows with saved objects (selection spec §4.3)', async () => {
    const before = b(await call('viewer', 'GET', `/projects/${P}`)).dataExtent as number[];
    expect(before[0]).toBeLessThanOrEqual(500_000);
    expect(before[2]).toBeGreaterThanOrEqual(500_010);
    expect((await call('editor', 'POST', `/projects/${P}/commit`, { changes: [point(500_500, 4_650_700)] })).status).toBe(200);
    const after = b(await call('viewer', 'GET', `/projects/${P}`)).dataExtent as number[];
    expect(after[2]).toBe(500_500);
    expect(after[3]).toBe(4_650_700);
    expect(after[0]).toBe(before[0]);
  });

  it('loads an area, or reports it as too dense instead of a subset (H)', async () => {
    const area = [499_000, 4_649_000, 501_000, 4_651_000];
    const all = b(await call('viewer', 'POST', `/projects/${P}/working-set`, { bbox: area }));
    expect(all.truncated).toBe(false);
    expect(all.elements.length).toBeGreaterThanOrEqual(2);
    const dense = b(await call('viewer', 'POST', `/projects/${P}/working-set`, { bbox: area, limit: 1 }));
    expect(dense).toEqual({ truncated: true, elements: [] });
  });

  it('skips objects in an area the client already holds (P)', async () => {
    const r = b(await call('viewer', 'POST', `/projects/${P}/working-set`, {
      bbox: [499_000, 4_649_000, 501_000, 4_651_000],
      exclude: [499_999, 4_649_999, 500_001, 4_650_001],
    }));
    expect(r.elements.map((e: any) => e.id)).not.toContain(first);
  });

  it('answers in the binary format when asked (I)', async () => {
    const r = await handle({
      method: 'POST',
      path: `/projects/${P}/working-set`,
      params: {},
      query: new URLSearchParams(),
      headers: { authorization: 'Bearer viewer', accept: 'application/vnd.wcad.elements' },
      body: { bbox: [499_000, 4_649_000, 501_000, 4_651_000] },
      ip: '10.9.9.9',
    });
    expect(r.contentType).toBe('application/vnd.wcad.elements');
    const { decodeElements } = await import('@wcad/store-contract');
    const batch = decodeElements(r.body as Uint8Array);
    expect(batch.elements.find((e) => e.id === first)?.coords[0]).toEqual([500_000, 4_650_000, 0]);
  });

  it('deletes are logged, and a client too far behind is told to reload', async () => {
    const seq = b(await call('owner', 'GET', `/projects/${P}`)).editSeq as string;
    const del = await call('editor', 'POST', `/projects/${P}/commit`, { changes: [{ op: 'delete', id: first, baseVersion: 1 }] });
    expect(del.status).toBe(200);
    expect(b(await call('viewer', 'GET', `/projects/${P}/changes?since=${seq}`)).changes).toEqual([{ id: first, op: 'delete' }]);
    await db.owner.query('UPDATE projects SET changes_floor = edit_seq WHERE id = $1', [P]);
    expect(b(await call('viewer', 'GET', `/projects/${P}/changes?since=${seq}`)).reload).toBe(true);
    await db.owner.query('UPDATE projects SET changes_floor = 0 WHERE id = $1', [P]);
  });

  it('stores a map-order key for every object (K)', async () => {
    const r = await db.owner.query('SELECT count(*)::int AS n, count(space_key)::int AS k FROM elements WHERE project_id = $1', [P]);
    expect(r.rows[0].k).toBe(r.rows[0].n);
    await db.owner.query('SELECT wcad_optimize_project($1)', [P]);
  });

  it('the tile-preparation identity reads geometry of every project, never attributes (L)', async () => {
    const c = await db.app.connect();
    try {
      await c.query("BEGIN READ ONLY; SELECT set_config('app.service', 'tile-prep', true)");
      expect((await c.query('SELECT count(*)::int AS n FROM elements WHERE project_id = $1', [P])).rows[0].n).toBeGreaterThan(0);
      await expect(c.query('SELECT metadata FROM elements LIMIT 1')).rejects.toThrow(/permission denied/);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  });
});

describe('import into the current project (import spec)', () => {
  const file = new TextEncoder().encode('0\nSECTION\n2\nENTITIES\n0\nENDSEC\n0\nEOF\n'); // 36 bytes
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  /** One part of `body` at byte `offset` (parts are addressed by offset and may differ in size). */
  const put = (who: string, uid: string, offset: number, body: Uint8Array, hash = sha(body)) =>
    handle({
      method: 'PUT',
      path: `/projects/${P}/uploads/${uid}/parts`,
      params: {},
      query: new URLSearchParams({ offset: String(offset) }),
      headers: { authorization: `Bearer ${who}`, 'x-chunk-sha256': hash },
      body,
      ip: '10.1.1.1',
    });
  let importId = '';

  it('only editors upload; the size limit and file type are enforced', async () => {
    expect((await call('viewer', 'POST', `/projects/${P}/uploads`, { name: 'a.dxf', size: 40 })).status).toBe(403);
    expect((await call('editor', 'POST', `/projects/${P}/uploads`, { name: 'a.dxf', size: 5000 })).status).toBe(413);
    expect((await call('editor', 'POST', `/projects/${P}/uploads`, { name: 'a.dwg', size: 40 })).status).toBe(400);
  });

  it('uploads in checked parts of changing size, resumes, and completes into an analysis job', async () => {
    const start = await call('editor', 'POST', `/projects/${P}/uploads`, { name: '..\\x/survey.dxf', size: file.length });
    expect(start.status).toBe(201);
    const { id: uid, maxPartBytes } = b(start);
    expect(maxPartBytes).toBe(16);
    // A damaged part is refused; parts outside the file or over the limit too.
    expect((await put('editor', uid, 0, file.subarray(0, 16), '00')).status).toBe(422);
    expect((await put('editor', uid, 30, file.subarray(0, 16))).status).toBe(400);
    expect((await put('editor', uid, 0, file.subarray(0, 17))).status).toBe(413);
    // A big part, then the rest in smaller ones — and one that overlaps (a part given up on that
    // still arrived): the file is still joined exactly once.
    expect((await put('editor', uid, 0, file.subarray(0, 16))).status).toBe(200);
    expect((await put('editor', uid, 32, file.subarray(32))).status).toBe(200);
    expect(b(await call('editor', 'GET', `/projects/${P}/uploads/${uid}`)).parts).toEqual([
      [0, 16],
      [32, 4],
    ]);
    expect((await call('editor', 'POST', `/projects/${P}/uploads/${uid}/complete`, {})).status).toBe(409);
    expect((await put('editor', uid, 16, file.subarray(16, 24))).status).toBe(200);
    expect((await put('editor', uid, 12, file.subarray(12, 28))).status).toBe(200);
    expect((await put('editor', uid, 28, file.subarray(28, 32))).status).toBe(200);
    const done = await call('editor', 'POST', `/projects/${P}/uploads/${uid}/complete`, {});
    expect(done.status).toBe(201);
    importId = b(done).importId;
    expect(b(done).sha256).toBe(sha(file));
    expect(await readFile(uploadFile(STORE, P, uid))).toEqual(Buffer.from(file));
    const imp = b(await call('viewer', 'GET', `/projects/${P}/imports/${importId}`));
    expect(imp).toMatchObject({ fileName: 'survey.dxf', status: 'analysing', targetCrs: 'EPSG:7801', createdByName: 'editor' });
    const job = await db.owner.query("SELECT kind, params FROM import_jobs WHERE id = (SELECT analyse_job_id FROM imports WHERE id = $1)", [importId]);
    expect(job.rows[0]).toMatchObject({ kind: 'dxf-analyse', params: { import_id: Number(importId) } });
    expect((await call('outsider', 'GET', `/projects/${P}/imports`)).status).toBe(404);
  });

  it('starts with the chosen CRS, and a queued import can be cancelled', async () => {
    expect((await call('editor', 'POST', `/projects/${P}/imports/${importId}/start`, { sourceCrs: 'EPSG:32635' })).status).toBe(400); // not analysed yet
    await db.owner.query("UPDATE imports SET status = 'ready', analysis = '{\"objects\": 0}' WHERE id = $1", [importId]);
    expect((await call('viewer', 'POST', `/projects/${P}/imports/${importId}/start`, { sourceCrs: 'EPSG:32635' })).status).toBe(403);
    expect((await call('editor', 'POST', `/projects/${P}/imports/${importId}/start`, { sourceCrs: 'EPSG:32635', attributes: false })).status).toBe(200);
    const job = await db.owner.query('SELECT kind, params FROM import_jobs WHERE id = (SELECT import_job_id FROM imports WHERE id = $1)', [importId]);
    expect(job.rows[0]).toMatchObject({ kind: 'dxf-import', params: { source_crs: 'EPSG:32635', target_crs: 'EPSG:7801', attributes: false } });
    const path = (await db.owner.query('SELECT file_path FROM imports WHERE id = $1', [importId])).rows[0].file_path as string;
    expect((await stat(path)).isFile()).toBe(true);
    expect(b(await call('editor', 'POST', `/projects/${P}/imports/${importId}/cancel`, {})).status).toBe('cancelled');
    // A cancelled import's file is deleted at once (spec §2.7); the record says so.
    await expect(stat(path)).rejects.toThrow();
    expect(b(await call('viewer', 'GET', `/projects/${P}/imports/${importId}`)).fileKept).toBe(false);
  });

  it('a failed import keeps its file; releasing it is refused', async () => {
    await db.owner.query("UPDATE imports SET status = 'failed', file_path = '/tmp/x.dxf' WHERE id = $1", [importId]);
    const c = await db.app.connect();
    try {
      const ctx = { userId: b(await call('editor', 'GET', '/me')).id, groups: [], isAdmin: false };
      await c.query(`BEGIN; SELECT set_config('app.user_id', '${ctx.userId}', true)`);
      await expect(c.query('SELECT app_release_import_file($1)', [importId])).rejects.toThrow(/kept/);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
    await db.owner.query("UPDATE imports SET status = 'cancelled', file_path = NULL WHERE id = $1", [importId]);
  });

  it('one import or undo at a time per project', async () => {
    await db.owner.query(
      `INSERT INTO import_jobs (project_id, kind, source_uri, status, heartbeat_at) VALUES ($1, 'dxf-import', 'x', 'running', now());
       INSERT INTO import_jobs (project_id, kind, source_uri) VALUES ($1, 'import-undo', 'x');`.replace(/\$1/g, P),
    );
    const claimed = await db.owner.query("SELECT kind FROM claim_import_job('test-worker') WHERE id IS NOT NULL");
    expect(claimed.rows.map((r: any) => r.kind)).not.toContain('import-undo');
    await db.owner.query("UPDATE import_jobs SET status = 'dead' WHERE project_id = $1 AND kind IN ('dxf-import', 'import-undo')", [P]);
  });

  it('undo previews edited objects and is open to editors, without the file', async () => {
    await db.owner.query("UPDATE imports SET status = 'succeeded', file_path = NULL WHERE id = $1", [importId]);
    const layer = (await db.owner.query('SELECT id FROM layers WHERE project_id = $1 ORDER BY id LIMIT 1', [P])).rows[0].id;
    for (const version of [1, 1, 3]) {
      await db.owner.query(
        `INSERT INTO elements (project_id, layer_id, kind, srid, geom, bbox, import_id, version)
         VALUES ($1, $2, 1, 7801, ST_SetSRID(ST_MakePoint(500000, 4650000), 7801), 'BOX(500000 4650000,500000 4650000)'::box2d, $3, $4)`,
        [P, layer, importId, version],
      );
    }
    expect(b(await call('editor', 'GET', `/projects/${P}/imports/${importId}/undo-preview`))).toEqual({ objects: 3, edited: 1 });
    expect((await call('viewer', 'POST', `/projects/${P}/imports/${importId}/undo`, { keepEdited: true })).status).toBe(403);
    expect((await call('editor', 'POST', `/projects/${P}/imports/${importId}/undo`, { keepEdited: true })).status).toBe(200);
    const job = await db.owner.query('SELECT kind, params FROM import_jobs WHERE id = (SELECT undo_job_id FROM imports WHERE id = $1)', [importId]);
    expect(job.rows[0]).toMatchObject({ kind: 'import-undo', params: { keep_edited: true } });
    // Not twice.
    expect((await call('editor', 'POST', `/projects/${P}/imports/${importId}/undo`, {})).status).toBe(400);
  });

  it('deletes uploads never completed and files of finished imports after their time', async () => {
    const start = b(await call('editor', 'POST', `/projects/${P}/uploads`, { name: 'stale.dxf', size: 20 }));
    expect((await put('editor', start.id, 0, file.subarray(0, 16))).status).toBe(200);
    await db.owner.query("UPDATE uploads SET created_at = now() - interval '5 hours' WHERE id = $1", [start.id]);
    const n = await expireImportFiles(db.app, STORE, 5, 4);
    expect(n).toBeGreaterThanOrEqual(1);
    await expect(stat(join(STORE, 'uploads', P, start.id))).rejects.toThrow();
    expect((await db.owner.query('SELECT status FROM uploads WHERE id = $1', [start.id])).rows[0].status).toBe('expired');
  });

  it('CSV points: ready at once, checked with options, then started with them (spec §8)', async () => {
    const csv = new TextEncoder().encode('ID;X;Y\n1;1,5;2\n'); // 15 bytes = one part
    const start = b(await call('editor', 'POST', `/projects/${P}/uploads`, { name: 'points.TXT', size: csv.length }));
    expect((await put('editor', start.id, 0, csv)).status).toBe(200);
    const done = await call('editor', 'POST', `/projects/${P}/uploads/${start.id}/complete`, {});
    expect(done.status).toBe(201);
    const id = b(done).importId as string;
    expect(await readFile(uploadFile(STORE, P, start.id, 'csv'))).toEqual(Buffer.from(csv));
    // No scan without options: ready, and nothing queued yet.
    expect(b(await call('viewer', 'GET', `/projects/${P}/imports/${id}`))).toMatchObject({ status: 'ready', format: 'csv', analysis: null });
    expect((await call('editor', 'POST', `/projects/${P}/imports/${id}/start`, { sourceCrs: 'EPSG:7801' })).status).toBe(400);

    const options = { encoding: 'utf-8', delimiter: ';', decimal: ',', columns: ['id', 'x', 'y'], names: ['ID', 'X', 'Y'], layer: 'Survey points', duplicates: 'keep-first' };
    expect((await call('editor', 'POST', `/projects/${P}/imports/${id}/analyse`, { sourceCrs: 'EPSG:7801', options: { ...options, columns: ['id', 'x', 'x'] } })).status).toBe(400);
    expect((await call('editor', 'POST', `/projects/${P}/imports/${id}/analyse`, { sourceCrs: 'EPSG:7801', options: { ...options, delimiter: ',', decimal: ',', qualifier: '' } })).status).toBe(400);
    expect((await call('viewer', 'POST', `/projects/${P}/imports/${id}/analyse`, { sourceCrs: 'EPSG:7801', options })).status).toBe(403);
    expect((await call('editor', 'POST', `/projects/${P}/imports/${id}/analyse`, { sourceCrs: 'EPSG:7801', options })).status).toBe(200);
    const job = await db.owner.query('SELECT kind, params FROM import_jobs WHERE id = (SELECT analyse_job_id FROM imports WHERE id = $1)', [id]);
    expect(job.rows[0]).toMatchObject({
      kind: 'csv-analyse',
      params: { source_crs: 'EPSG:7801', target_crs: 'EPSG:7801', options: { delimiter: ';', decimal: ',', layer: 'Survey points', header: true, invalidRows: 'skip', tolerance: 0.001 } },
    });
    // The worker's result (see test_csv_import.py), then the import uses what was checked.
    await db.owner.query(`UPDATE imports SET status = 'ready', analysis = '{"format": "csv", "objects": 1, "valid": 1, "invalid": 1}' WHERE id = $1`, [id]);
    expect((await call('editor', 'POST', `/projects/${P}/imports/${id}/start`, { sourceCrs: 'EPSG:32635' })).status).toBe(400); // checked with 7801
    expect((await call('editor', 'POST', `/projects/${P}/imports/${id}/start`, { sourceCrs: 'EPSG:7801' })).status).toBe(200);
    const imp = await db.owner.query('SELECT kind, params FROM import_jobs WHERE id = (SELECT import_job_id FROM imports WHERE id = $1)', [id]);
    expect(imp.rows[0]).toMatchObject({ kind: 'csv-import', params: { options: { layer: 'Survey points', duplicates: 'keep-first' } } });
    expect((await call('editor', 'GET', `/projects/${P}/imports/${id}/error-report`)).status).toBe(404);
    expect(b(await call('viewer', 'GET', `/projects/${P}/layers`)).layers.length).toBeGreaterThan(0);
    await db.owner.query("UPDATE import_jobs SET status = 'dead' WHERE project_id = $1 AND kind = 'csv-import'", [P]);
  });

  it('CSV: "reject the whole file" refuses to start when rows are invalid', async () => {
    const csv = new TextEncoder().encode('X,Y\n1,2\nbad,3\n'); // 14 bytes
    const start = b(await call('editor', 'POST', `/projects/${P}/uploads`, { name: 'p.csv', size: csv.length }));
    await put('editor', start.id, 0, csv);
    const id = b(await call('editor', 'POST', `/projects/${P}/uploads/${start.id}/complete`, {})).importId as string;
    const options = { encoding: 'utf-8', delimiter: ',', columns: ['x', 'y'], names: ['X', 'Y'], layer: 'P', invalidRows: 'reject' };
    expect((await call('editor', 'POST', `/projects/${P}/imports/${id}/analyse`, { sourceCrs: 'EPSG:7801', options })).status).toBe(200);
    await db.owner.query(`UPDATE imports SET status = 'ready', analysis = '{"format": "csv", "valid": 1, "invalid": 1}' WHERE id = $1`, [id]);
    const r = await call('editor', 'POST', `/projects/${P}/imports/${id}/start`, { sourceCrs: 'EPSG:7801' });
    expect(r.status).toBe(400);
    expect(b(r).message ?? b(r).error).toMatch(/invalid rows/);
  });
});

describe('registration', () => {
  it('creates the account in Keycloak and records consent', async () => {
    const r = await call(null, 'POST', '/register', {
      name: 'Rita Register',
      email: 'rita@api.test',
      organisation: 'Cadastre Office',
      password: 'a-long-enough-password',
      consent: true,
    });
    expect(r.status).toBe(201);
    expect(created.at(-1)).toMatchObject({ email: 'rita@api.test', firstName: 'Rita', lastName: 'Register', organisation: 'Cadastre Office' });
    const row = await db.owner.query("SELECT consent_version, consent_at FROM users WHERE email = 'rita@api.test'");
    expect(row.rows[0].consent_version).toBeTruthy();
    expect(row.rows[0].consent_at).toBeTruthy();
  });

  it('explains invalid input and an existing account', async () => {
    const bad = await call(null, 'POST', '/register', { name: 'R', email: 'x@y.z', password: 'x'.repeat(12), consent: true });
    expect(bad.status).toBe(400);
    expect(b(bad).field).toBe('name');
    const dup = await call(null, 'POST', '/register', { name: 'Tak En', email: 'taken@api.test', password: 'x'.repeat(12), consent: true });
    expect(dup.status).toBe(409);
    expect(b(dup).field).toBe('email');
  });

  it('is rate limited per address', async () => {
    const body = { name: 'R', email: 'bad', password: '', consent: false };
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      statuses.push(
        (await handle({ method: 'POST', path: '/register', params: {}, query: new URLSearchParams(), headers: {}, body, ip: '192.0.2.1' })).status,
      );
    }
    expect(statuses.slice(0, 5).every((s) => s === 400)).toBe(true);
    expect(statuses.slice(5)).toEqual([429, 429]);
  });
});

describe('GDPR', () => {
  it('audit and attribute search are owner-only', async () => {
    expect((await call('editor', 'GET', `/projects/${P}/audit`)).status).toBe(403);
    const audit = b(await call('owner', 'GET', `/projects/${P}/audit`)).entries;
    expect(audit.map((e: any) => e.action)).toEqual(expect.arrayContaining(['project.created', 'member.added', 'member.removed']));
    expect((await call('editor', 'POST', `/projects/${P}/gdpr/search`, { term: 'Jane' })).status).toBe(403);
    expect((await call('owner', 'POST', `/projects/${P}/gdpr/search`, { term: 'Jane' })).status).toBe(200);
    expect((await call('owner', 'POST', `/projects/${P}/gdpr/search`, { term: 'J' })).status).toBe(400);
  });

  it('users export their data and erase themselves (not while last owner)', async () => {
    const exp = b(await call('viewer', 'GET', '/me/export'));
    expect(exp.user.email).toBe('viewer@api.test');
    expect((await call('viewer', 'DELETE', '/me')).status).toBe(200);
    expect(b(await call('viewer', 'GET', '/projects')).projects).toEqual([]);
    expect((await call('owner', 'DELETE', '/me')).status).toBe(409);
  });
});

describe('deleting a project', () => {
  it('is for owners only', async () => {
    expect((await call('editor', 'DELETE', `/projects/${P}`)).status).toBe(403);
    expect((await call('owner', 'DELETE', `/projects/${P}`)).status).toBe(200);
    expect(b(await call('owner', 'GET', '/projects')).projects).toEqual([]);
  });
});
