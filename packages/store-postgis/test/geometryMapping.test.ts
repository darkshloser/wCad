// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { LOD_TOLERANCES, simplify } from '@wcad/geo-core';
import {
  bboxDiagonal,
  buildLodGeometries,
  closeRing,
  computeBBox,
  CURVE_STORAGE_TOLERANCE,
  displayCoords,
  toWkbGeometry,
  wkbTypeForKind,
} from '../src/geometryMapping.ts';
import { decodeEwkb, encodeEwkb } from '../src/wkb.ts';

describe('stored path of drawn curves (no chord "ghost line" in tiles)', () => {
  const dist = (p: readonly number[], c: readonly number[]) => Math.hypot(p[0]! - c[0]!, p[1]! - c[1]!);

  it('tessellates an arc from params, not from its two endpoint coords', () => {
    // The Arc tool sends only the endpoints; 270° counter-clockwise from 0 to 3π/2.
    const params = { cx: 100, cy: 200, r: 50, startAngle: 0, endAngle: (3 * Math.PI) / 2, ccw: 1 };
    const path = displayCoords('arc', [[150, 200, 0], [100, 150, 0]], params);
    expect(path.length).toBeGreaterThan(10);
    for (const p of path) expect(Math.abs(dist(p, [100, 200]) - 50)).toBeLessThan(1e-9);
    // Ends exact; the path passes through the top (90°), i.e. it follows the arc, not the chord.
    expect(path[0]![0]).toBeCloseTo(150, 9);
    expect(path[path.length - 1]![1]).toBeCloseTo(150, 9);
    expect(path.some((p) => p[1]! > 249.9)).toBe(true);
    // Every chord stays within the storage tolerance of the true arc.
    for (let i = 1; i < path.length; i++) {
      const mid = [(path[i - 1]![0]! + path[i]![0]!) / 2, (path[i - 1]![1]! + path[i]![1]!) / 2];
      expect(50 - dist(mid, [100, 200])).toBeLessThanOrEqual(CURVE_STORAGE_TOLERANCE + 1e-9);
    }
  });

  it('tessellates a full circle from params, closed', () => {
    const path = displayCoords('circle', [[60, 0, 0]], { cx: 0, cy: 0, r: 60 });
    expect(path.length).toBeGreaterThan(10);
    expect(path[0]![0]).toBeCloseTo(path[path.length - 1]![0]!, 9);
    expect(path[0]![1]).toBeCloseTo(path[path.length - 1]![1]!, 9);
    // The path's extent matches the circle's to within the storage tolerance.
    const [x0, y0, x1, y1] = computeBBox(path);
    for (const [got, want] of [[x0, -60], [y0, -60], [x1, 60], [y1, 60]] as const) {
      expect(Math.abs(got - want)).toBeLessThanOrEqual(CURVE_STORAGE_TOLERANCE);
    }
  });

  it('honours clockwise arcs', () => {
    const path = displayCoords('arc', [], { cx: 0, cy: 0, r: 10, startAngle: 0, endAngle: Math.PI / 2, ccw: 0 });
    // Clockwise from 0 to 90° goes the long way round, through 270° (bottom).
    expect(path.some((p) => p[1]! < -9.99)).toBe(true);
  });

  it('leaves other kinds, and curves without usable params, unchanged', () => {
    const line = [[0, 0], [1, 1]];
    expect(displayCoords('line', line, { cx: 0, cy: 0, r: 1 })).toBe(line);
    expect(displayCoords('arc', line, { cx: 0, cy: 0, r: 0, startAngle: 0, endAngle: 1, ccw: 1 })).toBe(line);
    expect(displayCoords('arc', line, null)).toBe(line);
  });
});

describe('kind to geometry mapping', () => {
  it('maps CAD kinds onto the right PostGIS types', () => {
    expect(wkbTypeForKind('point', 1)).toBe('Point');
    expect(wkbTypeForKind('text', 1)).toBe('Point');
    expect(wkbTypeForKind('insert', 1)).toBe('Point');
    expect(wkbTypeForKind('polygon', 4)).toBe('Polygon');
    expect(wkbTypeForKind('polyline', 5)).toBe('LineString');
    expect(wkbTypeForKind('arc', 20)).toBe('LineString');
    expect(wkbTypeForKind('circle', 30)).toBe('LineString');
  });

  it('degrades a single-vertex polyline to a point rather than failing', () => {
    expect(wkbTypeForKind('polyline', 1)).toBe('Point');
  });

  it('rejects an element with no coordinates', () => {
    expect(() => toWkbGeometry('polyline', [], 32635)).toThrow(/no coordinates/);
  });

  it('detects 3D only when every vertex carries Z', () => {
    expect(toWkbGeometry('polyline', [[0, 0, 1], [1, 1, 2]], 1).hasZ).toBe(true);
    expect(toWkbGeometry('polyline', [[0, 0, 1], [1, 1]], 1).hasZ).toBe(false);
  });
});

describe('polygon ring closing', () => {
  it('closes an open ring', () => {
    const ring = closeRing([[0, 0], [10, 0], [10, 10], [0, 10]]);
    expect(ring).toHaveLength(5);
    expect(ring[4]).toEqual(ring[0]);
  });

  it('leaves an already closed ring alone', () => {
    const input = [[0, 0], [10, 0], [10, 10], [0, 0]];
    expect(closeRing(input)).toHaveLength(4);
  });

  it('pads a degenerate ring up to the four coordinates PostGIS requires', () => {
    expect(closeRing([[5, 5], [6, 6]]).length).toBeGreaterThanOrEqual(4);
  });

  it('produces rings that encode without error', () => {
    const g = toWkbGeometry('polygon', [[0, 0], [10, 0], [10, 10], [0, 10]], 32635);
    expect(() => encodeEwkb(g)).not.toThrow();
    expect(decodeEwkb(encodeEwkb(g)).type).toBe('Polygon');
  });
});

describe('bounding boxes', () => {
  it('bounds a polyline', () => {
    expect(computeBBox([[0, 0], [10, -5], [3, 8]])).toEqual([0, -5, 10, 8]);
  });

  it('expands to the full circle envelope for parametric elements', () => {
    expect(computeBBox([[10, 0]], { cx: 0, cy: 0, r: 10 })).toEqual([-10, -10, 10, 10]);
  });

  it('computes the diagonal used for ranking and culling', () => {
    expect(bboxDiagonal([0, 0, 3, 4])).toBe(5);
  });

  it('throws rather than storing a nonsense box', () => {
    expect(() => computeBBox([])).toThrow(/without coordinates/);
  });
});

describe('LOD generation', () => {
  const wavy = Array.from({ length: 500 }, (_, i) => [i * 2, Math.sin(i / 10) * 30] as const);

  it('never drops a point element at any level', () => {
    const lods = buildLodGeometries('point', [[5, 5]], 32635);
    expect(lods.lod1).not.toBeNull();
    expect(lods.lod3).not.toBeNull();
  });

  it('reduces vertex count monotonically as tolerance grows', () => {
    const lods = buildLodGeometries('polyline', wavy, 32635);
    const n1 = lods.lod1!.coordinates.length;
    const n2 = lods.lod2!.coordinates.length;
    expect(n1).toBeLessThanOrEqual(wavy.length);
    expect(n2).toBeLessThanOrEqual(n1);
    if (lods.lod3) expect(lods.lod3.coordinates.length).toBeLessThanOrEqual(n2);
  });

  // Client and server must generalize identically or the backdrop disagrees with the working set.
  it('uses exactly the shared geo-core generalization', () => {
    const lods = buildLodGeometries('polyline', wavy, 32635);
    const expected = simplify(wavy.map((c) => [c[0], c[1]] as [number, number]), LOD_TOLERANCES[0]!);
    expect(lods.lod1!.coordinates.map((c) => [c[0], c[1]])).toEqual(expected.map((c) => [c[0], c[1]]));
  });

  it('returns null when a level collapses below the minimum vertex count', () => {
    // A 1 m square vanishes at 100 m tolerance.
    const tiny = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
    expect(buildLodGeometries('polygon', tiny, 32635).lod3).toBeNull();
  });

  it('keeps every level encodable', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(fc.double({ min: -1e5, max: 1e5, noNaN: true }), fc.double({ min: -1e5, max: 1e5, noNaN: true })),
          { minLength: 2, maxLength: 80 },
        ),
        (coords) => {
          const lods = buildLodGeometries('polyline', coords, 32635);
          for (const g of [lods.lod1, lods.lod2, lods.lod3]) {
            if (g) expect(() => encodeEwkb(g)).not.toThrow();
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
