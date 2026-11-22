// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type JWTVerifyGetKey, createRemoteJWKSet, jwtVerify } from 'jose';
import { type Principal, principalFromClaims } from './principal.ts';

export interface VerifierOptions {
  /** Issuer as the BROWSER sees Keycloak, e.g. http://localhost:8080/realms/wcad. */
  readonly issuer: string;
  /** Where THIS service fetches the signing keys; may be an internal URL. */
  readonly jwksUrl: string;
  /** Required audience; Keycloak adds it through the client's audience mapper. */
  readonly audience: string;
}

export type TokenVerifier = (token: string) => Promise<Principal>;

/**
 * Verifies a Keycloak access token: signature against the realm's published keys, issuer,
 * audience and expiry (30 s clock tolerance). Keys are cached and refreshed by jose when Keycloak
 * rotates them. Any failure throws; callers answer 401.
 */
export function createTokenVerifier(opts: VerifierOptions, keys?: JWTVerifyGetKey): TokenVerifier {
  const jwks = keys ?? createRemoteJWKSet(new URL(opts.jwksUrl), { cooldownDuration: 30_000, cacheMaxAge: 600_000 });
  return async (token: string) => {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: opts.issuer,
      audience: opts.audience,
      algorithms: ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256'],
      clockTolerance: 30,
    });
    return principalFromClaims(payload as Record<string, unknown>);
  };
}
