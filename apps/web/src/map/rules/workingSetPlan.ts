// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type BBox, bboxesIntersect } from '@wcad/geo-core';
import type { ElementRecord } from '@wcad/store-contract';
import type { BlockDefinitionData } from './blockDraw.ts';

/** Load statistics shown in the status bar (performance spec §1). */
export interface LoadStats {
  readonly totalMs: number;
  readonly serverMs: number | null;
  readonly dbMs: number | null;
  readonly decodeMs: number;
  readonly bytes: number;
  readonly objects: number;
  /** From the browser's cache or local storage: no server work (spec Q). */
  readonly browserCache?: boolean;
  readonly serverCache?: 'hit' | 'miss' | null;
  readonly transferMs?: number;
}

export interface WorkingSetResult {
  readonly truncated: boolean;
  readonly elements: readonly ElementRecord[];
  readonly stats?: LoadStats;
  /** EXPERIMENT: the cell prepared for drawing in the worker (data/cellPrep), and the records' build time. */
  readonly prepared?: import('../../data/cellPrep/format.ts').PreparedCell;
  readonly recordsMs?: number;
}

export interface ChangesResult {
  readonly seq: string;
  readonly reload: boolean;
  readonly changes: ReadonlyArray<{ readonly id: string; readonly op: 'create' | 'update' | 'delete' }>;
}

/**
 * What the engine needs beyond the GeometryStore contract to keep a working copy cheaply. A store
 * without it (the in-memory store) is used through queryBBox instead.
 */
export interface WorkingSetSource {
  workingSet(bbox: BBox, opts?: { exclude?: BBox | null; limit?: number }): Promise<WorkingSetResult>;
  changesSince(since: string, bbox: BBox | null): Promise<ChangesResult>;
  /**
   * One cell of the editable copy (performance spec S): tile z/x/y of the project's pyramid, at
   * least as new as edit counter `v`, for tile epoch `e`. Resolves null when `signal` aborted it.
   */
  /** Exact block definitions by id, for drawing references (block-management spec §4). */
  blockDefinitions?(ids: readonly string[]): Promise<BlockDefinitionData[]>;
  cell?(
    z: number,
    x: number,
    y: number,
    opts: { v: string; e: string; lod: number; bbox: BBox; signal?: AbortSignal; prepare?: { tolerance: number; rings: boolean } },
  ): Promise<WorkingSetResult | null>;
}

/** The server answered that the project changed underneath (an import or undo): reload it. */
export class StaleProjectError extends Error {
  constructor() {
    super('The project changed (an import or undo).');
  }
}

export function isWorkingSetSource(store: unknown): store is WorkingSetSource {
  return typeof (store as WorkingSetSource).workingSet === 'function';
}

/**
 * Which area the working copy should hold (knowledge/performance-and-sync-spec.md, H and P).
 * DOM-free so the rules are unit-tested; the engine only feeds them view extents.
 */

/** Half a view on every side. */
export const PREFETCH_MARGIN = 0.5;

/** The view grown by `margin` × its width/height on every side. */
export function ringAround(view: BBox, margin = PREFETCH_MARGIN): BBox {
  const w = view[2] - view[0];
  const h = view[3] - view[1];
  return [view[0] - w * margin, view[1] - h * margin, view[2] + w * margin, view[3] + h * margin];
}

export function contains(outer: BBox, inner: BBox): boolean {
  return inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
}

/** What the working copy currently represents. */
export type Coverage =
  | { readonly kind: 'none' }
  /** Every object touching `area` is loaded. */
  | { readonly kind: 'loaded'; readonly area: BBox }
  /** `area` (at least the view at the time) held too many objects: tiles only. */
  | { readonly kind: 'too-many'; readonly area: BBox };

export type LoadStep =
  /** The working copy already covers the view: no request. */
  | { readonly kind: 'none' }
  /** Request `area`, skipping objects touching `exclude` (already held). */
  | { readonly kind: 'load'; readonly area: BBox; readonly exclude: BBox | null; readonly fallback: BBox | null };

/**
 * The next request for a view.
 *
 * - Inside what is loaded: nothing to do (pans and zoom-ins are free).
 * - Zoomed in inside an area known to hold too many objects: try again (it may fit now).
 * - Otherwise: the view plus the prefetch ring, excluding the loaded area when they overlap
 *   (only new objects travel). `fallback` is the bare view, tried if the ring holds too many.
 */
export function nextLoad(coverage: Coverage, view: BBox): LoadStep {
  if (coverage.kind === 'loaded' && contains(coverage.area, view)) return { kind: 'none' };
  if (coverage.kind === 'too-many' && sameBox(coverage.area, view)) return { kind: 'none' };
  const ring = ringAround(view);
  const exclude = coverage.kind === 'loaded' && bboxesIntersect(coverage.area, ring) ? coverage.area : null;
  return { kind: 'load', area: ring, exclude, fallback: view };
}

function sameBox(a: BBox, b: BBox): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}
