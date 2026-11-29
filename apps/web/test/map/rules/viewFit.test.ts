// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { FIT_MARGIN, MIN_FIT_RESOLUTION, fitExtent, isZoomExtentsCommand, parseSavedView } from '../../../src/map/rules/viewFit.ts';

/** Where a map point lands on screen (pixels from the bottom-left) for a given view. */
const onScreen = (p: [number, number], v: { center: readonly [number, number]; resolution: number }, size: [number, number]) => [
  (p[0] - v.center[0]) / v.resolution + size[0] / 2,
  (p[1] - v.center[1]) / v.resolution + size[1] / 2,
];

describe('Zoom to data (selection spec §4.3)', () => {
  const size: [number, number] = [1000, 600];

  it('a drawing as wide as the window puts its corners at the window corners, minus the margin', () => {
    // 10:6 extent in a 10:6 window.
    const v = fitExtent([0, 0, 940, 564], size)!;
    const [x0, y0] = onScreen([0, 0], v, size);
    const [x1, y1] = onScreen([940, 564], v, size);
    expect(x0).toBeCloseTo(1000 * FIT_MARGIN, 6);
    expect(y0).toBeCloseTo(600 * FIT_MARGIN, 6);
    expect(x1).toBeCloseTo(1000 * (1 - FIT_MARGIN), 6);
    expect(y1).toBeCloseTo(600 * (1 - FIT_MARGIN), 6);
  });

  it('a wide drawing fills the width and is centred vertically', () => {
    const v = fitExtent([0, 0, 2000, 100], size)!;
    const [x0, y0] = onScreen([0, 0], v, size);
    const [x1, y1] = onScreen([2000, 100], v, size);
    expect(x0).toBeCloseTo(30, 6);
    expect(x1).toBeCloseTo(970, 6);
    expect((y0 + y1) / 2).toBeCloseTo(300, 6);
  });

  it('a tall drawing fills the height and is centred horizontally', () => {
    const v = fitExtent([0, 0, 100, 2000], size)!;
    const [x0, y0] = onScreen([0, 0], v, size);
    const [x1, y1] = onScreen([100, 2000], v, size);
    expect(y0).toBeCloseTo(18, 6);
    expect(y1).toBeCloseTo(582, 6);
    expect((x0 + x1) / 2).toBeCloseTo(500, 6);
  });

  it('every object is inside the window, whatever the shapes', () => {
    fc.assert(
      fc.property(
        fc.tuple(fc.double({ min: -1e7, max: 1e7, noNaN: true }), fc.double({ min: -1e7, max: 1e7, noNaN: true })),
        fc.tuple(fc.double({ min: 0, max: 1e6, noNaN: true }), fc.double({ min: 0, max: 1e6, noNaN: true })),
        fc.tuple(fc.integer({ min: 100, max: 4000 }), fc.integer({ min: 100, max: 3000 })),
        ([x, y], [w, h], win) => {
          const v = fitExtent([x, y, x + w, y + h], win)!;
          const [ax, ay] = onScreen([x, y], v, win);
          const [bx, by] = onScreen([x + w, y + h], v, win);
          const eps = 1e-6 * Math.max(win[0], win[1]);
          return ax >= -eps && ay >= -eps && bx <= win[0] + eps && by <= win[1] + eps;
        },
      ),
    );
  });

  it('a single point is shown at about 1:500, not zoomed in endlessly', () => {
    expect(fitExtent([500, 600, 500, 600], size)).toEqual({ center: [500, 600], resolution: MIN_FIT_RESOLUTION });
  });

  it('nothing to fit: empty project or no window', () => {
    expect(fitExtent(null, size)).toBeNull();
    expect(fitExtent([0, 0, 1, 1], [0, 600])).toBeNull();
    expect(fitExtent([5, 0, 1, 1], size)).toBeNull();
  });

  it('typed commands', () => {
    for (const t of ['ZE', 'z e', 'Zoom Extents', 'zoom e', ' ZE ']) expect(isZoomExtentsCommand(t)).toBe(true);
    for (const t of ['Z', '10,20', 'zebra', 'E']) expect(isZoomExtentsCommand(t)).toBe(false);
  });

  it('a remembered view is read back, a damaged one ignored', () => {
    expect(parseSavedView('{"center":[1,2],"resolution":3}')).toEqual({ center: [1, 2], resolution: 3 });
    expect(parseSavedView('{"center":[1],"resolution":3}')).toBeNull();
    expect(parseSavedView('nope')).toBeNull();
    expect(parseSavedView(null)).toBeNull();
  });
});
