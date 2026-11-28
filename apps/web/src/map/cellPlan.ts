// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import { type TileCoord, type TileScheme, isInPyramid, parentTile, pyramidExtent, tileBBox, tilesForBBox } from '@wcad/tiling';
import { intersects, ringAround } from './workingSetPlan.ts';

/**
 * Which cells the editable copy needs (knowledge/performance-and-sync-spec.md S, T). DOM-free and
 * unit-tested; the engine keeps the cells and feeds these rules views.
 */

export interface HeldCell {
  readonly z: number;
  readonly x: number;
  readonly y: number;
  /** Too many objects to edit here: the cell holds nothing and its area stays on tiles. */
  readonly tooMany: boolean;
  readonly ids: readonly string[];
  /** Holds block references, which the editable copy draws only as a point (spec T). */
  readonly hasInstances: boolean;
}

export const cellKeyOf = (c: TileCoord): string => `${c.z}/${c.x}/${c.y}`;

/** Cells at zoom `z` touching `area`, inside the pyramid. */
export function cellsIn(scheme: TileScheme, z: number, area: BBox): TileCoord[] {
  const p = pyramidExtent(scheme);
  const clipped: BBox = [Math.max(area[0], p[0]), Math.max(area[1], p[1]), Math.min(area[2], p[2]), Math.min(area[3], p[3])];
  if (clipped[0] > clipped[2] || clipped[1] > clipped[3]) return [];
  return tilesForBBox(scheme, z, clipped).filter((t) => isInPyramid(scheme, t));
}

/**
 * The held cell that answers for `c`: itself, or the nearest coarser cell that has its objects. A
 * coarser cell with "too many" does not answer for its finer cells — zoomed in, they may fit.
 */
export function coveringCell(held: ReadonlyMap<string, HeldCell>, c: TileCoord): HeldCell | null {
  for (let t: TileCoord | null = c; t; t = parentTile(t)) {
    const h = held.get(cellKeyOf(t));
    if (h && (!h.tooMany || h.z === c.z)) return h;
  }
  return null;
}

export interface CellPlan {
  /** Cells under the view, nearest the centre first. */
  readonly view: TileCoord[];
  /** The ring of half a view around it, nearest first. */
  readonly ring: TileCoord[];
  /** The area the plan keeps (view + ring); cells outside it are let go. */
  readonly keep: BBox;
}

export function planCells(scheme: TileScheme, z: number, view: BBox): CellPlan {
  const keep = ringAround(view);
  const cx = (view[0] + view[2]) / 2;
  const cy = (view[1] + view[3]) / 2;
  const dist = (t: TileCoord) => {
    const b = tileBBox(scheme, t);
    return Math.hypot((b[0] + b[2]) / 2 - cx, (b[1] + b[3]) / 2 - cy);
  };
  const viewCells = cellsIn(scheme, z, view).sort((a, b) => dist(a) - dist(b));
  const inView = new Set(viewCells.map(cellKeyOf));
  const ring = cellsIn(scheme, z, keep)
    .filter((t) => !inView.has(cellKeyOf(t)))
    .sort((a, b) => dist(a) - dist(b));
  return { view: viewCells, ring, keep };
}

/** Cells of `wanted` not answered yet by a held cell (own or coarser). */
export function missing(held: ReadonlyMap<string, HeldCell>, wanted: readonly TileCoord[]): TileCoord[] {
  return wanted.filter((c) => coveringCell(held, c) === null);
}

/**
 * Cells to let go: outside the area kept, or already answered by a coarser held cell (a
 * finer cell's objects are a subset of its parent's).
 */
export function cellsToDrop(scheme: TileScheme, held: ReadonlyMap<string, HeldCell>, keep: BBox): string[] {
  const out: string[] = [];
  for (const [key, h] of held) {
    const parent = parentTile(h);
    const coarser = parent ? coveringCell(held, parent) : null;
    if (!intersects(tileBBox(scheme, h), keep) || (coarser !== null && !coarser.tooMany)) out.push(key);
  }
  return out;
}

/**
 * Whether a backdrop tile is drawn completely by the editable copy (spec T): it lies inside a held
 * cell that has its objects (not "too many") and no block references. Cells are tiles of the same
 * pyramid, so a tile at or below a cell's zoom lies inside exactly one cell at that zoom.
 */
export function tileDrawnByCells(held: ReadonlyMap<string, HeldCell>, tile: TileCoord): boolean {
  const c = coveringCell(held, tile);
  return c !== null && !c.tooMany && !c.hasInstances;
}

/** A fingerprint of the cells that hide tiles, so the tile layer refreshes only when it changes. */
export function tileMaskKey(held: ReadonlyMap<string, HeldCell>): string {
  return [...held.values()]
    .filter((h) => !h.tooMany && !h.hasInstances)
    .map(cellKeyOf)
    .sort()
    .join(',');
}

/** The bounding box of the held cells (the area the change check watches). */
export function heldArea(scheme: TileScheme, held: ReadonlyMap<string, HeldCell>): BBox | null {
  let out: BBox | null = null;
  for (const h of held.values()) {
    if (h.tooMany) continue;
    const b = tileBBox(scheme, h);
    out = out ? [Math.min(out[0], b[0]), Math.min(out[1], b[1]), Math.max(out[2], b[2]), Math.max(out[3], b[3])] : b;
  }
  return out;
}
