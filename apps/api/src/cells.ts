// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { promisify } from 'node:util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import type Redis from 'ioredis';
import { ELEMENTS_FORMAT_VERSION } from '@wcad/store-contract';

/**
 * The editable copy in fixed grid cells (knowledge/performance-and-sync-spec.md S): cells are
 * built once per project version and kept in a shared cache, compressed (spec X), so the next user
 * — or the same user panning back — costs no database work.
 */

/** How long a built cell is kept (spec §4: server cell cache). */
export const CELL_TTL_SECONDS = 600;

export interface CellCache {
  get(key: string): Promise<Uint8Array | null>;
  set(key: string, value: Uint8Array): Promise<void>;
}

/**
 * Cache key of a built cell. `v` is the edit counter the client asked with: the content is at least
 * that new. `epoch` changes with every import or undo; `lod` with the zoom of the cell.
 */
export function cellKey(projectId: string, epoch: string, z: number, x: number, y: number, lod: number, v: string): string {
  // The element format is part of the key: a cell built in an older format is never served.
  return `cell:${projectId}:${epoch}:${z}/${x}/${y}:${lod}:${v}:f${ELEMENTS_FORMAT_VERSION}`;
}

export const gzip = promisify(gzipCb) as (data: Uint8Array, opts?: { level?: number }) => Promise<Buffer>;
export const gunzip = promisify(gunzipCb) as (data: Uint8Array) => Promise<Buffer>;

/** Shared cache in Valkey, as for tiles. A failing cache never fails a request. */
export class ValkeyCellCache implements CellCache {
  readonly #client: Redis;
  readonly #ttl: number;

  constructor(client: Redis, ttlSeconds = CELL_TTL_SECONDS) {
    this.#client = client;
    this.#ttl = ttlSeconds;
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const b = await this.#client.getBuffer(key);
      return b ? new Uint8Array(b) : null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: Uint8Array): Promise<void> {
    try {
      await this.#client.set(key, Buffer.from(value), 'EX', this.#ttl);
    } catch {
      // Best-effort.
    }
  }
}

/** In-process cache bounded by bytes, for tests and for running without Valkey. */
export class MemoryCellCache implements CellCache {
  readonly #map = new Map<string, { value: Uint8Array; until: number }>();
  readonly #maxBytes: number;
  readonly #ttlMs: number;
  #bytes = 0;

  constructor(maxBytes = 128 * 1024 * 1024, ttlSeconds = CELL_TTL_SECONDS) {
    this.#maxBytes = maxBytes;
    this.#ttlMs = ttlSeconds * 1000;
  }

  async get(key: string): Promise<Uint8Array | null> {
    const e = this.#map.get(key);
    if (!e) return null;
    if (e.until < Date.now()) {
      this.#drop(key);
      return null;
    }
    this.#map.delete(key);
    this.#map.set(key, e);
    return e.value;
  }

  async set(key: string, value: Uint8Array): Promise<void> {
    this.#drop(key);
    this.#map.set(key, { value, until: Date.now() + this.#ttlMs });
    this.#bytes += value.length;
    while (this.#bytes > this.#maxBytes) {
      const oldest = this.#map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#drop(oldest);
    }
  }

  #drop(key: string): void {
    const e = this.#map.get(key);
    if (!e) return;
    this.#bytes -= e.value.length;
    this.#map.delete(key);
  }
}

/** A read copy that has not yet seen the edit counter the client asked for. */
export class ReplicaBehind extends Error {
  constructor() {
    super('read copy behind the requested version');
  }
}
