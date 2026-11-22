// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PERMISSIONS, ROLES, ROLE_PERMISSIONS, leavesNoOwner, permissionsOf, roleAllows } from '../src/permissions.ts';

const MIGRATION = fileURLToPath(new URL('../../../docker/postgis/migrations/002_access_control.sql', import.meta.url));

/** role_allows() in the migration, parsed into role → permissions. */
function sqlRoleTable(): Record<string, string[]> {
  const sql = readFileSync(MIGRATION, 'utf8');
  const body = /FUNCTION role_allows[\s\S]*?\$\$([\s\S]*?)\$\$/.exec(sql)?.[1] ?? '';
  const out: Record<string, string[]> = {};
  for (const m of body.matchAll(/WHEN '(\w+)'\s+THEN p_perm IN \(([^)]*)\)/g)) {
    out[m[1]!] = [...m[2]!.matchAll(/'(\w+)'/g)].map((x) => x[1]!);
  }
  return out;
}

describe('access-control spec §3 permission table', () => {
  it('matches the database (role_allows in migration 002) exactly', () => {
    const sql = sqlRoleTable();
    expect(Object.keys(sql).sort()).toEqual([...ROLES].sort());
    for (const role of ROLES) expect([...sql[role]!].sort(), role).toEqual([...ROLE_PERMISSIONS[role]].sort());
  });

  it('the spec rows', () => {
    const can = (r: (typeof ROLES)[number], p: (typeof PERMISSIONS)[number]) => roleAllows(r, p);
    for (const r of ROLES) {
      expect(can(r, 'view')).toBe(true);
      expect(can(r, 'view_geometry')).toBe(true);
    }
    expect(can('geometry_viewer', 'view_attributes')).toBe(false);
    expect(can('viewer', 'view_attributes')).toBe(true);
    expect(can('viewer', 'edit')).toBe(false);
    expect(can('editor', 'edit')).toBe(true);
    expect(can('editor', 'manage')).toBe(false);
    for (const p of PERMISSIONS) expect(can('owner', p)).toBe(true);
  });

  it('own role and group roles combine', () => {
    expect([...permissionsOf(['geometry_viewer', 'editor'])].sort()).toEqual(['edit', 'view', 'view_attributes', 'view_geometry']);
    expect(permissionsOf([]).size).toBe(0);
  });
});

describe('owner rule (spec §3)', () => {
  const members = [
    { principalType: 'user' as const, principal: '1', role: 'owner' as const },
    { principalType: 'user' as const, principal: '2', role: 'editor' as const },
    { principalType: 'group' as const, principal: 'Survey team', role: 'owner' as const },
  ];

  it('the last user-owner cannot be removed or demoted, even if a group is owner', () => {
    expect(leavesNoOwner(members, { principalType: 'user', principal: '1' }, null)).toBe(true);
    expect(leavesNoOwner(members, { principalType: 'user', principal: '1' }, 'viewer')).toBe(true);
  });

  it('allowed once another user is owner; other changes are fine', () => {
    const two = [...members, { principalType: 'user' as const, principal: '3', role: 'owner' as const }];
    expect(leavesNoOwner(two, { principalType: 'user', principal: '1' }, null)).toBe(false);
    expect(leavesNoOwner(members, { principalType: 'user', principal: '2' }, null)).toBe(false);
    expect(leavesNoOwner(members, { principalType: 'group', principal: 'Survey team' }, null)).toBe(false);
  });
});
