// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type Feature from 'ol/Feature';
import { Circle as CircleGeom, Polygon } from 'ol/geom';

/**
 * Which editable object is under the cursor (performance spec Y), from geometry rather than from
 * the renderer, so it is the same whether the editable copy is drawn with WebGL or the 2D canvas.
 *
 * Rules: the object nearest the cursor within `tolerance` (map units); the inside of a polygon or
 * circle counts as on it (they are drawn filled). On a tie, the more specific object wins — a point
 * over a line over an area — so a point on a boundary stays pickable. Features without an
 * `elementId` are ignored.
 */
export function pickNearest(features: Iterable<Feature>, at: readonly [number, number], tolerance: number): Feature | null {
  let best: Feature | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const f of features) {
    const geom = f.getGeometry();
    // Only objects can be picked: a feature without an object id (a sketch) is never the answer.
    if (!geom || f.get('elementId') == null) continue;
    let d: number;
    let rank: number;
    if (geom instanceof CircleGeom) {
      const c = geom.getCenter();
      const r = geom.getRadius();
      const fromCentre = Math.hypot(at[0] - c[0]!, at[1] - c[1]!);
      d = fromCentre <= r ? 0 : fromCentre - r;
      rank = 2;
    } else {
      const p = geom.getClosestPoint([at[0], at[1]]);
      d = Math.hypot(at[0] - p[0]!, at[1] - p[1]!);
      if (geom instanceof Polygon) {
        if (geom.intersectsCoordinate([at[0], at[1]])) d = 0;
        rank = 2;
      } else rank = geom.getType() === 'Point' || geom.getType() === 'MultiPoint' ? 0 : 1;
    }
    if (d > tolerance) continue;
    if (d < bestDist - 1e-9 || (Math.abs(d - bestDist) <= 1e-9 && rank < bestRank)) {
      best = f;
      bestDist = d;
      bestRank = rank;
    }
  }
  return best;
}

/** Segments for a circle drawn as a ring, so no chord strays more than `tolerance` from it. */
export function circleSegments(radius: number, tolerance: number): number {
  if (!(radius > 0) || !(tolerance > 0) || tolerance >= radius) return 16;
  const n = Math.ceil(Math.PI / Math.acos(1 - tolerance / radius));
  return Math.min(720, Math.max(16, n));
}
