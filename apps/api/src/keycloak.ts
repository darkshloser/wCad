// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * The few Keycloak admin calls wCAD needs, made as the `wcad-api` service account (client
 * credentials; its roles are limited to managing and querying users and groups — see
 * docker/keycloak/realm/wcad-realm.json).
 */

export interface KeycloakUser {
  readonly id: string;
  readonly email: string | null;
  readonly name: string | null;
}

export interface NewKeycloakUser {
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly organisation: string | null;
  readonly password: string;
}

export class KeycloakError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** What the API needs from Keycloak; an interface so tests can substitute a fake. */
export interface Directory {
  createUser(user: NewKeycloakUser): Promise<string>;
  findUserByEmail(email: string): Promise<KeycloakUser | null>;
  listGroups(): Promise<string[]>;
}

export interface KeycloakAdminOptions {
  readonly baseUrl: string;
  readonly realm: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

export class KeycloakAdmin implements Directory {
  readonly #opts: KeycloakAdminOptions;
  #token: string | null = null;
  #tokenExpires = 0;

  constructor(opts: KeycloakAdminOptions) {
    this.#opts = opts;
  }

  async createUser(user: NewKeycloakUser): Promise<string> {
    const res = await this.#call('POST', '/users', {
      username: user.email,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      enabled: true,
      emailVerified: false,
      ...(user.organisation ? { attributes: { organisation: [user.organisation] } } : {}),
      credentials: [{ type: 'password', value: user.password, temporary: false }],
    });
    if (res.status === 409) throw new KeycloakError(409, 'An account with this email already exists.');
    if (res.status === 400) {
      const body = (await res.json().catch(() => ({}))) as { errorMessage?: string; error_description?: string };
      throw new KeycloakError(400, body.errorMessage ?? body.error_description ?? 'The password does not meet the policy.');
    }
    if (res.status !== 201) throw new KeycloakError(502, `Keycloak refused the registration (${res.status}).`);
    const location = res.headers.get('location') ?? '';
    const id = location.split('/').pop();
    if (!id) throw new KeycloakError(502, 'Keycloak did not return the new user id.');
    return id;
  }

  async findUserByEmail(email: string): Promise<KeycloakUser | null> {
    const res = await this.#call('GET', `/users?email=${encodeURIComponent(email)}&exact=true&briefRepresentation=true`);
    if (!res.ok) throw new KeycloakError(502, `Keycloak user lookup failed (${res.status}).`);
    const users = (await res.json()) as Array<{ id: string; email?: string; firstName?: string; lastName?: string }>;
    const u = users.find((x) => x.email?.toLowerCase() === email.toLowerCase());
    if (!u) return null;
    const name = [u.firstName, u.lastName].filter(Boolean).join(' ');
    return { id: u.id, email: u.email ?? null, name: name || null };
  }

  async listGroups(): Promise<string[]> {
    const res = await this.#call('GET', '/groups?briefRepresentation=true&max=500');
    if (!res.ok) throw new KeycloakError(502, `Keycloak group lookup failed (${res.status}).`);
    const groups = (await res.json()) as Array<{ name: string }>;
    return groups.map((g) => g.name).sort((a, b) => a.localeCompare(b));
  }

  async #call(method: string, path: string, body?: unknown): Promise<Response> {
    const token = await this.#serviceToken();
    return fetch(`${this.#opts.baseUrl}/admin/realms/${this.#opts.realm}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  async #serviceToken(): Promise<string> {
    if (this.#token && Date.now() < this.#tokenExpires - 30_000) return this.#token;
    const res = await fetch(`${this.#opts.baseUrl}/realms/${this.#opts.realm}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.#opts.clientId,
        client_secret: this.#opts.clientSecret,
      }),
    });
    if (!res.ok) throw new KeycloakError(502, `Keycloak service sign-in failed (${res.status}).`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.#token = body.access_token;
    this.#tokenExpires = Date.now() + body.expires_in * 1000;
    return this.#token;
  }
}
