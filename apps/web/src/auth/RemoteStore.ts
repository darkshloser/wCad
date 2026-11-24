// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import type {
  Change,
  CommitResult,
  ElementRecord,
  GeometryStore,
  QueryOptions,
  SnapVertex,
} from '@wcad/store-contract';
import type { ChangesResult, WorkingSetResult, WorkingSetSource } from '../map/workingSetPlan.ts';
import { type Api, ApiError, apiTimings } from './api.ts';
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

  constructor(api: Api, projectId: string) {
    this.#api = api;
    this.#projectId = projectId;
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
