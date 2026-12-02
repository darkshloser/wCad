// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import { type GeometryStore, WORKING_SET_LIMIT } from '@wcad/store-contract';
import { type TileCoord, type TileScheme, cellLod, cellZoomForResolution, tileBBox } from '@wcad/tiling';
import {
  type HeldCell,
  cellKeyOf,
  cellsToDrop,
  coveringCell,
  heldArea,
  missing,
  planCells,
  tileDrawnByCells,
  tileMaskKey,
} from '../rules/cellPlan.ts';
import { SettledLoader } from '../rules/loadRules.ts';
import type { PerfMonitor } from '../rules/instrumentation.ts';
import {
  type Coverage,
  type LoadStats,
  StaleProjectError,
  type WorkingSetResult,
  type WorkingSetSource,
  isWorkingSetSource,
  nextLoad,
} from '../rules/workingSetPlan.ts';
import type { WorkingCopy } from './workingCopy.ts';
import { EXPERIMENT_NO_TILES } from '../../experiment.ts';

// EXPERIMENT: no limit on the editable copy — every object at every zoom.
const LIMIT = EXPERIMENT_NO_TILES ? Number.POSITIVE_INFINITY : WORKING_SET_LIMIT;

/** EXPERIMENT: the page's JavaScript memory (Chrome only), for the console. */
export function heapMB(): string {
  const m = (performance as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  return m ? `heap ${Math.round(m.usedJSHeapSize / 1048576)} of ${Math.round(m.jsHeapSizeLimit / 1048576)} MB` : 'heap n/a';
}

/**
 * Keeps the editable copy covering the view (knowledge/performance-and-sync-spec.md H, P, R, S–U):
 * nothing loads while the view moves; 0.5 s after it settles, the view's cells load (nearest the
 * centre first, then the ring); cells no longer needed are let go. Stores without cells fall back
 * to the bounded working-set request.
 */

export interface ViewLoaderDeps {
  readonly store: GeometryStore;
  readonly projectId: string;
  readonly working: WorkingCopy;
  readonly perf: PerfMonitor;
  /** The view's extent and resolution now. */
  viewExtent(): BBox;
  resolution(): number;
  scheme(): TileScheme | null;
  /** The project version the client has applied (spec O) and the tile epoch (migration 008). */
  editSeq(): string | null;
  tileEpoch(): string | null;
  /** The cells changed: tiles drawn by cells are hidden (spec T) — `''` shows every tile. */
  refreshTileMask(key: string): void;
  /** The editable copy changed (snap cache, highlights, counts). */
  afterWorkingChange(): void;
  onStatus(message: string): void;
  /** The guide of the current tool, shown again when "too many" clears. */
  toolGuide(): string;
  /** An import or undo changed the project: the shell re-reads it and rebuilds the map. */
  onRemoteReload(): void;
  /** EXPERIMENT (draw once): cells of the current load arrived so far, of how many. */
  onCellProgress?(done: number, total: number): void;
  /** EXPERIMENT (draw once): a load finished (loaded, too many, or failed) — not when cancelled. */
  onLoadEnd?(): void;
}

export class ViewLoader {
  /** What the working copy currently represents. */
  coverage: Coverage = { kind: 'none' };
  /** The last load, for the status bar (performance spec §1). */
  lastLoad: LoadStats | null = null;
  /** Cells of the editable copy (spec S), by "z/x/y". */
  readonly cells = new Map<string, HeldCell>();
  #loadSeq = 0;
  /** Loads after the view has been still for 0.5 s; cancels a load when it moves again (spec R). */
  readonly #loader = new SettledLoader((signal) =>
    this.#sync(signal).finally(() => {
      if (!signal.aborted) this.#deps.onLoadEnd?.();
    }),
  );
  readonly #deps: ViewLoaderDeps;

  constructor(deps: ViewLoaderDeps) {
    this.#deps = deps;
  }

  /** The view started moving: cancel what is loading. */
  moved(): void {
    this.#loader.moved();
  }

  /** The view stopped: load 0.5 s later unless it moves again. */
  settled(): void {
    this.#loader.settled();
  }

  /** Loads now. */
  now(): Promise<void> {
    return this.#loader.now();
  }

  /** Forgets what is loaded and loads the view again (after a conflict, or on request). */
  async reload(): Promise<void> {
    this.coverage = { kind: 'none' };
    this.cells.clear();
    await this.#loader.now();
  }

  dispose(): void {
    this.#loadSeq++;
    this.#loader.dispose();
  }

  /** Whether a backdrop tile is drawn completely by loaded cells (spec T). */
  tileDrawnByCells(tile: TileCoord): boolean {
    return this.coverage.kind === 'loaded' && tileDrawnByCells(this.cells, tile);
  }

  /**
   * Keeps the working copy covering the view (H and P). Inside the loaded area this costs
   * nothing; leaving it fetches only objects not yet held; an area with more than
   * WORKING_SET_LIMIT objects leaves the map on tiles only. It never touches the selection:
   * selection is held by id, so highlights survive pans and zooms (selection §6).
   */
  async #sync(signal?: AbortSignal): Promise<void> {
    const d = this.#deps;
    const view = d.viewExtent();
    const store = d.store;
    const scheme = d.scheme();
    if (isWorkingSetSource(store) && store.cell && scheme && d.editSeq() !== null && d.tileEpoch() !== null) {
      await this.#syncCells(store, scheme, signal);
      return;
    }
    if (!isWorkingSetSource(store)) {
      // Stores without a working-set endpoint (the in-memory store): the whole view each time.
      const records = await store.queryBBox(d.projectId, view);
      d.working.replace(records);
      this.coverage = { kind: 'loaded', area: view };
      d.afterWorkingChange();
      return;
    }

    const step = nextLoad(this.coverage, view);
    if (step.kind === 'none') {
      d.working.retessellateIfZoomed();
      return;
    }
    const seq = ++this.#loadSeq;
    try {
      let area = step.area;
      let exclude = step.exclude;
      const held = exclude ? d.working.countTouching(area) : 0;
      let r = await store.workingSet(area, { exclude, limit: Math.max(0, WORKING_SET_LIMIT - held) });
      if (seq !== this.#loadSeq) return;
      if (r.truncated && step.fallback) {
        area = step.fallback;
        exclude = null;
        r = await store.workingSet(area, { limit: WORKING_SET_LIMIT });
        if (seq !== this.#loadSeq) return;
      }
      if (r.stats) this.lastLoad = r.stats;
      if (r.truncated) {
        d.working.replace([]);
        this.coverage = { kind: 'too-many', area: view };
        d.afterWorkingChange();
        d.onStatus(`Zoom in to select, snap or edit (more than ${WORKING_SET_LIMIT.toLocaleString('en')} objects in view).`);
        return;
      }
      if (exclude) {
        d.working.pruneOutside(area);
        d.working.add(r.elements);
      } else {
        d.working.replace(r.elements);
      }
      const wasTooMany = this.coverage.kind === 'too-many';
      this.coverage = { kind: 'loaded', area };
      d.afterWorkingChange();
      if (wasTooMany) d.onStatus(d.toolGuide());
    } catch (err) {
      if (seq === this.#loadSeq) d.onStatus(`Could not load objects: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------- cells (spec S–U)

  /**
   * Keeps the editable copy covering the view with cells: the view's cells first (nearest the
   * centre), then the ring while the budget allows. Cells already held — or answered by a coarser
   * held cell — cost nothing; cells no longer needed are let go.
   */
  async #syncCells(store: WorkingSetSource, scheme: TileScheme, signal?: AbortSignal): Promise<void> {
    const d = this.#deps;
    const t0 = performance.now();
    const view = d.viewExtent();
    const z = cellZoomForResolution(scheme, d.resolution());
    const plan = planCells(scheme, z, view);
    const lod = cellLod(scheme, z);
    const stats = { bytes: 0, objects: 0, serverMs: 0, dbMs: 0, decodeMs: 0, fetched: 0, planned: 0 };
    stats.planned = missing(this.cells, plan.view).length + missing(this.cells, plan.ring).length;
    try {
      this.#dropCells(scheme, cellsToDrop(scheme, this.cells, plan.keep));
      if (!(await this.#fetchCells(store, scheme, missing(this.cells, plan.view), lod, stats, signal))) return;

      // The view's own cells hold too many objects: tiles only, as before cells (spec S).
      const viewCells = plan.view.map((c) => coveringCell(this.cells, c));
      if (viewCells.some((h) => h === null || h.tooMany) || d.working.countTouching(view) > LIMIT) {
        for (const [key, h] of this.cells) if (!h.tooMany) this.cells.delete(key);
        d.working.replace([]);
        this.coverage = { kind: 'too-many', area: view };
        this.#afterCells();
        d.onStatus(`Zoom in to select, snap or edit (more than ${WORKING_SET_LIMIT.toLocaleString('en')} objects in view).`);
        return;
      }

      // The ring, nearest first, while the editable copy stays within its budget.
      for (const c of missing(this.cells, plan.ring)) {
        if (d.working.size >= LIMIT) break;
        if (!(await this.#fetchCells(store, scheme, [c], lod, stats, signal))) return;
        if (d.working.size > LIMIT) {
          this.#dropCells(scheme, [cellKeyOf(c)]);
          break;
        }
      }

      const wasTooMany = this.coverage.kind === 'too-many';
      const area = heldArea(scheme, this.cells);
      this.coverage = area ? { kind: 'loaded', area } : { kind: 'none' };
      this.#afterCells();
      if (wasTooMany) d.onStatus(d.toolGuide());
      if (stats.fetched === 0) d.working.retessellateIfZoomed();
      else {
        this.lastLoad = {
          totalMs: performance.now() - t0,
          serverMs: stats.serverMs,
          dbMs: stats.dbMs,
          decodeMs: stats.decodeMs,
          bytes: stats.bytes,
          objects: stats.objects,
        };
      }
    } catch (err) {
      if (err instanceof StaleProjectError) {
        // An import or undo changed the project: the shell re-reads it and rebuilds the map.
        d.onRemoteReload();
        return;
      }
      if (!signal?.aborted) d.onStatus(`Could not load objects: ${(err as Error).message}`);
    }
  }

  /**
   * Fetches cells, four at a time, and adds them. False when the view moved on (aborted): what
   * arrived before that is kept.
   */
  async #fetchCells(
    store: WorkingSetSource,
    scheme: TileScheme,
    cells: readonly TileCoord[],
    lod: number,
    stats: { bytes: number; objects: number; serverMs: number; dbMs: number; decodeMs: number; fetched: number; planned: number },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const d = this.#deps;
    const v = d.editSeq()!;
    const e = d.tileEpoch()!;
    for (let i = 0; i < cells.length; i += 4) {
      const batch = cells.slice(i, i + 4);
      for (const _ of batch) d.perf.countRequest('cell', 'started');
      const results = await Promise.all(
        batch.map((c) =>
          store.cell!(c.z, c.x, c.y, { v, e, lod, bbox: tileBBox(scheme, c), prepare: d.working.prepareOptions(), ...(signal ? { signal } : {}) }),
        ),
      );
      let aborted = false;
      results.forEach((r, k) => {
        if (r === null) {
          aborted = true;
          d.perf.countRequest('cell', 'cancelled');
          return;
        }
        this.#addCell(batch[k]!, r, lod);
        stats.fetched++;
        d.onCellProgress?.(stats.fetched, Math.max(stats.planned, stats.fetched));
        if (r.stats) {
          if (r.stats.browserCache) d.perf.countRequest('cell', 'cached');
          stats.bytes += r.stats.bytes;
          stats.objects += r.stats.objects;
          stats.serverMs = Math.max(stats.serverMs, r.stats.serverMs ?? 0);
          stats.dbMs += r.stats.dbMs ?? 0;
          stats.decodeMs += r.stats.decodeMs;
        }
      });
      if (aborted || signal?.aborted) return false;
    }
    return true;
  }

  #addCell(c: TileCoord, r: WorkingSetResult, lod: number): void {
    this.cells.set(cellKeyOf(c), {
      z: c.z,
      x: c.x,
      y: c.y,
      tooMany: r.truncated,
      ids: r.elements.map((e) => e.id),
    });
    if (r.truncated || r.elements.length === 0) return;
    const t0 = performance.now();
    if (r.prepared) this.#deps.working.addPrepared(r.prepared, r.elements, lod > 0);
    else this.#deps.working.add(r.elements, lod > 0);
    // EXPERIMENT (data/cellPrep): where a cell's time goes, to compare ?prep=off|js|wasm.
    const s = r.stats;
    const how = r.prepared ? `prepare ${r.prepared.prepareMs.toFixed(1)} ms (${r.prepared.engine}), records ${(r.recordsMs ?? 0).toFixed(1)} ms` : `decode ${(s?.decodeMs ?? 0).toFixed(1)} ms (off)`;
    const moved = s?.transferMs !== undefined ? `, to page ${s.transferMs.toFixed(1)} ms` : '';
    console.info(`[wcad] cell ${c.z}/${c.x}/${c.y}: ${r.elements.length} objects, ${how}${moved}, add ${(performance.now() - t0).toFixed(1)} ms, ${heapMB()}`);
  }

  /**
   * Lets cells go, and with them every object no remaining cell touches. Membership is by
   * footprint rather than by the ids a cell arrived with, so objects added since (own drawings,
   * colleagues' changes) are kept or let go by the same rule.
   */
  #dropCells(scheme: TileScheme, keys: readonly string[]): void {
    if (keys.length === 0) return;
    for (const k of keys) this.cells.delete(k);
    const boxes = [...this.cells.values()].filter((h) => !h.tooMany).map((h) => tileBBox(scheme, h));
    this.#deps.working.keepTouching(boxes);
  }

  /** After the cells changed: the change check's area, the tile mask, snapping. */
  #afterCells(): void {
    this.#deps.refreshTileMask(this.coverage.kind === 'loaded' ? tileMaskKey(this.cells) : '');
    this.#deps.afterWorkingChange();
  }
}
