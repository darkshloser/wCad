// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { Feature } from 'ol';
import type { FeatureLike } from 'ol/Feature';
import { Circle as CircleGeom, LineString, MultiLineString, MultiPoint, Point, Polygon } from 'ol/geom';
import { Circle as CircleStyle, Fill, RegularShape, Stroke, Style } from 'ol/style';
import type { ElementKind } from '@wcad/geo-core';
import type { SnapMode } from '../rules/snapping.ts';
import { selectionVertices } from '../rules/toolRules.ts';

/** How the editable copy, highlights, the snap marker and engine-drawn sketches look. */

export const WORKING_STYLE = new Style({
  stroke: new Stroke({ color: '#2b6cb0', width: 2 }),
  fill: new Fill({ color: 'rgba(43, 108, 176, 0.12)' }),
  image: new CircleStyle({ radius: 4, fill: new Fill({ color: '#2b6cb0' }) }),
});

/** WORKING_STYLE for the WebGL renderer (flat style; spec Y). */
export const WORKING_FLAT_STYLE = {
  'stroke-color': '#2b6cb0',
  'stroke-width': 2,
  'fill-color': 'rgba(43, 108, 176, 0.12)',
  'circle-radius': 4,
  'circle-fill-color': '#2b6cb0',
} as const;

export const HOVER_STYLE = new Style({
  stroke: new Stroke({ color: '#3b82f6', width: 3 }),
  fill: new Fill({ color: 'rgba(59, 130, 246, 0.20)' }),
  image: new CircleStyle({ radius: 5, fill: new Fill({ color: '#3b82f6' }) }),
});

export const SELECT_COLOR = '#e8590c';

// Two passes: a wide white halo underneath, then the coloured stroke. The halo keeps the
// selection readable over the backdrop and the basemap, whatever colour is beneath it.
const SELECTED_HALO = new Style({
  stroke: new Stroke({ color: 'rgba(255, 255, 255, 0.95)', width: 7 }),
  image: new CircleStyle({ radius: 9, fill: new Fill({ color: 'rgba(255, 255, 255, 0.95)' }) }),
  zIndex: 1,
});

const SELECTED_MAIN = new Style({
  stroke: new Stroke({ color: SELECT_COLOR, width: 3 }),
  fill: new Fill({ color: 'rgba(232, 89, 12, 0.18)' }),
  image: new CircleStyle({
    radius: 6,
    fill: new Fill({ color: SELECT_COLOR }),
    stroke: new Stroke({ color: '#ffffff', width: 1.5 }),
  }),
  zIndex: 2,
});

// Vertex markers show WHERE the vertices are. They are not grips: Select is read-only, and there
// is no interaction on the map that could drag them.
const VERTEX_MARK = new RegularShape({
  points: 4,
  radius: 5,
  angle: Math.PI / 4,
  fill: new Fill({ color: '#ffffff' }),
  stroke: new Stroke({ color: SELECT_COLOR, width: 1.5 }),
});

const SNAP_COLOR = '#22c55e';

// The single active snap target (snapping spec §5): one marker shape per mode, AutoCAD-style. A
// snapped Point object is redrawn as a bigger dot instead of a square.
const SNAP_STROKE = new Stroke({ color: SNAP_COLOR, width: 2.5 });
const SNAP_FILL = new Fill({ color: 'rgba(34, 197, 94, 0.15)' });
const SNAP_POINT_STYLE = new Style({
  image: new CircleStyle({
    radius: 8,
    fill: new Fill({ color: SNAP_COLOR }),
    stroke: new Stroke({ color: '#ffffff', width: 2 }),
  }),
});
const SNAP_ENDPOINT_STYLE = new Style({
  image: new RegularShape({ points: 4, radius: 9, angle: Math.PI / 4, fill: SNAP_FILL, stroke: SNAP_STROKE }),
});
const SNAP_MIDPOINT_STYLE = new Style({
  image: new RegularShape({ points: 3, radius: 10, angle: 0, fill: SNAP_FILL, stroke: SNAP_STROKE }),
});
const SNAP_CENTRE_STYLE = [
  new Style({ image: new CircleStyle({ radius: 8, fill: SNAP_FILL, stroke: SNAP_STROKE }) }),
  new Style({ image: new CircleStyle({ radius: 2.5, fill: new Fill({ color: SNAP_COLOR }) }) }),
];
const SNAP_INTERSECTION_STYLE = new Style({
  image: new RegularShape({ points: 4, radius: 9, radius2: 0, angle: Math.PI / 4, stroke: SNAP_STROKE }),
});

/** Z order of the editable copy; highlights and texts sit just above it. */
export const WORKING_Z = 10;

/** Style of the single snap indicator (spec §5). Resolution-aware shapes are built in pixels. */
export function snapIndicatorStyle(feature: FeatureLike, resolution: number): Style | Style[] {
  const kind = feature.get('snapStyle') as SnapMode | 'point';
  switch (kind) {
    case 'point':
      return SNAP_POINT_STYLE;
    case 'midpoint':
      return SNAP_MIDPOINT_STYLE;
    case 'centre':
      return SNAP_CENTRE_STYLE;
    case 'intersection':
      return SNAP_INTERSECTION_STYLE;
    case 'perpendicular':
    case 'nearest': {
      const c = (feature.getGeometry() as Point).getCoordinates();
      const px = (dx: number, dy: number) => [c[0]! + dx * resolution, c[1]! + dy * resolution];
      const lines =
        kind === 'perpendicular'
          ? // Right-angle symbol: an L with the small square in its corner.
            [
              [px(-8, 9), px(-8, -8), px(9, -8)],
              [px(-8, -2), px(-2, -2), px(-2, -8)],
            ]
          : // Hourglass.
            [[px(-7, 8), px(7, 8), px(-7, -8), px(7, -8), px(-7, 8)]];
      return new Style({ geometry: new MultiLineString(lines), stroke: SNAP_STROKE });
    }
    default:
      return SNAP_ENDPOINT_STYLE;
  }
}

/** A feature for the engine-drawn sketch layer (Line and Arc tools), tagged with its role. */
export function sketchFeature(geometry: Point | LineString, role: 'vertex' | 'rubber' | 'cursor'): Feature {
  const f = new Feature(geometry);
  f.set('role', role);
  return f;
}

/** Highlight for a selected object: halo, coloured outline, and markers on its real vertices. */
export function selectedStyle(feature: FeatureLike): Style[] {
  const geom = feature.getGeometry();
  let drawn: number[][] = [];
  let center: [number, number] | undefined;
  if (geom instanceof LineString) drawn = geom.getCoordinates();
  else if (geom instanceof Polygon) drawn = geom.getCoordinates()[0] ?? [];
  else if (geom instanceof CircleGeom) {
    const c = geom.getCenter();
    center = [c[0]!, c[1]!];
  }

  const vertices = selectionVertices(feature.get('kind') as ElementKind, drawn, center);
  if (vertices.length === 0) return [SELECTED_HALO, SELECTED_MAIN];
  return [SELECTED_HALO, SELECTED_MAIN, new Style({ geometry: new MultiPoint(vertices), image: VERTEX_MARK, zIndex: 3 })];
}
