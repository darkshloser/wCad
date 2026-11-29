// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { type BlockDefinitionData, place, placeBlock, transformParts } from '../../../src/map/rules/blockDraw.ts';

// The importer's transform (blocks.insert_transform): base point (1, 2) to the origin, scale 2,
// rotation 90°, then to the insertion point (100, 200).
const t = [0, -2, 2, 0, 100 - (0 * 1 + -2 * 2), 200 - (2 * 1 + 0 * 2)];

const def: BlockDefinitionData = {
  id: '1',
  name: 'MANHOLE',
  incomplete: false,
  entities: [
    { kind: 'line', coords: [[1, 2, 0], [3, 2, 0]] },
    { kind: 'circle', params: { cx: 1, cy: 2, r: 1 } },
    { kind: 'point', coords: [[1, 3, 0]] },
    { kind: 'polygon', coords: [[0, 0], [1, 0], [1, 1]] },
    { kind: 'text', coords: [[1, 2]], text: 'MH', params: { height: 0.5, rotation: 10 } },
    { kind: 'arc', params: { cx: 1, cy: 2, r: 1, ratio: 0.5, rotation: 0, startAngle: 0, endAngle: Math.PI } },
  ],
};

describe('placing a block reference (block-management spec §4)', () => {
  it('base point lands on the insertion point; scale and rotation follow', () => {
    expect(place(t, 1, 2)).toEqual([100, 200]);
    expect(place(t, 3, 2)).toEqual([100, 204]); // 2 units along X, scaled ×2, turned 90°
    expect(transformParts(t)).toMatchObject({ xscale: 2, yscale: 2 });
    expect(transformParts(t).rotation).toBeCloseTo(90);
  });

  it('draws lines, curves, points, closed polygons and texts in map coordinates', () => {
    const b = placeBlock(def, t, 0.01);
    expect(b.paths[0]).toEqual([
      [100, 200],
      [100, 204],
    ]);
    // The circle: every vertex 2 units (radius 1 × scale 2) from the insertion point.
    const circle = b.paths[1]!;
    expect(circle.length).toBeGreaterThan(30);
    for (const [x, y] of circle) expect(Math.hypot(x - 100, y - 200)).toBeCloseTo(2, 6);
    expect(b.points[0]![0]).toBeCloseTo(98);
    expect(b.points[0]![1]).toBeCloseTo(200);
    const ring = b.paths[2]!;
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(b.texts[0]).toMatchObject({ anchor: [100, 200], text: 'MH', params: { height: 1 } });
    expect(b.texts[0]!.params['rotation']).toBeCloseTo(100);
    // The elliptical arc: half an ellipse, its ends on the major axis (±1 × 2 from the centre).
    const ell = b.paths[3]!;
    expect(Math.hypot(ell[0]![0] - 100, ell[0]![1] - 200)).toBeCloseTo(2, 6);
    expect(Math.hypot(ell[ell.length - 1]![0] - 100, ell[ell.length - 1]![1] - 200)).toBeCloseTo(2, 6);
  });

  it('an incomplete definition (outline only) still draws', () => {
    const outline: BlockDefinitionData = { id: '2', name: 'OLD', incomplete: true, entities: [{ kind: 'polyline', coords: [[0, 0, 0], [1, 1, 0]] }] };
    expect(placeBlock(outline, [1, 0, 0, 1, 10, 10], 0.01).paths).toEqual([
      [
        [10, 10],
        [11, 11],
      ],
    ]);
  });
});
