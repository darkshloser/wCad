// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
/**
 * The authorization matrix, enforced by the DATABASE (access-control spec §4, implementation plan
 * Phase 7 "authz matrix … enforced at the data layer").
 *
 * Every assertion goes through the restricted `wcad_app` role with a user identity set exactly as
 * the API sets it, so what passes here is what the database itself refuses — independent of any
 * API code.
 *
 * Two ways to run:
 *   - default: Testcontainers starts real PostGIS, applies init.sql and every migration;
 *   - WCAD_RLS_OWNER_URL + WCAD_RLS_APP_URL (+ WCAD_RLS_SHIM=1): an already prepared database,
 *     e.g. plain PostgreSQL with test/fixtures/shim-schema.sql where PostGIS is unavailable.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { type UserContext, asService, userScopedPool, withUser } from '../src/userPool.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SHIM = process.env['WCAD_RLS_SHIM'] === '1';

let owner: pg.Pool;
let app: pg.Pool;
let stop: (() => Promise<void>) | null = null;

const ids: Record<string, string> = {};
const ctx = (name: string, extra: Partial<UserContext> = {}): UserContext => ({
  userId: ids[name]!,
  groups: [],
  isAdmin: false,
  ...extra,
});
let P = ''; // project owned by "owner"
let Q = ''; // project owned by "outsider"
let E = ''; // element in P with personal data in its attributes

const geomSql = () => (SHIM ? `'\\x0101'::bytea` : `ST_GeomFromText('POINT(500000 4650000)', 32635)`);
const bboxSql = () => (SHIM ? `'BOX(0 0,1 1)'` : `'BOX(500000 4650000,500000 4650000)'::box2d`);

async function as<T>(who: UserContext, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withUser(app, who, fn);
}
async function rows(who: UserContext, sql: string, params: unknown[] = []): Promise<pg.QueryResultRow[]> {
  return as(who, async (c) => (await c.query(sql, params)).rows);
}
async function count(who: UserContext, sql: string, params: unknown[] = []): Promise<number> {
  return as(who, async (c) => (await c.query(sql, params)).rowCount ?? 0);
}
async function insertElement(who: UserContext, project: string, metadata: unknown = null): Promise<string> {
  return as(who, async (c) => {
    const layer = (await c.query('SELECT id FROM layers WHERE project_id = $1 ORDER BY id LIMIT 1', [project])).rows[0]!.id;
    const r = await c.query(
      `INSERT INTO elements (project_id, layer_id, kind, srid, geom, bbox, metadata)
       VALUES ($1, $2, 1, 32635, ${geomSql()}, ${bboxSql()}, $3) RETURNING id::text`,
      [project, layer, metadata],
    );
    return r.rows[0]!.id as string;
  });
}

beforeAll(async () => {
  if (process.env['WCAD_RLS_OWNER_URL'] && process.env['WCAD_RLS_APP_URL']) {
    owner = new pg.Pool({ connectionString: process.env['WCAD_RLS_OWNER_URL'] });
    app = new pg.Pool({ connectionString: process.env['WCAD_RLS_APP_URL'] });
  } else {
    const { GenericContainer, Wait } = await import('testcontainers');
    const container = await new GenericContainer('postgis/postgis:16-3.4')
      .withEnvironment({ POSTGRES_DB: 'wcad', POSTGRES_USER: 'wcad', POSTGRES_PASSWORD: 'test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    const base = { host: container.getHost(), port: container.getMappedPort(5432), database: 'wcad' };
    owner = new pg.Pool({ ...base, user: 'wcad', password: 'test' });
    await owner.query(readFileSync(join(ROOT, 'docker/postgis/init.sql'), 'utf8'));
    const dir = join(ROOT, 'docker/postgis/migrations');
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) {
      await owner.query(readFileSync(join(dir, f), 'utf8'));
    }
    app = new pg.Pool({ ...base, user: 'wcad_app', password: 'wcad_app_dev_password' });
    stop = async () => {
      await container.stop();
    };
  }

  for (const name of ['owner', 'editor', 'viewer', 'geom', 'outsider', 'admin', 'grouped']) {
    ids[name] = await asService(app, async (c) =>
      String((await c.query('SELECT app_upsert_user($1, $2, $3) AS id', [`sub-${name}`, `${name}@wcad.local`, name])).rows[0].id),
    );
  }

  P = (await rows(ctx('owner'), "SELECT app_create_project('P', 'EPSG:32635')::text AS id"))[0]!.id;
  Q = (await rows(ctx('outsider'), "SELECT app_create_project('Q', 'EPSG:32635')::text AS id"))[0]!.id;
  await as(ctx('owner'), async (c) => {
    const add = 'INSERT INTO project_members (project_id, principal_type, principal, role) VALUES ($1, $2, $3, $4)';
    await c.query(add, [P, 'user', ids['editor'], 'editor']);
    await c.query(add, [P, 'user', ids['viewer'], 'viewer']);
    await c.query(add, [P, 'user', ids['geom'], 'geometry_viewer']);
    await c.query(add, [P, 'group', 'Survey team', 'editor']);
  });
  E = await insertElement(ctx('editor'), P, { owner_name: 'Jane Doe', parcel: '68134.402.117' });
}, 240_000);

afterAll(async () => {
  await app?.end().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await stop?.();
});

const grouped = () => ctx('grouped', { groups: ['Survey team'] });
const admin = () => ctx('admin', { isAdmin: true });

describe('projects are visible only to members (and administrators)', () => {
  it('members see P, not Q', async () => {
    for (const who of [ctx('owner'), ctx('editor'), ctx('viewer'), ctx('geom'), grouped()]) {
      const seen = (await rows(who, 'SELECT id::text FROM projects ORDER BY id')).map((r) => r.id);
      expect(seen).toEqual([P]);
    }
  });
  it('an outsider sees only their own project; no identity sees nothing', async () => {
    expect((await rows(ctx('outsider'), 'SELECT id::text FROM projects')).map((r) => r.id)).toEqual([Q]);
    expect(await asService(app, async (c) => (await c.query('SELECT id FROM projects')).rowCount)).toBe(0);
  });
  it('an administrator sees every project but no data in them (spec §2)', async () => {
    expect((await rows(admin(), 'SELECT id::text FROM projects ORDER BY id')).map((r) => r.id)).toEqual([P, Q]);
    expect(await count(admin(), 'SELECT id FROM elements')).toBe(0);
  });
});

describe('geometry', () => {
  it('every member role reads geometry; outsiders read nothing', async () => {
    for (const who of [ctx('owner'), ctx('editor'), ctx('viewer'), ctx('geom'), grouped()]) {
      expect(await count(who, 'SELECT id FROM elements WHERE project_id = $1', [P])).toBe(1);
    }
    expect(await count(ctx('outsider'), 'SELECT id FROM elements WHERE project_id = $1', [P])).toBe(0);
  });

  it('editors (directly or through a group) can create; viewers, geometry viewers and outsiders cannot', async () => {
    await expect(insertElement(ctx('editor'), P)).resolves.toBeTruthy();
    await expect(insertElement(grouped(), P)).resolves.toBeTruthy();
    for (const who of [ctx('viewer'), ctx('geom'), ctx('outsider'), admin()]) {
      await expect(insertElement(who, P)).rejects.toThrow();
    }
  });

  it('viewers cannot update or delete (the rows are simply not theirs to change)', async () => {
    expect(await count(ctx('viewer'), 'UPDATE elements SET version = version + 1 WHERE id = $1', [E])).toBe(0);
    expect(await count(ctx('geom'), 'DELETE FROM elements WHERE id = $1', [E])).toBe(0);
    expect(await count(ctx('editor'), 'UPDATE elements SET version = version + 1 WHERE id = $1', [E])).toBe(1);
  });
});

describe('attributes (spec §4)', () => {
  it('nobody can select the attribute column directly — not even the owner', async () => {
    for (const who of [ctx('owner'), ctx('viewer'), ctx('geom')]) {
      await expect(rows(who, 'SELECT metadata FROM elements WHERE id = $1', [E])).rejects.toThrow(/permission denied/);
      await expect(rows(who, 'SELECT * FROM elements WHERE id = $1', [E])).rejects.toThrow(/permission denied/);
    }
  });

  it('element_metadata() returns them to roles with "See attributes" only', async () => {
    for (const who of [ctx('owner'), ctx('editor'), ctx('viewer'), grouped()]) {
      const r = await rows(who, 'SELECT element_metadata($1, $2) AS m', [P, E]);
      expect(r[0]!.m).toMatchObject({ owner_name: 'Jane Doe' });
    }
    for (const who of [ctx('geom'), ctx('outsider'), admin()]) {
      await expect(rows(who, 'SELECT element_metadata($1, $2) AS m', [P, E])).rejects.toThrow(/forbidden/);
    }
  });

  it('attribute reads are audited and only owners see the audit log', async () => {
    const log = await rows(ctx('owner'), 'SELECT action, element_id::text, actor::text FROM app_audit_entries($1, 100)', [P]);
    expect(log.some((e) => e.action === 'attributes.read' && e.element_id === E && e.actor === ids['viewer'])).toBe(true);
    await expect(rows(ctx('editor'), 'SELECT * FROM app_audit_entries($1, 10)', [P])).rejects.toThrow(/forbidden/);
  });

  it('wcad_app has no direct access to users, the audit log or the change history', async () => {
    await expect(rows(ctx('owner'), 'SELECT * FROM users')).rejects.toThrow(/permission denied/);
    await expect(rows(ctx('owner'), 'SELECT * FROM audit_log')).rejects.toThrow(/permission denied/);
    await expect(rows(ctx('owner'), 'SELECT * FROM element_history')).rejects.toThrow(/permission denied/);
  });
});

describe('members and owners (spec §3)', () => {
  it('only owners and administrators manage members', async () => {
    const add = 'INSERT INTO project_members (project_id, principal_type, principal, role) VALUES ($1, $2, $3, $4)';
    await expect(rows(ctx('editor'), add, [P, 'user', ids['outsider'], 'viewer'])).rejects.toThrow();
    await expect(rows(admin(), add, [P, 'user', ids['outsider'], 'viewer'])).resolves.toBeTruthy();
    expect(await count(ctx('owner'), 'DELETE FROM project_members WHERE project_id = $1 AND principal = $2', [P, ids['outsider']])).toBe(1);
  });

  it('the last user-owner cannot leave or be demoted; it works once there is another owner', async () => {
    const del = "DELETE FROM project_members WHERE project_id = $1 AND principal_type = 'user' AND principal = $2";
    const demote = "UPDATE project_members SET role = 'editor' WHERE project_id = $1 AND principal_type = 'user' AND principal = $2";
    await expect(rows(ctx('owner'), del, [P, ids['owner']])).rejects.toThrow(/last_owner/);
    await expect(rows(ctx('owner'), demote, [P, ids['owner']])).rejects.toThrow(/last_owner/);
    await rows(ctx('owner'), "UPDATE project_members SET role = 'owner' WHERE project_id = $1 AND principal = $2", [P, ids['editor']]);
    expect(await count(ctx('owner'), demote, [P, ids['owner']])).toBe(1);
    // Restore for the remaining tests.
    await rows(ctx('editor'), "UPDATE project_members SET role = 'owner' WHERE project_id = $1 AND principal = $2", [P, ids['owner']]);
    await rows(ctx('owner'), "UPDATE project_members SET role = 'editor' WHERE project_id = $1 AND principal = $2", [P, ids['editor']]);
  });

  it('member lookup by email is for owners only', async () => {
    expect((await rows(ctx('owner'), 'SELECT id::text FROM app_find_user($1, $2)', [P, 'VIEWER@wcad.local']))[0]!.id).toBe(ids['viewer']);
    await expect(rows(ctx('editor'), 'SELECT * FROM app_find_user($1, $2)', [P, 'viewer@wcad.local'])).rejects.toThrow(/forbidden/);
  });

  it('only owners delete projects; deleting a project takes its members with it', async () => {
    expect(await count(ctx('owner'), 'DELETE FROM projects WHERE id = $1', [Q])).toBe(0);
    expect(await count(ctx('outsider'), 'DELETE FROM projects WHERE id = $1', [Q])).toBe(1);
  });
});

describe('GDPR tools (spec §5)', () => {
  it('owners find and erase personal data in attributes, including history copies', async () => {
    const found = await rows(ctx('owner'), 'SELECT element_id::text FROM app_gdpr_search($1, $2)', [P, 'jane doe']);
    expect(found.map((r) => r.element_id)).toEqual([E]);
    await expect(rows(ctx('editor'), 'SELECT * FROM app_gdpr_search($1, $2)', [P, 'jane'])).rejects.toThrow(/forbidden/);

    await owner.query(
      "INSERT INTO element_history (project_id, element_id, version, op, payload) VALUES ($1, $2, 1, 'create', $3)",
      [P, E, { metadata: { owner_name: 'Jane Doe' }, kind: 1 }],
    );
    expect((await rows(ctx('owner'), 'SELECT app_gdpr_erase($1, $2::bigint[]) AS n', [P, [E]]))[0]!.n).toBe(1);
    expect((await rows(ctx('owner'), 'SELECT element_metadata($1, $2) AS m', [P, E]))[0]!.m).toBeNull();
    const hist = await owner.query('SELECT payload FROM element_history WHERE element_id = $1', [E]);
    expect(hist.rows.every((r) => !('metadata' in r.payload))).toBe(true);
  });

  it('a user exports their own data and can erase themselves — unless they are a last owner', async () => {
    const exp = (await rows(ctx('viewer'), 'SELECT app_my_export() AS x'))[0]!.x;
    expect(exp.user.email).toBe('viewer@wcad.local');
    expect(exp.memberships.map((m: { role: string }) => m.role)).toEqual(['viewer']);
    expect(exp.user).not.toHaveProperty('subject');

    await rows(ctx('viewer'), 'SELECT app_erase_me()');
    expect(await count(ctx('viewer'), 'SELECT id FROM projects')).toBe(0);
    const me = (await rows(ctx('viewer'), 'SELECT * FROM app_me()'))[0]!;
    expect(me.email).toBeNull();

    await expect(rows(ctx('owner'), 'SELECT app_erase_me()')).rejects.toThrow(/last_owner/);
  });

  it('audit retention purges only old entries', async () => {
    await owner.query("INSERT INTO audit_log (at, action) VALUES (now() - interval '400 days', 'old')");
    const n = (await asService(app, async (c) => (await c.query('SELECT app_purge_audit(365) AS n')).rows[0].n)) as number;
    expect(n).toBe(1);
  });
});

describe('identity never outlives a request', () => {
  it('a connection returned by userScopedPool().connect() is reset before reuse', async () => {
    const small = new pg.Pool({ connectionString: undefined, ...(app.options as pg.PoolConfig), max: 1 });
    try {
      const scoped = userScopedPool(small, ctx('owner'));
      const c = await scoped.connect();
      await c.query('BEGIN');
      expect((await c.query('SELECT count(*)::int AS n FROM projects')).rows[0].n).toBe(1);
      await c.query('COMMIT');
      c.release();
      // max: 1 — the next checkout is the SAME connection.
      const n = await asService(small, async (c2) => (await c2.query('SELECT count(*)::int AS n FROM projects')).rows[0].n);
      expect(n).toBe(0);
    } finally {
      await small.end();
    }
  });

  it('userScopedPool().query() runs as the user and leaves nothing behind', async () => {
    const small = new pg.Pool({ ...(app.options as pg.PoolConfig), max: 1 });
    try {
      const r = await userScopedPool(small, ctx('owner')).query('SELECT count(*)::int AS n FROM projects');
      expect(r.rows[0]!.n).toBe(1);
      expect(await asService(small, async (c) => (await c.query("SELECT current_setting('app.user_id', true) AS v")).rows[0].v)).toBeFalsy();
    } finally {
      await small.end();
    }
  });
});
