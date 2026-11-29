// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cellLod, cellZoomForResolution, createTileScheme, resolution, tileBBox } from '@wcad/tiling';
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
} from '../../../src/map/rules/cellPlan.ts';
import { SettledLoader, mayRequestTiles } from '../../../src/map/rules/loadRules.ts';

// 102.4 km square pyramid: z0 tile 102.4 km, 512 px → 200 m/px at z0.
const scheme = createTileScheme('EPSG:7801', [0, 0, 102_400, 102_400], { padding: 0 });
const held = (cells: Array<Partial<HeldCell> & { z: number; x: number; y: number }>) =>
  new Map(cells.map((c) => [cellKeyOf(c), { tooMany: false, ids: [], ...c } as HeldCell]));

describe('cell grid (performance spec S)', () => {
  it('cells are one zoom coarser than the view; LOD keeps the error under half a pixel', () => {
    const res = resolution(scheme, 6); // 3.125 m/px
    expect(cellZoomForResolution(scheme, res)).toBe(5);
    // Cells for a 3.125 m/px view: 1 m simplification (lod1) is under half a pixel; 10 m is not.
    expect(cellLod(scheme, 5)).toBe(1);
    expect(cellLod(scheme, 12)).toBe(0);
  });

  it('plans the view cells first, nearest the centre, then the ring', () => {
    const z = 8; // 400 m cells
    const view: [number, number, number, number] = [10_000, 10_000, 10_800, 10_400];
    const p = planCells(scheme, z, view);
    expect(p.view.length).toBeGreaterThan(0);
    const centre = tileBBox(scheme, p.view[0]!);
    expect(centre[0] <= 10_400 && centre[2] >= 10_400).toBe(true);
    expect(p.ring.every((c) => !p.view.some((v) => cellKeyOf(v) === cellKeyOf(c)))).toBe(true);
    expect(p.keep).toEqual([9_600, 9_800, 11_200, 10_600]);
  });

  it('a coarser cell answers for finer ones, unless it had too many objects', () => {
    const h = held([{ z: 3, x: 1, y: 1 }]);
    expect(coveringCell(h, { z: 5, x: 5, y: 6 })).not.toBeNull();
    expect(missing(h, [{ z: 5, x: 5, y: 6 }, { z: 5, x: 0, y: 0 }])).toEqual([{ z: 5, x: 0, y: 0 }]);
    const tooMany = held([{ z: 3, x: 1, y: 1, tooMany: true }]);
    expect(missing(tooMany, [{ z: 5, x: 5, y: 6 }])).toHaveLength(1);
    expect(missing(tooMany, [{ z: 3, x: 1, y: 1 }])).toHaveLength(0);
  });

  it('lets go of cells outside the kept area and of cells a coarser one already answers', () => {
    const h = held([
      { z: 3, x: 1, y: 1 },
      { z: 4, x: 2, y: 2 }, // inside 3/1/1
      { z: 4, x: 0, y: 0 },
    ]);
    const keep = tileBBox(scheme, { z: 3, x: 1, y: 1 });
    expect(cellsToDrop(scheme, h, keep).sort()).toEqual(['4/0/0', '4/2/2']);
  });

  it('a tile is drawn by cells inside a cell with its objects — block references included (spec T)', () => {
    const h = held([
      { z: 4, x: 1, y: 1 },
      { z: 4, x: 2, y: 2 }, // with block references: the editable copy draws them (block-management spec §4)
      { z: 4, x: 3, y: 3, tooMany: true },
    ]);
    expect(tileDrawnByCells(h, { z: 6, x: 4, y: 5 })).toBe(true);
    expect(tileDrawnByCells(h, { z: 6, x: 8, y: 8 })).toBe(true);
    expect(tileDrawnByCells(h, { z: 6, x: 12, y: 12 })).toBe(false);
    expect(tileDrawnByCells(h, { z: 3, x: 0, y: 0 })).toBe(false); // coarser than every cell
    expect(tileMaskKey(h)).toBe('4/1/1,4/2/2');
    expect(heldArea(scheme, h)).toEqual([6_400, 83_200, 19_200, 96_000]); // 4/1/1 and 4/2/2; not the too-many cell
  });
});

describe('loading after the view settles (spec R)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('loads once, 0.5 s after the last move, and cancels a load when the view moves again', async () => {
    const signals: AbortSignal[] = [];
    let cancelled = 0;
    const loader = new SettledLoader(
      async (signal) => {
        signals.push(signal);
        await new Promise((r) => setTimeout(r, 1000));
      },
      { onCancel: () => cancelled++ },
    );
    loader.settled();
    vi.advanceTimersByTime(300);
    loader.moved();
    loader.settled(); // a second wheel notch
    vi.advanceTimersByTime(499);
    expect(signals).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(signals).toHaveLength(1);
    loader.moved(); // moving again while it loads
    expect(signals[0]!.aborted).toBe(true);
    expect(cancelled).toBe(1);
    loader.dispose();
  });

  it('tiles: only the final level during a zoom, none during a pinch, at once while panning', () => {
    const zFor = (res: number) => Math.round(Math.log2(200 / res));
    const base = { animating: false, interacting: false, resolution: 50, nextResolution: undefined, gestureStartResolution: undefined };
    expect(mayRequestTiles(base, 2, zFor)).toBe(true);
    const wheel = { ...base, animating: true, resolution: 40, nextResolution: 12.5 };
    expect(mayRequestTiles(wheel, 2, zFor)).toBe(false);
    expect(mayRequestTiles(wheel, 4, zFor)).toBe(true);
    expect(mayRequestTiles({ ...base, interacting: true, gestureStartResolution: 50, resolution: 30 }, 3, zFor)).toBe(false);
    expect(mayRequestTiles({ ...base, interacting: true, gestureStartResolution: 50 }, 2, zFor)).toBe(true);
  });
});
