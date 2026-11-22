// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * Server-side registration checks and a small rate limiter. The browser runs the same checks for
 * usability; these are the ones that count. Keycloak enforces its password policy on top.
 */

/** Version of the terms and privacy notice the user accepts; stored with the consent (spec §5). */
export const CONSENT_VERSION = '2026-11-19';
export const MIN_PASSWORD_LENGTH = 12;

export interface Registration {
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly organisation: string | null;
  readonly password: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type RegistrationResult = { ok: true; value: Registration } | { ok: false; field: string; message: string };

export function parseRegistration(body: unknown): RegistrationResult {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const name = s(b['name']);
  const email = s(b['email']).toLowerCase();
  const organisation = s(b['organisation']);
  const password = typeof b['password'] === 'string' ? b['password'] : '';

  if (name.length < 2 || name.length > 120) return { ok: false, field: 'name', message: 'Enter your full name.' };
  // Keycloak's user profile requires a last name; without one it interrupts the first sign-in.
  if (!/\S\s+\S/.test(name)) return { ok: false, field: 'name', message: 'Enter your first and family name.' };
  if (!EMAIL.test(email) || email.length > 254) return { ok: false, field: 'email', message: 'Enter a valid work email.' };
  if (organisation.length > 200) return { ok: false, field: 'organisation', message: 'Organisation is too long.' };
  if (password.length < MIN_PASSWORD_LENGTH || password.length > 256) {
    return { ok: false, field: 'password', message: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (b['consent'] !== true) {
    return { ok: false, field: 'consent', message: 'Accept the terms and privacy notice to continue.' };
  }

  const space = name.indexOf(' ');
  const firstName = space > 0 ? name.slice(0, space) : name;
  const lastName = space > 0 ? name.slice(space + 1).trim() : '';
  return { ok: true, value: { email, firstName, lastName, organisation: organisation || null, password } };
}

/** Fixed-window limiter: at most `limit` hits per key per `windowMs`. In memory, per instance. */
export class RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #hits = new Map<string, { count: number; start: number }>();

  constructor(limit: number, windowMs: number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  allow(key: string, now = Date.now()): boolean {
    const h = this.#hits.get(key);
    if (!h || now - h.start >= this.#windowMs) {
      this.#hits.set(key, { count: 1, start: now });
      if (this.#hits.size > 10_000) this.#prune(now);
      return true;
    }
    h.count++;
    return h.count <= this.#limit;
  }

  #prune(now: number): void {
    for (const [k, h] of this.#hits) if (now - h.start >= this.#windowMs) this.#hits.delete(k);
  }
}
