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

beforeAll(async () => {
  db = await startTestDb();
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
  });
}, 240_000);

afterAll(async () => {
  await db?.stop();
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
