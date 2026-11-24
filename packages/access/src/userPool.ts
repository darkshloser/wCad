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

function settings(ctx: UserContext): string[] {
  return [ctx.userId, JSON.stringify(ctx.groups), ctx.isAdmin ? 'on' : 'off'];
}

/** Escapes a value as an SQL string literal (same rules as pg's escapeLiteral). */
export function sqlLiteral(value: string): string {
  let hasBackslash = false;
  let out = "'";
  for (const ch of value) {
    if (ch === "'") out += "''";
    else if (ch === '\\') {
      out += '\\\\';
      hasBackslash = true;
    } else out += ch;
  }
  out += "'";
  return hasBackslash ? ` E${out}` : out;
}

/**
 * BEGIN and the transaction-local identity in ONE round trip (performance spec B). A
 * parameterless multi-statement query uses PostgreSQL's simple protocol, so the values are inlined
 * as escaped literals; they come from a verified token and the users table, never from a request.
 *
 * Transaction-local (`set_config(..., true)`) everywhere: the identity can never outlive the
 * transaction, which is also what lets the services sit behind a transaction-pooling PgBouncer (N).
 */
export function beginAs(ctx: UserContext, opts: { readOnly?: boolean } = {}): string {
  const [id, groups, admin] = settings(ctx).map(sqlLiteral);
  return (
    `${opts.readOnly ? 'BEGIN READ ONLY' : 'BEGIN'}; ` +
    `SELECT set_config('app.user_id', ${id}, true), set_config('app.user_groups', ${groups}, true), ` +
    `set_config('app.user_admin', ${admin}, true)`
  );
}

/**
 * A pool-shaped view of ONE client that is already inside a transaction, so code written against
 * a pool (PostgresStore) runs inside the caller's transaction: one transaction per request (B).
 * A nested BEGIN/COMMIT/ROLLBACK — PostgresStore.commit's own — becomes a savepoint, so a store
 * rollback undoes only its own work and the caller still decides the outcome.
 */
export function transactionPool(client: PoolClient): Queryable & Pool {
  const scoped: Queryable = {
    query: ((text: string, params?: unknown[]) => client.query(text, params)) as Queryable['query'],
    async connect(): Promise<PoolClient> {
      const nested = Object.create(client) as PoolClient;
      nested.query = ((text: unknown, params?: unknown) => {
        if (typeof text === 'string') {
          const t = text.trim().toUpperCase();
          if (t === 'BEGIN') return client.query('SAVEPOINT wcad_nested');
          if (t === 'COMMIT') return client.query('RELEASE SAVEPOINT wcad_nested');
          if (t === 'ROLLBACK') return client.query('ROLLBACK TO SAVEPOINT wcad_nested');
        }
        return client.query(text as string, params as unknown[]);
      }) as PoolClient['query'];
      nested.release = (() => undefined) as PoolClient['release'];
      return nested;
    },
    async end(): Promise<void> {},
  };
  return scoped as Queryable & Pool;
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
 * - `connect()` (used by PostgresStore.commit for its own transaction) starts the transaction
 *   with the identity already set; the store's own BEGIN is then a no-op, its COMMIT/ROLLBACK end
 *   the transaction, and a release with the transaction still open rolls it back. Transaction-
 *   local throughout, so nothing has to be reset before the connection is reused.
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
        await client.query(beginAs(ctx));
      } catch (err) {
        client.release(err as Error);
        throw err;
      }
      let open = true;
      const realQuery = client.query.bind(client) as (...a: unknown[]) => Promise<QueryResult>;
      const realRelease = client.release.bind(client);
      client.query = ((text: unknown, ...rest: unknown[]) => {
        if (typeof text === 'string') {
          const t = text.trim().toUpperCase();
          if (t === 'BEGIN') return Promise.resolve({ rows: [], rowCount: 0 } as unknown as QueryResult);
          if (t === 'COMMIT' || t === 'ROLLBACK') open = false;
        }
        return realQuery(text, ...rest);
      }) as PoolClient['query'];
      let released = false;
      client.release = ((err?: Error | boolean) => {
        if (released) return;
        released = true;
        client.query = realQuery as PoolClient['query'];
        client.release = realRelease;
        if (err || !open) {
          realRelease(err);
          return;
        }
        realQuery('ROLLBACK')
          .then(() => realRelease())
          .catch((e: Error) => realRelease(e));
      }) as PoolClient['release'];
      return client;
    },
    async end(): Promise<void> {
      // The underlying pool belongs to the service, not to one request.
    },
  };
  return scoped as Queryable & Pool;
}

/**
 * Runs `fn` inside one transaction as `ctx`. Commits on success, rolls back on any error.
 * `readOnly` marks read routes, which may then run on a read-only replica (performance spec N).
 */
export async function withUser<T>(
  pool: Pool,
  ctx: UserContext,
  fn: (client: PoolClient) => Promise<T>,
  opts: { readOnly?: boolean } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(beginAs(ctx, opts));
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

/**
 * A pool-shaped view whose queries run as the tile-preparation service identity
 * (`app.service = 'tile-prep'`, migration 004): read-only, may read the GEOMETRY of every project
 * so zoomed-out tiles can be prepared in the background (performance spec L). Never used for a
 * request made by a user, and attributes stay unreadable to wcad_app regardless.
 */
export function tilePrepPool(pool: Pool): Queryable & Pool {
  const begin = "BEGIN READ ONLY; SELECT set_config('app.service', 'tile-prep', true)";
  const scoped: Queryable = {
    async query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>> {
      const client = await pool.connect();
      try {
        await client.query(begin);
        const result = await client.query<R>(text, params);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async connect(): Promise<PoolClient> {
      throw new Error('tilePrepPool is read-only and does not hand out connections');
    },
    async end(): Promise<void> {},
  };
  return scoped as Queryable & Pool;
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
