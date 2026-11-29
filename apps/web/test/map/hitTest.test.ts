// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import Feature from 'ol/Feature';
import { Circle as CircleGeom, LineString, Point, Polygon } from 'ol/geom';
import { circleSegments, pickNearest } from '../../src/map/hitTest.ts';

const f = (id: string, g: ConstructorParameters<typeof Feature>[0]) => {
  const feature = new Feature(g);
  feature.set('elementId', id);
  return feature;
};
const id = (x: Feature | null) => (x ? (x.get('elementId') as string) : null);

describe('hit test from geometry (performance spec Y)', () => {
  const line = f('line', new LineString([[0, 0], [100, 0]]));
  const area = f('area', new Polygon([[[10, 10], [60, 10], [60, 60], [10, 60], [10, 10]]]));
  const ring = f('ring', new CircleGeom([200, 0], 20));
  const pt = f('pt', new Point([50, 0]));

  it('nearest object within the tolerance', () => {
    expect(id(pickNearest([line, area, ring], [30, 3], 5))).toBe('line');
    expect(id(pickNearest([line, area, ring], [30, 20], 5))).toBe('area'); // inside a filled area
    expect(id(pickNearest([line, area, ring], [200, 5], 5))).toBe('ring'); // inside a circle
    expect(id(pickNearest([line, area, ring], [223, 0], 5))).toBe('ring'); // near its edge
    expect(pickNearest([line, area, ring], [80, 8], 5)).toBeNull();
  });

  it('a feature without an object id (a sketch) is never picked', () => {
    const sketch = new Feature(new LineString([[0, 0], [100, 0]]));
    expect(id(pickNearest([sketch, line], [30, 0], 5))).toBe('line');
    expect(pickNearest([sketch], [30, 0], 5)).toBeNull();
  });

  it('on a tie, a point beats a line beats an area', () => {
    expect(id(pickNearest([line, pt], [50, 0], 5))).toBe('pt');
    const edge = f('edge', new LineString([[10, 10], [60, 10]])); // along the area's boundary
    expect(id(pickNearest([area, edge], [30, 10], 1))).toBe('edge');
  });

  it('circles drawn as rings stay within the tolerance', () => {
    expect(circleSegments(10, 0.01)).toBeGreaterThanOrEqual(70);
    expect(circleSegments(10, 100)).toBe(16);
    expect(circleSegments(1e6, 1e-6)).toBe(720);
    const n = circleSegments(50, 0.05);
    expect(50 * (1 - Math.cos(Math.PI / n))).toBeLessThanOrEqual(0.05);
  });
});
