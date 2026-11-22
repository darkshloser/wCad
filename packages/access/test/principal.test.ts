// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { type KeyLike, SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { bearerToken, principalFromClaims } from '../src/principal.ts';
import { createTokenVerifier } from '../src/verify.ts';

describe('principalFromClaims', () => {
  it('reads a Keycloak access token', () => {
    const p = principalFromClaims({
      sub: 'f3c1-aa',
      email: 'ed@wcad.local',
      given_name: 'Ed',
      family_name: 'Editor',
      groups: ['/Survey team', 'GIS team', '/Survey team'],
      realm_access: { roles: ['offline_access', 'wcad-admin'] },
    });
    expect(p).toEqual({ subject: 'f3c1-aa', email: 'ed@wcad.local', name: 'Ed Editor', groups: ['GIS team', 'Survey team'], isAdmin: true });
  });

  it('defaults safely when claims are missing', () => {
    expect(principalFromClaims({ sub: 'x' })).toEqual({ subject: 'x', email: null, name: null, groups: [], isAdmin: false });
    expect(() => principalFromClaims({})).toThrow();
  });
});

describe('bearerToken', () => {
  it('extracts only well-formed bearer tokens', () => {
    expect(bearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');
    expect(bearerToken('bearer  abc')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken('Bearer')).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });
});

describe('createTokenVerifier', async () => {
  const ISS = 'http://localhost:8080/realms/wcad';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const verify = createTokenVerifier({ issuer: ISS, jwksUrl: 'http://unused', audience: 'wcad-api' }, keys);

  const token = (claims: Record<string, unknown>, opts: { iss?: string; aud?: string; exp?: string; key?: KeyLike } = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(opts.iss ?? ISS)
      .setAudience(opts.aud ?? 'wcad-api')
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '5m')
      .sign(opts.key ?? privateKey);

  it('accepts a valid token', async () => {
    expect((await verify(await token({ sub: 'u1', email: 'a@b.c' }))).subject).toBe('u1');
  });

  it('rejects the wrong issuer, audience, an expired token or a forged signature', async () => {
    await expect(verify(await token({ sub: 'u1' }, { iss: 'http://evil/realms/wcad' }))).rejects.toThrow();
    await expect(verify(await token({ sub: 'u1' }, { aud: 'account' }))).rejects.toThrow();
    await expect(verify(await token({ sub: 'u1' }, { exp: '-2m' }))).rejects.toThrow();
    const other = await generateKeyPair('RS256');
    await expect(verify(await token({ sub: 'u1' }, { key: other.privateKey }))).rejects.toThrow();
    await expect(verify('not-a-token')).rejects.toThrow();
  });
});
