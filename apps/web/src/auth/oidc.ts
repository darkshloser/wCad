// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * Sign-in with Keycloak: OpenID Connect Authorization Code flow with PKCE
 * (knowledge/access-control-spec.md §1).
 *
 * - Tokens live in memory only (never localStorage/sessionStorage). A reload signs in again, which
 *   is instant while the Keycloak session cookie is valid.
 * - Only the one-time PKCE verifier, the state and the page to return to are kept in
 *   sessionStorage, for the duration of the redirect.
 * - The access token is refreshed shortly before it expires.
 *
 * The pure helpers at the top are unit-tested; `AuthSession` wires them to the browser.
 */

export interface OidcConfig {
  /** e.g. http://localhost:8080/realms/wcad */
  readonly authority: string;
  readonly clientId: string;
  /** Where Keycloak sends the browser back, e.g. http://localhost:5173/app */
  readonly redirectUri: string;
  /** Where sign-out ends, e.g. http://localhost:5173/ */
  readonly postLogoutUri: string;
  /**
   * Token endpoint the page fetches. Defaults to the authority's; in development it is a
   * same-origin path proxied to Keycloak (vite.config.ts), so no cross-port request is needed.
   * Redirects (sign-in, sign-out) still go to the authority itself.
   */
  readonly tokenUrl?: string;
}

export interface Tokens {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly idToken: string | null;
  /** ms since epoch. */
  readonly expiresAt: number;
}

export interface UserInfo {
  readonly subject: string;
  readonly email: string | null;
  readonly name: string | null;
}

export const SCOPES = 'openid profile email';
const PENDING_KEY = 'wcad.oidc.pending';

// ------------------------------------------------------------------------------- pure helpers

export function base64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomString(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export function authorizeUrl(
  cfg: OidcConfig,
  p: { state: string; challenge: string; loginHint?: string; register?: boolean },
): string {
  const endpoint = `${cfg.authority}/protocol/openid-connect/${p.register ? 'registrations' : 'auth'}`;
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: SCOPES,
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
  });
  if (p.loginHint) q.set('login_hint', p.loginHint);
  return `${endpoint}?${q.toString()}`;
}

export type CallbackParams = { kind: 'code'; code: string; state: string } | { kind: 'error'; error: string; description: string };

/** Reads Keycloak's redirect back to us, or null when the URL is not a sign-in callback. */
export function parseCallback(search: string): CallbackParams | null {
  const q = new URLSearchParams(search);
  const error = q.get('error');
  if (error) return { kind: 'error', error, description: q.get('error_description') ?? error };
  const code = q.get('code');
  const state = q.get('state');
  if (code && state) return { kind: 'code', code, state };
  return null;
}

/** The URL without the callback parameters (code, state, session_state, iss, error…). */
export function stripCallbackParams(href: string): string {
  const u = new URL(href);
  for (const k of ['code', 'state', 'session_state', 'iss', 'error', 'error_description']) u.searchParams.delete(k);
  return u.pathname + (u.searchParams.toString() ? `?${u.searchParams.toString()}` : '') + u.hash;
}

export function tokensFromResponse(body: Record<string, unknown>, now: number): Tokens {
  const access = body['access_token'];
  if (typeof access !== 'string') throw new Error('Sign-in response has no access token');
  const expiresIn = typeof body['expires_in'] === 'number' ? body['expires_in'] : 300;
  return {
    accessToken: access,
    refreshToken: typeof body['refresh_token'] === 'string' ? body['refresh_token'] : null,
    idToken: typeof body['id_token'] === 'string' ? body['id_token'] : null,
    expiresAt: now + expiresIn * 1000,
  };
}

/** Claims of a JWT for DISPLAY only (no verification — the servers verify). */
export function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const part = jwt.split('.')[1];
  if (!part) return {};
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    return JSON.parse(decodeURIComponent(escape(json))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function userFromTokens(t: Tokens): UserInfo {
  const c = decodeJwtPayload(t.idToken ?? t.accessToken);
  const s = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return { subject: s(c['sub']) ?? '', email: s(c['email']), name: s(c['name']) ?? s(c['preferred_username']) };
}

/** Refresh when less than this remains. */
export const REFRESH_MARGIN_MS = 60_000;

export function needsRefresh(t: Tokens, now: number): boolean {
  return t.expiresAt - now < REFRESH_MARGIN_MS;
}

// ------------------------------------------------------------------------------- browser session

interface Pending {
  readonly state: string;
  readonly verifier: string;
  readonly returnTo: string;
}

export class AuthSession {
  readonly #cfg: OidcConfig;
  #tokens: Tokens | null = null;
  #refreshing: Promise<void> | null = null;
  #callback: { readonly href: string; readonly result: Promise<string | null> } | null = null;

  constructor(cfg: OidcConfig) {
    this.#cfg = cfg;
  }

  get signedIn(): boolean {
    return this.#tokens !== null;
  }

  get user(): UserInfo | null {
    return this.#tokens ? userFromTokens(this.#tokens) : null;
  }

  /** Redirects to Keycloak. `returnTo` is the wCAD path to come back to after signing in. */
  async login(opts: { returnTo?: string; loginHint?: string; register?: boolean } = {}): Promise<never> {
    const verifier = randomString(48);
    const pending: Pending = { state: randomString(16), verifier, returnTo: opts.returnTo ?? '/app' };
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    window.location.assign(
      authorizeUrl(this.#cfg, {
        state: pending.state,
        challenge: await pkceChallenge(verifier),
        ...(opts.loginHint ? { loginHint: opts.loginHint } : {}),
        ...(opts.register ? { register: true } : {}),
      }),
    );
    return new Promise<never>(() => {});
  }

  /**
   * Completes a sign-in redirect. Returns the path to continue at, or null when the URL was not a
   * callback. Throws with Keycloak's message when sign-in failed or the state does not match.
   */
  handleCallback(href: string): Promise<string | null> {
    // Idempotent per URL: React (StrictMode in development) may run the calling effect twice, and
    // the pending state is single-use — a second, independent attempt would always fail.
    if (this.#callback?.href !== href) this.#callback = { href, result: this.#completeCallback(href) };
    return this.#callback.result;
  }

  async #completeCallback(href: string): Promise<string | null> {
    const cb = parseCallback(new URL(href).search);
    if (!cb) return null;
    const raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
    if (cb.kind === 'error') throw new Error(cb.description);
    const pending = raw ? (JSON.parse(raw) as Pending) : null;
    // The state ties this response to the request we made; anything else could be forged.
    if (!pending || pending.state !== cb.state) throw new Error('Sign-in response did not match the request. Try again.');

    this.#tokens = await this.#tokenRequest({
      grant_type: 'authorization_code',
      code: cb.code,
      redirect_uri: this.#cfg.redirectUri,
      code_verifier: pending.verifier,
    });
    return pending.returnTo;
  }

  /** A valid access token, refreshed first when close to expiry. Null when not signed in. */
  async accessToken(): Promise<string | null> {
    if (!this.#tokens) return null;
    if (needsRefresh(this.#tokens, Date.now())) await this.#refresh();
    return this.#tokens?.accessToken ?? null;
  }

  /** Ends the Keycloak session too, then lands on the landing page. */
  logout(): void {
    const idToken = this.#tokens?.idToken;
    this.#tokens = null;
    const q = new URLSearchParams({ client_id: this.#cfg.clientId, post_logout_redirect_uri: this.#cfg.postLogoutUri });
    if (idToken) q.set('id_token_hint', idToken);
    window.location.assign(`${this.#cfg.authority}/protocol/openid-connect/logout?${q.toString()}`);
  }

  async #refresh(): Promise<void> {
    if (this.#refreshing) return this.#refreshing;
    const refreshToken = this.#tokens?.refreshToken;
    if (!refreshToken) {
      this.#tokens = null;
      return;
    }
    this.#refreshing = this.#tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken })
      .then((t) => {
        this.#tokens = t;
      })
      .catch(() => {
        // Session ended at Keycloak (timeout, sign-out elsewhere): treat as signed out.
        this.#tokens = null;
      })
      .finally(() => {
        this.#refreshing = null;
      });
    return this.#refreshing;
  }

  async #tokenRequest(params: Record<string, string>): Promise<Tokens> {
    const res = await fetch(this.#cfg.tokenUrl ?? `${this.#cfg.authority}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.#cfg.clientId, ...params }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(String(body['error_description'] ?? body['error'] ?? `Sign-in failed (${res.status})`));
    return tokensFromResponse(body, Date.now());
  }
}

export function oidcConfigFromEnv(env: Record<string, unknown>, origin: string): OidcConfig {
  return {
    authority: String(env['VITE_OIDC_AUTHORITY'] ?? 'http://localhost:8080/realms/wcad').replace(/\/+$/, ''),
    clientId: String(env['VITE_OIDC_CLIENT_ID'] ?? 'wcad-web'),
    redirectUri: `${origin}/app`,
    postLogoutUri: `${origin}/`,
    ...(typeof env['VITE_OIDC_TOKEN_URL'] === 'string' && env['VITE_OIDC_TOKEN_URL']
      ? { tokenUrl: env['VITE_OIDC_TOKEN_URL'] }
      : {}),
  };
}
