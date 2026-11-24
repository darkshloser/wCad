// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';

/**
 * Per-request timing for the `Server-Timing` header (knowledge/performance-and-sync-spec.md §1):
 * how long a request spent in the database, so "is it the network, the API or the database?" is
 * answered by a number in DevTools rather than by guessing.
 */
export interface RequestTiming {
  db: number;
  queries: number;
}

export const requestTiming = new AsyncLocalStorage<RequestTiming>();

const TIMED = Symbol('wcad.timed');

function timeClient(client: PoolClient): PoolClient {
  const c = client as PoolClient & { [TIMED]?: true };
  if (c[TIMED]) return client;
  const query = client.query.bind(client) as (...args: unknown[]) => unknown;
  c.query = ((...args: unknown[]) => {
    const store = requestTiming.getStore();
    const t0 = performance.now();
    const result = query(...args);
    if (store && result && typeof (result as Promise<unknown>).finally === 'function') {
      return (result as Promise<unknown>).finally(() => {
        store.db += performance.now() - t0;
        store.queries++;
      });
    }
    return result;
  }) as PoolClient['query'];
  c[TIMED] = true;
  return client;
}

/** Makes every query on clients from `pool` count towards the current request's timing. */
export function instrumentPool(pool: Pool): Pool {
  const connect = pool.connect.bind(pool) as (cb?: unknown) => unknown;
  (pool as { connect: unknown }).connect = (cb?: (err: Error | undefined, client?: PoolClient, done?: unknown) => void) => {
    if (typeof cb === 'function') {
      return connect((err: Error | undefined, client?: PoolClient, done?: unknown) => cb(err, client ? timeClient(client) : client, done));
    }
    return (connect() as Promise<PoolClient>).then(timeClient);
  };
  return pool;
}

export function serverTimingHeader(t: RequestTiming, totalMs: number): string {
  return `db;dur=${t.db.toFixed(1)};desc="${t.queries} queries", total;dur=${totalMs.toFixed(1)}`;
}
