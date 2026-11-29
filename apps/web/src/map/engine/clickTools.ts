// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { Feature } from 'ol';
import { LineString, Point } from 'ol/geom';
import type { Vector as VectorSource } from 'ol/source';
import { type Arc, type Coord3, arcFrom3Points, tessellate } from '@wcad/geo-core';
import { EMPTY_CHAIN, type LineChain, chainActive, lineClick, lineUndo, segmentRejected, segmentStored } from '../rules/lineChain.ts';
import { TOOL_GUIDE } from '../rules/toolRules.ts';
import { sketchFeature } from './styles.ts';

/**
 * The two tools that place their points from map clicks themselves instead of OpenLayers' Draw:
 * Line (knowledge/line-tool-spec.md) and Arc (3 points). Both draw their preview on the engine's
 * sketch source and save through the engine.
 */

export interface LineToolDeps {
  readonly sketch: VectorSource<Feature>;
  /** Saves one two-point Line; resolves with its id, or null when the store refused it. */
  saveSegment(from: readonly [number, number], to: readonly [number, number]): Promise<string | null>;
  /** Deletes a segment this tool saved (Backspace). */
  deleteSegment(id: string): Promise<void>;
  /** Whether the Line tool is still the active tool. */
  active(): boolean;
  onStatus(message: string): void;
}

/** Line tool chain (line spec §2–§4): each segment is its own two-point Line, chained end to start. */
export class LineTool {
  #chain: LineChain = EMPTY_CHAIN;
  readonly #deps: LineToolDeps;

  constructor(deps: LineToolDeps) {
    this.#deps = deps;
  }

  /** The chain's current start point (the last placed point), for Perpendicular. */
  get start(): readonly [number, number] | null {
    return this.#chain.start ?? null;
  }

  get active(): boolean {
    return chainActive(this.#chain);
  }

  /** Forgets the chain without a message (tool switch). */
  reset(): void {
    this.#chain = EMPTY_CHAIN;
  }

  /**
   * A click or typed point (line spec §2, §4). The first point starts the chain; every next point
   * stores one independent two-point Line and the chain continues from it.
   */
  point(p: readonly [number, number]): void {
    const r = lineClick(this.#chain, p);
    this.#chain = r.chain;
    this.render();
    if (r.kind === 'start') {
      this.#deps.onStatus('Line: start point placed. Click the next point.');
      return;
    }
    if (r.kind === 'ignored') return;
    void this.#persist(r.from, r.to);
  }

  async #persist(from: readonly [number, number], to: readonly [number, number]): Promise<void> {
    const id = await this.#deps.saveSegment(from, to);
    if (!id) {
      this.#chain = segmentRejected(this.#chain, from, to);
      this.#deps.onStatus('Line segment rejected by the store.');
      return;
    }
    this.#chain = segmentStored(this.#chain, from, to, id);
    // Only while the chain is still going: a save finishing after Enter must not overwrite the
    // "Line ended" message.
    if (this.#deps.active() && chainActive(this.#chain)) {
      this.#deps.onStatus('Line created. Click the next point; Enter, right-click or Esc ends; Backspace undoes the last segment.');
    }
  }

  /** Backspace (line spec §3): delete the last segment and step back. */
  async undo(): Promise<void> {
    const u = lineUndo(this.#chain);
    if (u.kind === 'pending') {
      this.#deps.onStatus('Still saving the last segment — try again.');
      return;
    }
    this.#chain = u.chain;
    this.render();
    if (u.kind === 'drop-start') {
      this.#deps.onStatus(TOOL_GUIDE.line);
      return;
    }
    if (u.kind !== 'delete-segment') return;
    await this.#deps.deleteSegment(u.id);
    this.#deps.onStatus('Last segment removed. Click the next point, or Backspace again.');
  }

  /** Enter, right-click or Esc: ends the chain and keeps the segments (line spec §2). */
  end(): void {
    const had = chainActive(this.#chain);
    const n = this.#chain.segments.length;
    this.#chain = EMPTY_CHAIN;
    this.#deps.sketch.clear();
    if (had) this.#deps.onStatus(`Line ended (${n} segment${n === 1 ? '' : 's'}). ${TOOL_GUIDE.line}`);
  }

  /** Start point and a dashed preview from it to the cursor (line spec §2). */
  render(cursor?: readonly [number, number]): void {
    const sketch = this.#deps.sketch;
    sketch.clear();
    const s = this.#chain.start;
    if (!s) return;
    sketch.addFeature(sketchFeature(new Point([s[0], s[1]]), 'vertex'));
    if (cursor) {
      sketch.addFeature(sketchFeature(new LineString([[s[0], s[1]], [cursor[0], cursor[1]]]), 'rubber'));
      sketch.addFeature(sketchFeature(new Point([cursor[0], cursor[1]]), 'cursor'));
    }
  }
}

export interface ArcToolDeps {
  readonly sketch: VectorSource<Feature>;
  /** Tessellation tolerance for the preview. */
  tolerance(): number;
  /** Saves the finished arc. */
  save(arc: Arc): void;
  onStatus(message: string): void;
}

/** Arc through 3 clicked points, with a rubber-band preview. */
export class ArcTool {
  #clicks: Coord3[] = [];
  readonly #deps: ArcToolDeps;

  constructor(deps: ArcToolDeps) {
    this.#deps = deps;
  }

  get clicks(): number {
    return this.#clicks.length;
  }

  reset(): void {
    this.#clicks = [];
    this.#deps.sketch.clear();
  }

  /** Backspace: removes the last captured point. False when there was none. */
  removeLast(): boolean {
    if (this.#clicks.length === 0) return false;
    this.#clicks.pop();
    this.render();
    this.#deps.onStatus(`Arc point removed; ${this.#clicks.length} of 3 captured.`);
    return true;
  }

  point(p: Coord3): void {
    this.#clicks.push(p);
    this.render();
    const next = ['', 'Now click a point on the arc.', 'Now click the end point.'][this.#clicks.length] ?? '';
    this.#deps.onStatus(`Arc point ${this.#clicks.length} of 3 captured. ${next}`);
    if (this.#clicks.length < 3) return;

    const [a, b, c] = this.#clicks as [Coord3, Coord3, Coord3];
    this.reset();
    let arc: Arc;
    try {
      arc = arcFrom3Points([a[0], a[1]], [b[0], b[1]], [c[0], c[1]]);
    } catch (err) {
      this.#deps.onStatus(`Arc rejected: ${(err as Error).message}`);
      return;
    }
    this.#deps.save(arc);
  }

  /**
   * Rubber-band preview while placing an arc: the clicked points, then a line to the cursor, then
   * the arc itself once two points are known. Without it the arc tool gives no feedback at all
   * until the third click.
   */
  render(cursor?: Coord3): void {
    const sketch = this.#deps.sketch;
    const clicks = this.#clicks;
    sketch.clear();
    for (const p of clicks) sketch.addFeature(sketchFeature(new Point([p[0], p[1]]), 'vertex'));
    if (!cursor) return;
    sketch.addFeature(sketchFeature(new Point([cursor[0], cursor[1]]), 'cursor'));
    if (clicks.length === 0) return;

    const [a, b] = clicks;
    if (clicks.length === 1) {
      sketch.addFeature(sketchFeature(new LineString([[a![0], a![1]], [cursor[0], cursor[1]]]), 'rubber'));
      return;
    }
    try {
      const arc = arcFrom3Points([a![0], a![1]], [b![0], b![1]], [cursor[0], cursor[1]]);
      const pts = tessellate(arc, this.#deps.tolerance());
      sketch.addFeature(sketchFeature(new LineString(pts.map((p) => [p[0], p[1]])), 'rubber'));
    } catch {
      // Collinear or coincident so far: no arc exists yet, so show the straight path instead.
      sketch.addFeature(sketchFeature(new LineString([[a![0], a![1]], [b![0], b![1]], [cursor[0], cursor[1]]]), 'rubber'));
    }
  }
}
