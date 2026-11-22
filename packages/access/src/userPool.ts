// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

/**
 * Who a database query runs for (access-control spec §4).
 *
 * The values become the session settings that migration 002's row-level security reads. They must
 * come from a verified token — never from a request body or URL.
 */
export interface UserContext {
  /** wCAD user id (users.id), as text. */
  readonly userId: string;
  readonly groups: readonly string[];
  readonly isAdmin: boolean;
}

const SET_LOCAL =
  "SELECT set_config('app.user_id', $1, true), set_config('app.user_groups', $2, true), set_config('app.user_admin', $3, true)";
const SET_SESSION =
  "SELECT set_config('app.user_id', $1, false), set_config('app.user_groups', $2, false), set_config('app.user_admin', $3, false)";
const RESET = 'RESET app.user_id; RESET app.user_groups; RESET app.user_admin';

function settings(ctx: UserContext): string[] {
  return [ctx.userId, JSON.stringify(ctx.groups), ctx.isAdmin ? 'on' : 'off'];
}

/** The subset of pg's Pool that the stores use. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
  connect(): Promise<PoolClient>;
  end(): Promise<void>;
}

/**
 * A pool-shaped view of `pool` whose every query runs as `ctx`.
 *
 * - `query()` runs in its own transaction with transaction-local settings, so the identity can
 *   never outlive the statement.
 * - `connect()` (used by PostgresStore.commit for its own transaction) sets session settings and
 *   RESETs them before the connection goes back to the pool; if the reset fails the connection is
 *   destroyed rather than reused with someone else's identity.
 *
 * This is what lets the unchanged PostgresStore run under row-level security.
 */
export function userScopedPool(pool: Pool, ctx: UserContext): Queryable & Pool {
  const scoped: Queryable = {
    async query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>> {
      return withUser(pool, ctx, (client) => client.query<R>(text, params));
    },
    async connect(): Promise<PoolClient> {
      const client = await pool.connect();
      try {
        await client.query(SET_SESSION, settings(ctx));
      } catch (err) {
        client.release(err as Error);
        throw err;
      }
      const realRelease = client.release.bind(client);
      let released = false;
      client.release = ((err?: Error | boolean) => {
        if (released) return;
        released = true;
        if (err) {
          realRelease(err);
          return;
        }
        client
          .query(RESET)
          .then(() => realRelease())
          .catch((resetErr: Error) => realRelease(resetErr));
      }) as PoolClient['release'];
      return client;
    },
    async end(): Promise<void> {
      // The underlying pool belongs to the service, not to one request.
    },
  };
  return scoped as Queryable & Pool;
}

/** Runs `fn` inside one transaction as `ctx`. Commits on success, rolls back on any error. */
export async function withUser<T>(pool: Pool, ctx: UserContext, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(SET_LOCAL, settings(ctx));
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** For calls made before a user id exists (sign-in upsert, registration). */
export async function asService<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}
