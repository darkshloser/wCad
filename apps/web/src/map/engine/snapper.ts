// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { Feature } from 'ol';
import type OlMap from 'ol/Map';
import type MapBrowserEvent from 'ol/MapBrowserEvent';
import { Point } from 'ol/geom';
import { Vector as VectorSource } from 'ol/source';
import type { GeometryStore } from '@wcad/store-contract';
import {
  CACHE_RADIUS_PX,
  CACHE_REFRESH_MARGIN_PX,
  DEFAULT_SNAP_MODES,
  SNAP_DISTANCE_PX,
  type SnapGeom,
  type SnapMode,
  type SnapTarget,
  cacheCovers,
  findSnap,
  perpendicularAvailable,
  snapActive,
  snapGeomFrom,
  snapStatusLabel,
} from '../rules/snapping.ts';
import { type ToolName, isDrawingTool } from '../rules/toolRules.ts';
import { isWorkingSetSource } from '../rules/workingSetPlan.ts';
import type { WorkingCopy } from './workingCopy.ts';

/**
 * Snapping while drawing (knowledge/snapping-spec.md): our own instead of OpenLayers' Snap — the
 * spec needs a screen-pixel distance with a tie rule, exact stored coordinates, one visible
 * target, F3/Alt, and the Arc and Line tools (which listen to map clicks) snapping the same way.
 * Candidates come from the editable copy's own spatial index (performance spec J).
 */

export interface SnapState {
  readonly enabled: boolean;
  /** `SNAP`, `SNAP OFF` or `SNAP · <mode>`. */
  readonly label: string;
}

export interface SnapperDeps {
  /** The map (created after the Snapper). */
  map(): OlMap;
  readonly store: GeometryStore;
  readonly projectId: string;
  readonly working: WorkingCopy;
  tool(): ToolName;
  /** Whether the editable copy covers the view (not "too many"). */
  loaded(): boolean;
  /** The last placed vertex of the shape being drawn, for Perpendicular (spec §2). */
  reference(): [number, number] | null;
  /** Replaces simplified geometry by exact geometry (spec U); see WorkingCopy.ensureExact. */
  ensureExact(ids: readonly string[]): Promise<number>;
  /** The target changed: redraw what depends on it (sketch styles hide the crosshair). */
  onTargetChanged(): void;
  onSnapState(state: SnapState): void;
  onStatus(message: string): void;
}

export class Snapper {
  /** The single marker of the active target (spec §5). */
  readonly indicatorSource = new VectorSource<Feature>();
  #enabled = true;
  #altHeld = false;
  #target: SnapTarget | null = null;
  #cache: { window: [number, number, number, number]; geoms: SnapGeom[] } | null = null;
  #modes: Set<SnapMode> = new Set(DEFAULT_SNAP_MODES);
  #fetchSeq = 0;
  #fetching = false;
  /** Last cursor pixel, to re-evaluate the target after F3, Alt or new candidates. */
  #lastPixel: [number, number] | null = null;
  readonly #deps: SnapperDeps;

  constructor(deps: SnapperDeps) {
    this.#deps = deps;
  }

  get target(): SnapTarget | null {
    return this.#target;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  /** Remembers where the cursor is (every pointer move). */
  setCursorPixel(pixel: [number, number]): void {
    this.#lastPixel = pixel;
  }

  /**
   * The snapping interaction's handler: rewrites each event's coordinate to the active target's
   * exact stored coordinate before Draw handles it (spec §4). Always lets the event continue.
   */
  apply = (evt: MapBrowserEvent): boolean => {
    if (!evt.pixel || !evt.coordinate) return true;
    const target = this.resolve(evt.pixel, altKeyOf(evt));
    if (target) {
      evt.coordinate = [target.x, target.y];
      evt.pixel = this.#deps.map().getPixelFromCoordinate(evt.coordinate);
    }
    return true;
  };

  /** The active target at a pixel, or null (spec §3, §8). Synchronous: reads the geometry cache. */
  resolve(pixel: number[], altKey: boolean): SnapTarget | null {
    const d = this.#deps;
    const tool = d.tool();
    if (!isDrawingTool(tool)) return null;
    if (!snapActive({ enabled: this.#enabled, altHeld: altKey || this.#altHeld })) return null;
    const cache = this.#cache;
    if (!cache || cache.geoms.length === 0) return null;
    const cursor = d.map().getCoordinateFromPixel(pixel);
    if (!cursor) return null;
    const res = d.map().getView().getResolution() ?? 1;
    return findSnap(cache.geoms, {
      cursor: [cursor[0]!, cursor[1]!],
      // Screen pixels → CRS units at this zoom: the same 10 px at every zoom level.
      tolerance: SNAP_DISTANCE_PX * res,
      modes: this.#modes,
      reference: perpendicularAvailable(tool) ? d.reference() : null,
    });
  }

  /** Sets the ticked snap modes (spec §7). */
  setModes(modes: ReadonlySet<SnapMode>): void {
    this.#modes = new Set(modes);
    this.refreshAtCursor();
  }

  /** Snapping master switch, from the Snap menu (spec §7, §8). */
  setEnabled(enabled: boolean): void {
    if (enabled !== this.#enabled) this.toggle();
  }

  /** Toggles snapping (F3, spec §5). */
  toggle(): void {
    this.#enabled = !this.#enabled;
    this.refreshAtCursor();
    this.emitState();
    this.#deps.onStatus(this.#enabled ? 'Snapping on (F3).' : 'Snapping off (F3).');
  }

  /** Alt pressed while drawing: snapping suspended until it is released (spec §5). */
  holdAlt(): void {
    if (this.#altHeld) return;
    this.#altHeld = true;
    this.setTarget(null);
  }

  /** Alt released, or the window lost focus (a key released elsewhere never sends keyup). */
  releaseAlt(): void {
    if (!this.#altHeld) return;
    this.#altHeld = false;
    this.refreshAtCursor();
  }

  /** Shows exactly one target, or none (spec §3), and reports it to the status bar. */
  setTarget(target: SnapTarget | null): void {
    const prev = this.#target;
    const same =
      prev === target ||
      (prev && target && prev.elementId === target.elementId && prev.x === target.x && prev.y === target.y);
    if (same) return;
    this.#target = target;
    this.#deps.onTargetChanged();
    this.indicatorSource.clear();
    if (target) {
      const f = new Feature(new Point([target.x, target.y]));
      f.set('snapStyle', target.elementKind === 'point' && target.mode === 'endpoint' ? 'point' : target.mode);
      this.indicatorSource.addFeature(f);
    }
    this.emitState();
  }

  emitState(): void {
    this.#deps.onSnapState({ enabled: this.#enabled, label: snapStatusLabel(this.#enabled, this.#target) });
  }

  /** Re-evaluates the target at the last cursor position, e.g. after F3, Alt or new candidates. */
  refreshAtCursor(): void {
    this.setTarget(this.#lastPixel ? this.resolve(this.#lastPixel, false) : null);
  }

  /**
   * Keeps the candidate cache covering the cursor. Candidates are fetched around the CURSOR —
   * an earlier implementation looked around the screen centre, so snapping silently failed
   * anywhere near the edges of the view.
   */
  ensureCandidates(cursor: number[]): void {
    const res = this.#deps.map().getView().getResolution() ?? 1;
    const at: [number, number] = [cursor[0]!, cursor[1]!];
    if (cacheCovers(this.#cache?.window ?? null, at, CACHE_REFRESH_MARGIN_PX * res)) return;
    if (this.#fetching) return;
    void this.#fetchCandidates(at, res);
  }

  /** Data or view changed: drop the cache and refetch at the cursor. */
  invalidate(): void {
    this.#cache = null;
    this.#fetchSeq++;
    this.#fetching = false;
    if (isDrawingTool(this.#deps.tool()) && this.#lastPixel) {
      const at = this.#deps.map().getCoordinateFromPixel(this.#lastPixel);
      if (at) this.ensureCandidates(at);
    }
  }

  async #fetchCandidates(at: [number, number], res: number): Promise<void> {
    const d = this.#deps;
    const r = CACHE_RADIUS_PX * res;
    const window: [number, number, number, number] = [at[0] - r, at[1] - r, at[0] + r, at[1] + r];
    // Performance spec J: from the working copy's own spatial index, synchronously, no request.
    // Too many objects in view (H): no working copy, so nothing to snap to.
    if (isWorkingSetSource(d.store)) {
      ++this.#fetchSeq;
      this.#fetching = false;
      const geoms: SnapGeom[] = [];
      const approx: string[] = [];
      if (d.loaded()) {
        for (const f of d.working.source.getFeaturesInExtent(window)) {
          const id = f.get('elementId') as string;
          // Never snap to simplified geometry (spec U): fetch the exact one, then snap.
          if (d.working.approx.has(id)) {
            approx.push(id);
            continue;
          }
          const rec = d.working.records.get(id);
          const g = rec ? snapGeomFrom(rec) : null;
          if (g) geoms.push(g);
        }
      }
      if (approx.length > 0) void d.ensureExact(approx).then((n) => n > 0 && this.invalidate());
      this.#cache = { window, geoms };
      this.refreshAtCursor();
      return;
    }
    const seq = ++this.#fetchSeq;
    this.#fetching = true;
    try {
      // Whole exact geometry, not just vertices: Midpoint, Intersection, Perpendicular and Nearest
      // all need segments and true curves.
      const records = await d.store.queryBBox(d.projectId, window);
      if (seq !== this.#fetchSeq) return; // superseded by a newer fetch or an invalidation
      const geoms: SnapGeom[] = [];
      for (const rec of records) {
        const g = snapGeomFrom(rec);
        if (g) geoms.push(g);
      }
      this.#cache = { window, geoms };
      this.refreshAtCursor();
    } finally {
      if (seq === this.#fetchSeq) this.#fetching = false;
    }
  }
}

export function altKeyOf(evt: MapBrowserEvent): boolean {
  return Boolean((evt.originalEvent as { altKey?: boolean } | undefined)?.altKey);
}
