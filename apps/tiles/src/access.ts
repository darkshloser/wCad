// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { Pool } from 'pg';
import { type TokenVerifier, type UserContext, asService, bearerToken, withUser } from '@wcad/access';

/**
 * Tile access (access-control spec §4): every tile request carries the user's token; the service
 * verifies it, maps it to a wCAD user, and asks the DATABASE whether that user may see the
 * project's geometry. Tile generation itself then runs as the user under row-level security.
 *
 * Answers are cached briefly per (user, project) — a pan requests dozens of tiles per second and
 * the answer cannot change faster than a member list is edited. A revoked member therefore keeps
 * tile access for at most PERMISSION_TTL_MS.
 */

export const PERMISSION_TTL_MS = 30_000;
const USER_TTL_MS = 5 * 60_000;

export class TileAccessError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class TileAccess {
  readonly #pool: Pool;
  readonly #verify: TokenVerifier;
  readonly #now: () => number;
  readonly #users = new Map<string, { id: string; at: number }>();
  readonly #allowed = new Map<string, { ok: boolean; at: number }>();

  constructor(pool: Pool, verify: TokenVerifier, now: () => number = Date.now) {
    this.#pool = pool;
    this.#verify = verify;
    this.#now = now;
  }

  /** Token → user context, or 401. */
  async authenticate(authorization: string | undefined): Promise<UserContext> {
    const token = bearerToken(authorization);
    if (!token) throw new TileAccessError(401, 'Sign in required.');
    let principal;
    try {
      principal = await this.#verify(token);
    } catch {
      throw new TileAccessError(401, 'Your session has expired. Sign in again.');
    }
    const cached = this.#users.get(principal.subject);
    let userId: string;
    if (cached && this.#now() - cached.at < USER_TTL_MS) {
      userId = cached.id;
    } else {
      userId = await asService(this.#pool, async (c) =>
        String((await c.query('SELECT app_upsert_user($1, $2, $3) AS id', [principal.subject, principal.email, principal.name])).rows[0].id),
      );
      this.#users.set(principal.subject, { id: userId, at: this.#now() });
    }
    return { userId, groups: principal.groups, isAdmin: principal.isAdmin };
  }

  /** May this user see this project's geometry? Throws 404 otherwise (no existence leak). */
  async requireGeometry(ctx: UserContext, projectId: string): Promise<void> {
    const key = `${ctx.userId}|${ctx.groups.join(',')}|${ctx.isAdmin}|${projectId}`;
    const hit = this.#allowed.get(key);
    let ok: boolean;
    if (hit && this.#now() - hit.at < PERMISSION_TTL_MS) {
      ok = hit.ok;
    } else {
      ok = await withUser(this.#pool, ctx, async (c) =>
        Boolean((await c.query("SELECT app_has($1::bigint, 'view_geometry') AS ok", [projectId])).rows[0]?.ok),
      );
      this.#allowed.set(key, { ok, at: this.#now() });
      if (this.#allowed.size > 50_000) this.#allowed.clear();
    }
    if (!ok) throw new TileAccessError(404, 'Project not found.');
  }
}
