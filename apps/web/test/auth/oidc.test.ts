// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
// Sign-in helpers (access-control spec §1). The browser flow itself is covered by the e2e specs.

import { describe, expect, it } from 'vitest';
import {
  authorizeUrl,
  base64Url,
  decodeJwtPayload,
  needsRefresh,
  oidcConfigFromEnv,
  parseCallback,
  pkceChallenge,
  stripCallbackParams,
  tokensFromResponse,
  userFromTokens,
} from '../../src/auth/oidc.ts';

const cfg = oidcConfigFromEnv({ VITE_OIDC_AUTHORITY: 'http://localhost:8080/realms/wcad/', VITE_OIDC_CLIENT_ID: 'wcad-web' }, 'http://localhost:5173');

describe('config', () => {
  it('derives redirect and post-logout URLs from the origin', () => {
    expect(cfg).toEqual({
      authority: 'http://localhost:8080/realms/wcad',
      clientId: 'wcad-web',
      redirectUri: 'http://localhost:5173/app',
      postLogoutUri: 'http://localhost:5173/',
    });
  });

  it('takes a same-origin token URL when configured', () => {
    const t = '/idp/realms/wcad/protocol/openid-connect/token';
    expect(oidcConfigFromEnv({ VITE_OIDC_TOKEN_URL: t }, 'http://localhost:5173').tokenUrl).toBe(t);
  });
});

describe('PKCE', () => {
  it('base64url has no padding or unsafe characters', () => {
    expect(base64Url(new Uint8Array([251, 255, 254]))).toBe('-__-');
  });

  it('challenge is SHA-256 of the verifier (RFC 7636 appendix B)', async () => {
    expect(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('authorize URL carries the challenge, state and S256', () => {
    const u = new URL(authorizeUrl(cfg, { state: 's1', challenge: 'c1', loginHint: 'a@b.c' }));
    expect(u.pathname).toBe('/realms/wcad/protocol/openid-connect/auth');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: 'wcad-web',
      redirect_uri: 'http://localhost:5173/app',
      response_type: 'code',
      scope: 'openid profile email',
      state: 's1',
      code_challenge: 'c1',
      code_challenge_method: 'S256',
      login_hint: 'a@b.c',
    });
    expect(new URL(authorizeUrl(cfg, { state: 's', challenge: 'c', register: true })).pathname).toMatch(/registrations$/);
  });
});

describe('callback', () => {
  it('recognises a code, an error, or nothing', () => {
    expect(parseCallback('?code=abc&state=s1&session_state=x')).toEqual({ kind: 'code', code: 'abc', state: 's1' });
    expect(parseCallback('?error=access_denied&error_description=Nope')).toEqual({ kind: 'error', error: 'access_denied', description: 'Nope' });
    expect(parseCallback('?project=4')).toBeNull();
  });

  it('removes the one-time parameters but keeps the project', () => {
    expect(stripCallbackParams('http://localhost:5173/app?project=4&code=abc&state=s&session_state=x&iss=y')).toBe('/app?project=4');
  });
});

describe('tokens', () => {
  const jwt = (claims: object) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`;

  it('reads a token response and refreshes before expiry', () => {
    const t = tokensFromResponse({ access_token: 'a', refresh_token: 'r', id_token: 'i', expires_in: 300 }, 1_000);
    expect(t).toEqual({ accessToken: 'a', refreshToken: 'r', idToken: 'i', expiresAt: 301_000 });
    expect(needsRefresh(t, 200_000)).toBe(false);
    expect(needsRefresh(t, 250_000)).toBe(true);
    expect(() => tokensFromResponse({}, 0)).toThrow();
  });

  it('shows the user from the ID token claims', () => {
    const t = tokensFromResponse({ access_token: 'a', id_token: jwt({ sub: 'u1', email: 'ed@wcad.local', name: 'Ed Editor' }) }, 0);
    expect(userFromTokens(t)).toEqual({ subject: 'u1', email: 'ed@wcad.local', name: 'Ed Editor' });
    expect(decodeJwtPayload('garbage')).toEqual({});
  });
});
