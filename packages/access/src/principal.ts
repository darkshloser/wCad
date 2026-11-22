// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/** The signed-in person, as read from a VERIFIED Keycloak access token. */
export interface Principal {
  /** Keycloak's stable user id ("sub"). */
  readonly subject: string;
  readonly email: string | null;
  readonly name: string | null;
  /** Keycloak group names, without the leading "/". */
  readonly groups: readonly string[];
  /** Realm role `wcad-admin` (access-control spec §2). */
  readonly isAdmin: boolean;
}

export const ADMIN_ROLE = 'wcad-admin';

/**
 * Claims → principal. Only call this with claims whose signature, issuer, audience and expiry
 * have been checked (verify.ts); on its own it trusts what it is given.
 */
export function principalFromClaims(claims: Record<string, unknown>): Principal {
  const sub = claims['sub'];
  if (typeof sub !== 'string' || sub.length === 0) throw new Error('Token has no subject');

  const str = (v: unknown) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
  const given = str(claims['given_name']);
  const family = str(claims['family_name']);
  const name = str(claims['name']) ?? ([given, family].filter(Boolean).join(' ') || str(claims['preferred_username']));

  const rawGroups = Array.isArray(claims['groups']) ? claims['groups'] : [];
  const groups = [...new Set(rawGroups.filter((g): g is string => typeof g === 'string').map((g) => g.replace(/^\/+/, '')))]
    .filter((g) => g.length > 0)
    .sort();

  const realmAccess = claims['realm_access'] as { roles?: unknown } | undefined;
  const roles = Array.isArray(realmAccess?.roles) ? realmAccess.roles : [];

  return {
    subject: sub,
    email: str(claims['email']),
    name,
    groups,
    isAdmin: roles.includes(ADMIN_ROLE),
  };
}

/** "Bearer <token>" → token, or null. */
export function bearerToken(header: string | undefined | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1]! : null;
}
