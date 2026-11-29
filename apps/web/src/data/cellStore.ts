// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { ELEMENTS_FORMAT_VERSION, type ElementRecord } from '@wcad/store-contract';

/**
 * Cells kept between sessions (knowledge/performance-and-sync-spec.md V): per user, project and
 * tile epoch, in IndexedDB. A kept cell is shown at once and brought up to date with the changes
 * since it was stored. Deleted on sign-out.
 */

export interface StoredCell {
  readonly key: string;
  readonly projectId: string;
  /** The edit counter the content is at least as new as. */
  readonly v: string;
  readonly elements: readonly ElementRecord[];
  readonly savedAt: number;
}

/** The storage underneath, so the rules are tested without a browser. */
export interface CellKv {
  get(key: string): Promise<StoredCell | undefined>;
  put(cell: StoredCell): Promise<void>;
  /** Every key, oldest first. */
  keys(): Promise<Array<{ key: string; projectId: string; savedAt: number }>>;
  delete(keys: readonly string[]): Promise<void>;
  clear(): Promise<void>;
}

/** How many cells are kept per user; the oldest go first. */
export const MAX_STORED_CELLS = 3000;

export function storedCellKey(projectId: string, epoch: string, z: number, x: number, y: number, lod: number): string {
  return `${projectId}:${epoch}:${z}/${x}/${y}:${lod}:f${ELEMENTS_FORMAT_VERSION}`;
}

/**
 * Applies changes made after a stored cell's version: deleted objects leave, changed and created
 * ones are replaced by their current exact records (when they still touch the cell).
 */
export function mergeDelta(
  stored: readonly ElementRecord[],
  changes: ReadonlyArray<{ id: string; op: 'create' | 'update' | 'delete' }>,
  current: readonly ElementRecord[],
): ElementRecord[] {
  const gone = new Set(changes.map((c) => c.id));
  const kept = stored.filter((e) => !gone.has(e.id));
  return [...kept, ...current];
}

export class CellStore {
  readonly #kv: CellKv;
  #writes = 0;

  constructor(kv: CellKv) {
    this.#kv = kv;
  }

  async get(key: string): Promise<StoredCell | undefined> {
    try {
      return await this.#kv.get(key);
    } catch {
      return undefined;
    }
  }

  async put(cell: Omit<StoredCell, 'savedAt'>): Promise<void> {
    try {
      await this.#kv.put({ ...cell, savedAt: Date.now() });
      // Trim now and then, not on every write.
      if (++this.#writes % 50 === 0) await this.trim();
    } catch {
      // Storage full or unavailable (private browsing): the cell is simply not kept.
    }
  }

  async trim(max = MAX_STORED_CELLS): Promise<void> {
    const all = await this.#kv.keys();
    if (all.length > max) await this.#kv.delete(all.slice(0, all.length - max).map((k) => k.key));
  }

  /** Access to a project ended, or its cells are not trusted any more. */
  async forgetProject(projectId: string): Promise<void> {
    try {
      const all = await this.#kv.keys();
      await this.#kv.delete(all.filter((k) => k.projectId === projectId).map((k) => k.key));
    } catch {
      // Best-effort.
    }
  }

  async clear(): Promise<void> {
    try {
      await this.#kv.clear();
    } catch {
      // Best-effort.
    }
  }
}

/** In memory: for tests, and where IndexedDB is unavailable. */
export class MemoryCellKv implements CellKv {
  readonly #map = new Map<string, StoredCell>();
  async get(key: string) {
    return this.#map.get(key);
  }
  async put(cell: StoredCell) {
    this.#map.set(cell.key, cell);
  }
  async keys() {
    return [...this.#map.values()].sort((a, b) => a.savedAt - b.savedAt).map((c) => ({ key: c.key, projectId: c.projectId, savedAt: c.savedAt }));
  }
  async delete(keys: readonly string[]) {
    for (const k of keys) this.#map.delete(k);
  }
  async clear() {
    this.#map.clear();
  }
}

const STORE = 'cells';

/** IndexedDB, one database per user so a shared computer never mixes accounts. */
export class IndexedDbCellKv implements CellKv {
  readonly #db: Promise<IDBDatabase>;

  constructor(userId: string) {
    this.#db = new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName(userId), 1);
      req.onupgradeneeded = () => {
        const os = req.result.createObjectStore(STORE, { keyPath: 'key' });
        os.createIndex('savedAt', 'savedAt');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async get(key: string): Promise<StoredCell | undefined> {
    return this.#run('readonly', (os) => os.get(key)) as Promise<StoredCell | undefined>;
  }

  async put(cell: StoredCell): Promise<void> {
    await this.#run('readwrite', (os) => os.put(cell));
  }

  async keys(): Promise<Array<{ key: string; projectId: string; savedAt: number }>> {
    const db = await this.#db;
    return new Promise((resolve, reject) => {
      const out: Array<{ key: string; projectId: string; savedAt: number }> = [];
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).index('savedAt').openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return resolve(out);
        const v = c.value as StoredCell;
        out.push({ key: v.key, projectId: v.projectId, savedAt: v.savedAt });
        c.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async delete(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const db = await this.#db;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const os = tx.objectStore(STORE);
      for (const k of keys) os.delete(k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async clear(): Promise<void> {
    await this.#run('readwrite', (os) => os.clear());
  }

  async #run(mode: IDBTransactionMode, fn: (os: IDBObjectStore) => IDBRequest): Promise<unknown> {
    const db = await this.#db;
    return new Promise((resolve, reject) => {
      const req = fn(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
}

const dbName = (userId: string) => `wcad-cells-${userId}`;

/** The cell store for a user: IndexedDB when the browser offers it, else memory only. */
export function cellStoreFor(userId: string): CellStore {
  try {
    if (typeof indexedDB !== 'undefined') return new CellStore(new IndexedDbCellKv(userId));
  } catch {
    // Fall through.
  }
  return new CellStore(new MemoryCellKv());
}

/** Sign-out (spec V): every kept cell of this user goes. */
export async function forgetLocalCells(userId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(dbName(userId));
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}
