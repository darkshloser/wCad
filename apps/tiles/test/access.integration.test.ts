// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
// Tile access (access-control spec §4) against the real database rules.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Principal, asService, withUser } from '@wcad/access';
import { type TestDb, startTestDb } from '../../../packages/access/test/testDb.ts';
import { PERMISSION_TTL_MS, TileAccess } from '../src/access.ts';

let db: TestDb;
let clock = 0;
let access: TileAccess;
let project = '';
const tokens: Record<string, Principal> = {
  'tile-owner': { subject: 'tiles-owner', email: 'o@tiles.test', name: 'o', groups: [], isAdmin: false },
  'tile-stranger': { subject: 'tiles-stranger', email: 's@tiles.test', name: 's', groups: [], isAdmin: false },
  'tile-admin': { subject: 'tiles-admin', email: 'a@tiles.test', name: 'a', groups: [], isAdmin: true },
};

beforeAll(async () => {
  db = await startTestDb();
  access = new TileAccess(
    db.app,
    async (t) => {
      const p = tokens[t];
      if (!p) throw new Error('bad');
      return p;
    },
    () => clock,
  );
  const owner = await access.authenticate('Bearer tile-owner');
  project = await withUser(db.app, owner, async (c) => String((await c.query("SELECT app_create_project('tiles', 'EPSG:32635') AS id")).rows[0].id));
}, 240_000);

afterAll(async () => {
  await db?.stop();
});

describe('tile access', () => {
  it('requires a valid token', async () => {
    await expect(access.authenticate(undefined)).rejects.toMatchObject({ status: 401 });
    await expect(access.authenticate('Bearer forged')).rejects.toMatchObject({ status: 401 });
  });

  it('members get tiles; strangers and administrators (no data rights) get 404', async () => {
    await expect(access.requireGeometry(await access.authenticate('Bearer tile-owner'), project)).resolves.toBeUndefined();
    await expect(access.requireGeometry(await access.authenticate('Bearer tile-stranger'), project)).rejects.toMatchObject({ status: 404 });
    await expect(access.requireGeometry(await access.authenticate('Bearer tile-admin'), project)).rejects.toMatchObject({ status: 404 });
  });

  it('a newly added member gets access once the cached answer expires', async () => {
    const stranger = await access.authenticate('Bearer tile-stranger');
    const owner = await access.authenticate('Bearer tile-owner');
    await withUser(db.app, owner, (c) =>
      c.query("INSERT INTO project_members (project_id, principal_type, principal, role) VALUES ($1, 'user', $2, 'geometry_viewer')", [project, stranger.userId]),
    );
    await expect(access.requireGeometry(stranger, project)).rejects.toMatchObject({ status: 404 }); // cached "no"
    clock += PERMISSION_TTL_MS + 1;
    await expect(access.requireGeometry(stranger, project)).resolves.toBeUndefined();
  });

  it('upserts the user once and reuses the id', async () => {
    const a = await access.authenticate('Bearer tile-owner');
    const b = await access.authenticate('Bearer tile-owner');
    expect(a.userId).toBe(b.userId);
    const n = await asService(db.owner, async (c) => (await c.query("SELECT count(*)::int AS n FROM users WHERE subject = 'tiles-owner'")).rows[0].n);
    expect(n).toBe(1);
  });
});
