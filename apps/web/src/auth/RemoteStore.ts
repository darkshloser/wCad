// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import {
  ELEMENTS_FORMAT_VERSION,
  type Change,
  type CommitResult,
  type ElementRecord,
  type GeometryStore,
  type QueryOptions,
  type SnapVertex,
} from '@wcad/store-contract';
import type { BlockDefinitionData } from '../map/blockDraw.ts';
import { type ChangesResult, StaleProjectError, type WorkingSetResult, type WorkingSetSource } from '../map/workingSetPlan.ts';
import { type Api, ApiError, apiTimings } from './api.ts';
import { type CellStore, mergeDelta, storedCellKey } from './cellStore.ts';
import { ElementFetcher } from './elementFetch.ts';

/**
 * The GeometryStore contract over the wCAD API, for one project. Replaces the in-memory store, so
 * drawings are saved on the server and survive a reload — and every read and write is checked
 * against the user's rights by the API and the database.
 *
 * Coordinates travel as JSON numbers, which round-trip float64 exactly (JSON.stringify writes the
 * shortest representation that parses back to the same double).
 */
export class RemoteStore implements GeometryStore, WorkingSetSource {
  readonly name = 'remote';
  readonly #api: Api;
  readonly #projectId: string;
  readonly #fetcher = new ElementFetcher();
  readonly #cells: CellStore | null;

  /** `cells`: where cells are kept between sessions (performance spec V); none = not kept. */
  constructor(api: Api, projectId: string, cells: CellStore | null = null) {
    this.#api = api;
    this.#projectId = projectId;
    this.#cells = cells;
  }

  /** The working copy for an area, binary and decoded off the main thread (spec H, P, I). */
  async workingSet(bbox: BBox, opts: { exclude?: BBox | null; limit?: number } = {}): Promise<WorkingSetResult> {
    const r = await this.#fetcher.fetch({
      url: this.#api.url(this.#path('working-set')),
      token: await this.#api.token(),
      body: { bbox, ...(opts.exclude ? { exclude: opts.exclude } : {}), ...(opts.limit ? { limit: opts.limit } : {}) },
    });
    if (!r.ok) throw new ApiError(r.status, r.code, r.message);
    apiTimings.record(r.stats.totalMs);
    for (const e of r.elements) (e as { projectId: string }).projectId = this.#projectId;
    return { truncated: r.truncated, elements: r.elements, stats: r.stats };
  }

  /**
   * One cell of the editable copy (spec S): GET, so the browser and the server can cache it. A
   * copy kept from an earlier session (spec V) is used instead when it can be brought up to date
   * with the changes since it was stored.
   */
  async cell(
    z: number,
    x: number,
    y: number,
    opts: { v: string; e: string; lod: number; bbox: BBox; signal?: AbortSignal },
  ): Promise<WorkingSetResult | null> {
    const key = storedCellKey(this.#projectId, opts.e, z, x, y, opts.lod);
    const kept = await this.#fromKept(key, opts.v, opts.bbox);
    if (kept) return kept;
    if (opts.signal?.aborted) return null;
    const r = await this.#fetcher.fetch(
      {
        // `f`: the element format — a browser never reuses a cell kept in an older one.
        url: this.#api.url(
          `${this.#path(`cells/${z}/${x}/${y}`)}?v=${encodeURIComponent(opts.v)}&e=${encodeURIComponent(opts.e)}&f=${ELEMENTS_FORMAT_VERSION}`,
        ),
        token: await this.#api.token(),
        method: 'GET',
      },
      opts.signal,
    );
    if (!r.ok) {
      if (r.code === 'aborted') return null;
      if (r.code === 'stale_epoch') throw new StaleProjectError();
      throw new ApiError(r.status, r.code, r.message);
    }
    if (!r.stats.browserCache) apiTimings.record(r.stats.totalMs);
    for (const e of r.elements) (e as { projectId: string }).projectId = this.#projectId;
    if (!r.truncated) void this.#cells?.put({ key, projectId: this.#projectId, v: opts.v, elements: r.elements });
    return { truncated: r.truncated, elements: r.elements, stats: r.stats };
  }

  /** A kept cell, up to date — or null when there is none or too much changed since. */
  async #fromKept(key: string, v: string, bbox: BBox): Promise<WorkingSetResult | null> {
    if (!this.#cells) return null;
    const t0 = performance.now();
    const kept = await this.#cells.get(key);
    if (!kept) return null;
    let elements: ElementRecord[] = [...kept.elements];
    let seq = kept.v;
    if (BigInt(kept.v) < BigInt(v)) {
      let delta: ChangesResult;
      try {
        delta = await this.changesSince(kept.v, bbox);
      } catch (err) {
        // No access any more: nothing of this project stays on the device (spec V).
        if (err instanceof ApiError && (err.status === 403 || err.status === 404)) await this.#cells.forgetProject(this.#projectId);
        return null;
      }
      if (delta.reload) return null;
      const changed = delta.changes.filter((c) => c.op !== 'delete').map((c) => c.id);
      const current: ElementRecord[] = [];
      for (let i = 0; i < changed.length; i += 2000) {
        current.push(...(await this.getExact(changed.slice(i, i + 2000))).filter((e) => touches(e.bbox, bbox)));
      }
      elements = mergeDelta(elements, delta.changes, current);
      seq = delta.seq;
      void this.#cells.put({ key, projectId: this.#projectId, v: seq, elements });
    }
    return {
      truncated: false,
      elements,
      stats: { totalMs: performance.now() - t0, serverMs: null, dbMs: null, decodeMs: 0, bytes: 0, objects: elements.length, browserCache: true, serverCache: null },
    };
  }

  /** Exact block definitions, for drawing references (block-management spec §4). */
  async blockDefinitions(ids: readonly string[]): Promise<BlockDefinitionData[]> {
    const out: BlockDefinitionData[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      out.push(...(await this.#api.post<{ definitions: BlockDefinitionData[] }>(this.#path('block-definitions'), { ids: ids.slice(i, i + 500) })).definitions);
    }
    return out;
  }

  /** Colleagues' changes after `since` inside an area (spec O). */
  changesSince(since: string, bbox: BBox | null): Promise<ChangesResult> {
    const q = new URLSearchParams({ since, ...(bbox ? { bbox: bbox.join(',') } : {}) });
    return this.#api.get<ChangesResult>(`${this.#path('changes')}?${q.toString()}`);
  }

  dispose(): void {
    this.#fetcher.dispose();
  }

  async getExact(ids: readonly string[]): Promise<ElementRecord[]> {
    if (ids.length === 0) return [];
    return (await this.#api.post<{ elements: ElementRecord[] }>(this.#path('exact'), { ids })).elements;
  }

  async queryBBox(_projectId: string, bbox: BBox, opts: QueryOptions = {}): Promise<ElementRecord[]> {
    return (await this.#api.post<{ elements: ElementRecord[] }>(this.#path('query'), { bbox, ...(opts.limit ? { limit: opts.limit } : {}) }))
      .elements;
  }

  async snapCandidates(_projectId: string, bbox: BBox, limit: number): Promise<SnapVertex[]> {
    return (await this.#api.post<{ candidates: SnapVertex[] }>(this.#path('snap'), { bbox, limit })).candidates;
  }

  /** Attributes; undefined when the user's role may not see them (Geometry viewer). */
  async getMetadata(id: string): Promise<Readonly<Record<string, unknown>> | undefined> {
    try {
      const r = await this.#api.get<{ metadata: Record<string, unknown> | null }>(this.#path(`elements/${id}/metadata`));
      return r.metadata ?? undefined;
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) return undefined;
      throw err;
    }
  }

  async commit(_projectId: string, changes: readonly Change[]): Promise<CommitResult> {
    return this.#api.post<CommitResult>(this.#path('commit'), { changes });
  }

  async count(): Promise<number> {
    return (await this.#api.get<{ count: number }>(this.#path('count'))).count;
  }

  async close(): Promise<void> {}

  #path(rest: string): string {
    return `/projects/${this.#projectId}/${rest}`;
  }
}

function touches(a: BBox, b: BBox): boolean {
  return a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
}
