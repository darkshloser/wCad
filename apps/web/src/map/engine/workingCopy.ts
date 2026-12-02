// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { Feature } from 'ol';
import { MultiLineString, Point, Polygon } from 'ol/geom';
import { Vector as VectorSource } from 'ol/source';
import { type BBox, bboxesIntersect } from '@wcad/geo-core';
import { type ElementRecord, type GeometryStore, textCorners, textParams } from '@wcad/store-contract';
import { type BlockDefinitionData, placeBlock } from '../rules/blockDraw.ts';
import { isWorkingSetSource } from '../rules/workingSetPlan.ts';
import type { PreparedCell } from '../../data/cellPrep/format.ts';
import { preparedFeature, toFeature } from './features.ts';

/**
 * The editable copy in the browser (performance spec H, P, U): the records behind it, the
 * features drawn for them (texts on their own source), which ones are simplified, and the block
 * definitions block references are drawn from (block-management spec §4).
 */

export interface WorkingCopyDeps {
  readonly store: GeometryStore;
  /** Tessellation tolerance for the current zoom. */
  tolerance(): number;
  /** Whether WebGL draws the editable copy (circles are then rings). */
  webgl(): boolean;
  /** Block definitions arrived and the references waiting for them were redrawn. */
  onBlocksDrawn(): void;
}

export class WorkingCopy {
  /** Features of everything but texts. */
  readonly source = new VectorSource<Feature>();
  /** Texts (text spec §4): their own canvas layer, above the rest, also when WebGL draws the rest. */
  readonly textSource = new VectorSource<Feature>();
  readonly records = new Map<string, ElementRecord>();
  /** Objects held in simplified geometry (spec U): exact geometry is fetched before use. */
  readonly approx = new Set<string>();
  /** The tolerance the features were last built for (see retessellateIfZoomed). */
  toleranceAtLoad = 0;

  /** Block definitions by id, loaded once (block-management spec §4), and those being loaded. */
  readonly #blockDefs = new Map<string, BlockDefinitionData>();
  readonly #blockDefsWanted = new Set<string>();
  /** Definitions the server did not return (deleted, or not visible): asked for once only. */
  readonly #blockDefsMissing = new Set<string>();
  #blockDefsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Extra features of a block reference: the texts inside its block. */
  readonly #blockExtras = new Map<string, Feature[]>();
  readonly #deps: WorkingCopyDeps;

  constructor(deps: WorkingCopyDeps) {
    this.#deps = deps;
  }

  get size(): number {
    return this.records.size;
  }

  replace(records: readonly ElementRecord[]): void {
    this.source.clear();
    this.textSource.clear();
    this.#blockExtras.clear();
    this.records.clear();
    this.approx.clear();
    this.add(records);
  }

  /**
   * Adds or replaces records (by id). `approx`: simplified geometry from a zoomed-out cell
   * (spec U) — it never replaces an exact copy of the same version.
   */
  add(records: readonly ElementRecord[], approx = false): void {
    const tolerance = this.#deps.tolerance();
    const webgl = this.#deps.webgl();
    this.#addWith(records, approx, tolerance, (rec) => toFeature(rec, tolerance, webgl));
  }

  /**
   * EXPERIMENT (data/cellPrep): like add(), with the features built from the cell's prepared
   * display coordinates instead of from the records. Texts and block references as in add().
   */
  addPrepared(p: PreparedCell, records: readonly ElementRecord[], approx = false): void {
    const tolerance = this.#deps.tolerance();
    const webgl = this.#deps.webgl();
    const dim = (i: number) => (p.flags[i]! & 1 ? 3 : 2);
    this.#addWith(
      records,
      approx,
      tolerance,
      (rec, i) => preparedFeature(p, i, rec, webgl) ?? toFeature(rec, tolerance, webgl),
      (_rec, i) => (p.exactStart[i + 1]! - p.exactStart[i]!) / dim(i),
    );
  }

  /** What a cell is prepared for (data/cellPrep): the current tolerance, and circles as rings under WebGL. */
  prepareOptions(): { tolerance: number; rings: boolean } {
    return { tolerance: this.#deps.tolerance(), rings: this.#deps.webgl() };
  }

  #addWith(
    records: readonly ElementRecord[],
    approx: boolean,
    tolerance: number,
    build: (rec: ElementRecord, i: number) => Feature | null,
    vertices: (rec: ElementRecord, i: number) => number = (rec) => rec.coords.length,
  ): void {
    this.toleranceAtLoad = tolerance;
    const features: Feature[] = [];
    const texts: Feature[] = [];
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;
      const held = this.records.get(rec.id);
      // Kind first: reading `coords` of a prepared record builds them (data/cellPrep/records.ts).
      const simplified = approx && (rec.kind === 'polyline' || rec.kind === 'polygon') && vertices(rec, i) > 2;
      if (simplified && held && !this.approx.has(rec.id) && held.version >= rec.version) continue;
      if (simplified) this.approx.add(rec.id);
      else this.approx.delete(rec.id);
      const old = this.source.getFeatureById(rec.id) ?? this.textSource.getFeatureById(rec.id);
      if (old) (this.textSource.hasFeature(old as Feature) ? this.textSource : this.source).removeFeature(old as Feature);
      this.#removeBlockExtras(rec.id);
      const block = rec.kind === 'insert' ? this.#blockFeatures(rec, tolerance) : null;
      const feature = block ? block.main : build(rec, i);
      if (!feature) continue;
      feature.setId(rec.id);
      this.records.set(rec.id, rec);
      (rec.kind === 'text' ? texts : features).push(feature);
      if (block && block.texts.length > 0) {
        this.#blockExtras.set(rec.id, block.texts);
        texts.push(...block.texts);
      }
    }
    // One batched add: OpenLayers rebuilds its spatial index once instead of per feature.
    this.source.addFeatures(features);
    this.textSource.addFeatures(texts);
  }

  /** Lets go of everything (the map is going away). */
  clear(): void {
    this.source.clear(true);
    this.textSource.clear(true);
    this.#blockExtras.clear();
    this.records.clear();
    this.approx.clear();
  }

  remove(ids: Iterable<string>): void {
    for (const id of ids) {
      const f = this.source.getFeatureById(id);
      if (f) this.source.removeFeature(f as Feature);
      const t = this.textSource.getFeatureById(id);
      if (t) this.textSource.removeFeature(t as Feature);
      this.#removeBlockExtras(id);
      this.records.delete(id);
      this.approx.delete(id);
    }
  }

  /** Features again from the records, for the current renderer (circles are rings under WebGL). */
  rebuildFeatures(): void {
    const tolerance = this.#deps.tolerance();
    const webgl = this.#deps.webgl();
    const features: Feature[] = [];
    for (const rec of this.records.values()) {
      if (rec.kind === 'text') continue; // the text layer does not depend on the renderer
      const f = rec.kind === 'insert' && this.#blockDefs.has(rec.blockId ?? '') ? this.#blockFeatures(rec, tolerance)?.main : toFeature(rec, tolerance, webgl);
      if (f) {
        f.setId(rec.id);
        features.push(f);
      }
    }
    this.source.clear();
    this.source.addFeatures(features);
  }

  /**
   * Arcs are tessellated for the zoom they were loaded at; zooming in far without reloading would
   * show their chords. Rebuilt locally from the stored definitions, no request.
   */
  retessellateIfZoomed(): void {
    const tolerance = this.#deps.tolerance();
    if (this.toleranceAtLoad === 0 || tolerance >= this.toleranceAtLoad / 2) return;
    // Under WebGL circles are rings drawn for a zoom too.
    const webgl = this.#deps.webgl();
    const arcs = [...this.records.values()].filter((r) => r.kind === 'arc' || r.kind === 'insert' || (webgl && r.kind === 'circle'));
    if (arcs.length > 0) this.add(arcs);
    this.toleranceAtLoad = tolerance;
  }

  /**
   * Replaces simplified geometry by exact geometry for these objects (spec U). Resolves with the
   * number replaced, or null when none of them was simplified (nothing was asked for).
   */
  async ensureExact(ids: readonly string[]): Promise<number | null> {
    const todo = ids.filter((id) => this.approx.has(id));
    if (todo.length === 0) return null;
    let n = 0;
    for (let i = 0; i < todo.length; i += 2000) {
      const exact = await this.#deps.store.getExact(todo.slice(i, i + 2000));
      this.add(exact.filter((r) => this.records.has(r.id)));
      n += exact.length;
    }
    return n;
  }

  /** Drops objects that no longer touch `area`. */
  pruneOutside(area: BBox): void {
    const gone: string[] = [];
    for (const [id, rec] of this.records) if (!bboxesIntersect(rec.bbox, area)) gone.push(id);
    this.remove(gone);
  }

  /** Drops objects that touch none of `boxes`. */
  keepTouching(boxes: readonly BBox[]): void {
    const gone: string[] = [];
    for (const [id, rec] of this.records) if (!boxes.some((b) => bboxesIntersect(rec.bbox, b))) gone.push(id);
    this.remove(gone);
  }

  countTouching(area: BBox): number {
    let n = 0;
    for (const rec of this.records.values()) if (bboxesIntersect(rec.bbox, area)) n++;
    return n;
  }

  /** A loaded block definition's name, for Properties. */
  blockName(blockId: string | undefined): string | null {
    return blockId ? (this.#blockDefs.get(blockId)?.name ?? null) : null;
  }

  // ---------------------------------------------------------------------------- blocks (spec §4)

  /**
   * A block reference drawn as its block: the definition's lines, curves and points placed by the
   * reference's transform, and its texts on the text layer. Until the definition has arrived, a
   * small marker at the insertion point.
   */
  #blockFeatures(rec: ElementRecord, tolerance: number): { main: Feature; texts: Feature[] } | null {
    if (!rec.blockId || !rec.transform || rec.transform.length !== 6) return null;
    const def = this.#blockDefs.get(rec.blockId);
    if (!def) {
      this.#wantBlockDefinition(rec.blockId);
      return null;
    }
    const placed = placeBlock(def, rec.transform, tolerance);
    // Points inside a block: a short cross, so they stay visible and pickable as lines.
    const d = tolerance * 4;
    const paths = [...placed.paths, ...placed.points.flatMap(([x, y]) => [[[x - d, y], [x + d, y]], [[x, y - d], [x, y + d]]] as Array<Array<[number, number]>>)];
    const main = new Feature(paths.length > 0 ? new MultiLineString(paths) : new Point(rec.coords[0] ? [rec.coords[0][0]!, rec.coords[0][1]!] : [0, 0]));
    main.set('elementId', rec.id);
    main.set('version', rec.version);
    main.set('kind', rec.kind);
    const texts = placed.texts.map((t, i) => {
      const p = textParams(t.params);
      const box = textCorners(t.anchor, t.text, p);
      const f = new Feature(new Polygon([[...box, box[0]!]]));
      f.setId(`${rec.id}#t${i}`);
      f.set('elementId', rec.id);
      f.set('anchor', new Point(t.anchor));
      f.set('blockText', { text: t.text, params: t.params });
      return f;
    });
    return { main, texts };
  }

  #removeBlockExtras(id: string): void {
    const extras = this.#blockExtras.get(id);
    if (!extras) return;
    for (const f of extras) if (this.textSource.hasFeature(f)) this.textSource.removeFeature(f);
    this.#blockExtras.delete(id);
  }

  /** Definitions are fetched in one batch shortly after they are first needed. */
  #wantBlockDefinition(id: string): void {
    if (this.#blockDefs.has(id) || this.#blockDefsWanted.has(id) || this.#blockDefsMissing.has(id)) return;
    this.#blockDefsWanted.add(id);
    this.#blockDefsTimer ??= setTimeout(() => void this.#loadBlockDefinitions(), 30);
  }

  async #loadBlockDefinitions(): Promise<void> {
    this.#blockDefsTimer = null;
    const store = this.#deps.store;
    const ids = [...this.#blockDefsWanted].filter((id) => !this.#blockDefs.has(id));
    if (ids.length === 0 || !isWorkingSetSource(store) || !store.blockDefinitions) return;
    try {
      for (const def of await store.blockDefinitions(ids)) this.#blockDefs.set(def.id, def);
      for (const id of ids) if (!this.#blockDefs.has(id)) this.#blockDefsMissing.add(id);
    } catch (err) {
      console.warn('[wcad] block definitions could not be loaded:', err);
      return;
    } finally {
      for (const id of ids) this.#blockDefsWanted.delete(id);
    }
    // Redraw the references that waited for these definitions.
    const loaded = new Set(ids.filter((id) => this.#blockDefs.has(id)));
    const waiting = [...this.records.values()].filter((r) => r.kind === 'insert' && r.blockId && loaded.has(r.blockId));
    if (waiting.length > 0) {
      this.add(waiting);
      this.#deps.onBlocksDrawn();
    }
  }
}
