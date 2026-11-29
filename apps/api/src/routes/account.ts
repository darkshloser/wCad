// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { asService, withUser } from '@wcad/access';
import { HttpError, ok } from '../http.ts';
import { KeycloakError } from '../keycloak.ts';
import { CONSENT_VERSION, RateLimiter, parseRegistration } from '../registration.ts';
import type { RouteContext } from './context.ts';

/** Self-registration and the signed-in user's own data (access-control spec; GDPR export and erase). */
export function addAccountRoutes(ctx: RouteContext): void {
  const { router, authed, forgetUser } = ctx;
  const { pool, directory } = ctx.deps;
  const registrations = new RateLimiter(5, 10 * 60_000);

  router.add('POST', '/register', async (req) => {
    if (!registrations.allow(req.ip)) {
      throw new HttpError(429, 'rate_limited', 'Too many registration attempts. Try again in a few minutes.');
    }
    const parsed = parseRegistration(req.body);
    if (!parsed.ok) return { status: 400, body: { error: 'invalid', field: parsed.field, message: parsed.message } };
    const r = parsed.value;
    let subject: string;
    try {
      subject = await directory.createUser(r);
    } catch (err) {
      if (err instanceof KeycloakError) {
        const field = err.status === 409 ? 'email' : err.status === 400 ? 'password' : undefined;
        return { status: err.status === 409 || err.status === 400 ? err.status : 502, body: { error: 'registration_failed', field, message: err.message } };
      }
      throw err;
    }
    const name = [r.firstName, r.lastName].filter(Boolean).join(' ');
    await asService(pool, (c) => c.query('SELECT app_register_user($1, $2, $3, $4)', [subject, r.email, name, CONSENT_VERSION]));
    return ok({ status: 'registered', email: r.email }, 201);
  });


  router.add('GET', '/me', authed(async (_req, auth) => {
    return ok({
      id: auth.ctx.userId,
      email: auth.principal.email,
      name: auth.principal.name,
      groups: auth.principal.groups,
      isAdmin: auth.principal.isAdmin,
    });
  }));

  router.add('GET', '/me/export', authed(async (_req, auth) => {
    const data = await withUser(pool, auth.ctx, async (c) => (await c.query('SELECT app_my_export() AS x')).rows[0].x);
    return ok(data);
  }));

  router.add('DELETE', '/me', authed(async (_req, auth) => {
    await withUser(pool, auth.ctx, (c) => c.query('SELECT app_erase_me()'));
    forgetUser(auth.principal.subject);
    return ok({ status: 'erased' });
  }));
}
