// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * Roles and permissions (knowledge/access-control-spec.md §3).
 *
 * The database holds the same table in role_allows() (migration 002); the screens and the API use
 * this one. A test compares both, so they cannot drift apart. The DATABASE is the authority: this
 * copy only decides what the screens offer.
 */

export const ROLES = ['owner', 'editor', 'viewer', 'geometry_viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = ['view', 'view_geometry', 'view_attributes', 'edit', 'manage', 'delete', 'gdpr'] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  owner: ['view', 'view_geometry', 'view_attributes', 'edit', 'manage', 'delete', 'gdpr'],
  editor: ['view', 'view_geometry', 'view_attributes', 'edit'],
  viewer: ['view', 'view_geometry', 'view_attributes'],
  geometry_viewer: ['view', 'view_geometry'],
};

export const ROLE_LABEL: Readonly<Record<Role, string>> = {
  owner: 'Owner',
  editor: 'Editor',
  viewer: 'Viewer',
  geometry_viewer: 'Geometry viewer',
};

export const ROLE_DESCRIPTION: Readonly<Record<Role, string>> = {
  owner: 'Everything, including members, GDPR tools and deleting the project',
  editor: 'Sees and edits geometry and attributes',
  viewer: 'Sees geometry and attributes',
  geometry_viewer: 'Sees geometry only — no attributes',
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function roleAllows(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** Union of the permissions of several roles (own role plus group roles, spec §3). */
export function permissionsOf(roles: Iterable<Role>): Set<Permission> {
  const out = new Set<Permission>();
  for (const r of roles) for (const p of ROLE_PERMISSIONS[r]) out.add(p);
  return out;
}

export interface MemberLike {
  readonly principalType: 'user' | 'group';
  readonly principal: string;
  readonly role: Role;
}

/**
 * Would this change leave the project without a user-Owner (spec §3)? Mirrors the database
 * trigger so the screen can explain the refusal before the request is sent.
 */
export function leavesNoOwner(
  members: readonly MemberLike[],
  target: { principalType: 'user' | 'group'; principal: string },
  newRole: Role | null,
): boolean {
  const isTarget = (m: MemberLike) => m.principalType === target.principalType && m.principal === target.principal;
  const after = members
    .map((m) => (isTarget(m) ? (newRole ? { ...m, role: newRole } : null) : m))
    .filter((m): m is MemberLike => m !== null);
  return !after.some((m) => m.principalType === 'user' && m.role === 'owner');
}
