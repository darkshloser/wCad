// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { Feature } from 'ol';
import { Circle as CircleGeom, LineString, Point, Polygon } from 'ol/geom';
import { fromCircle } from 'ol/geom/Polygon';
import { type Arc, type BBox, type ElementKind, tessellate } from '@wcad/geo-core';
import { type Change, type ElementRecord, textBBox, textCorners, textParams } from '@wcad/store-contract';
import type { PreparedCell } from '../../data/cellPrep/format.ts';
import { circleSegments } from '../hitTest.ts';

/** Records → OpenLayers features, and the small record helpers the engine shares. */

/**
 * The feature drawn for a record. `ring`: a circle as a polygon of short chords (within
 * `tolerance`), for WebGL, which draws no true circles (spec Y).
 */
export function toFeature(rec: ElementRecord, tolerance: number, ring = false): Feature | null {
  let feature: Feature | null = null;
  const xy = rec.coords.map((c) => [c[0]!, c[1]!]);

  if (rec.kind === 'arc' && rec.params) {
    const arc: Arc = {
      center: [rec.params['cx']!, rec.params['cy']!],
      radius: rec.params['r']!,
      startAngle: rec.params['startAngle']!,
      endAngle: rec.params['endAngle']!,
      ccw: rec.params['ccw'] === 1,
    };
    feature = new Feature(new LineString(tessellate(arc, tolerance).map((p) => [p[0], p[1]])));
  } else if (rec.kind === 'circle' && rec.params) {
    const circle = new CircleGeom([rec.params['cx']!, rec.params['cy']!], rec.params['r']!);
    feature = new Feature(ring ? fromCircle(circle, circleSegments(rec.params['r']!, tolerance)) : circle);
  } else if (rec.kind === 'text' && xy[0]) {
    // The text's box is the feature (selection, rectangle selection); the text is drawn at its
    // anchor by the text layer's style (text spec §2, §4).
    const anchor: [number, number] = [xy[0][0]!, xy[0][1]!];
    const box = textCorners(anchor, rec.text ?? '', textParams(rec.params));
    feature = new Feature(new Polygon([[...box, box[0]!]]));
    feature.set('anchor', new Point(anchor));
  } else if (rec.kind === 'point' || (rec.kind === 'insert' && xy[0])) {
    // A block reference whose definition has not arrived yet: its insertion point.
    feature = new Feature(new Point(xy[0]!));
  } else if (rec.kind === 'polygon') {
    feature = new Feature(new Polygon([xy]));
  } else {
    feature = new Feature(new LineString(xy));
  }

  feature.set('elementId', rec.id);
  feature.set('version', rec.version);
  feature.set('kind', rec.kind);
  return feature;
}

/**
 * EXPERIMENT (data/cellPrep): the feature for object `i` of a prepared cell, from its display
 * coordinates — the same geometry toFeature gives. Null where toFeature must do it (texts, block
 * references, circles prepared for the other renderer).
 */
export function preparedFeature(p: PreparedCell, i: number, rec: ElementRecord, ring: boolean): Feature | null {
  const kind = p.kinds[i]!;
  if (kind === 7 || kind === 8) return null;
  const a = p.dispStart[i]!;
  const b = p.dispStart[i + 1]!;
  const flat = () => Array.from(p.disp.subarray(a, b));
  let geometry;
  if (kind === 6 && rec.params) {
    const { cx, cy, r } = rec.params;
    if (cx === undefined || cy === undefined || r === undefined) return null;
    if (!ring) geometry = new CircleGeom([cx, cy], r);
    else if (p.rings) geometry = new Polygon(flat(), 'XY', [b - a]);
    else return null;
  } else if (kind === 1) {
    if (b - a < 2) return null;
    geometry = new Point([p.disp[a]!, p.disp[a + 1]!]);
  } else if (kind === 4) {
    geometry = new Polygon(flat(), 'XY', [b - a]);
  } else {
    geometry = new LineString(flat(), 'XY');
  }
  const feature = new Feature(geometry);
  feature.set('elementId', rec.id);
  feature.set('version', rec.version);
  feature.set('kind', rec.kind);
  return feature;
}

/** Bounding box of a record from its coordinates; circles and arcs from their definition. */
export function recordBBox(coords: ReadonlyArray<readonly number[]>, params?: Readonly<Record<string, number>>): BBox {
  let b: BBox = [Infinity, Infinity, -Infinity, -Infinity];
  for (const c of coords) b = [Math.min(b[0], c[0]!), Math.min(b[1], c[1]!), Math.max(b[2], c[0]!), Math.max(b[3], c[1]!)];
  if (params && typeof params['cx'] === 'number' && typeof params['cy'] === 'number' && typeof params['r'] === 'number') {
    const { cx, cy, r } = params as { cx: number; cy: number; r: number };
    b = [Math.min(b[0], cx - r), Math.min(b[1], cy - r), Math.max(b[2], cx + r), Math.max(b[3], cy + r)];
  }
  return b;
}

export function describeKind(kind: ElementKind | undefined): string {
  switch (kind) {
    case 'point':
      return 'Point';
    case 'line':
      return 'Line';
    case 'polyline':
      return 'Polyline';
    case 'polygon':
      return 'Polygon';
    case 'circle':
      return 'Circle';
    case 'arc':
      return 'Arc';
    case 'text':
      return 'Text';
    default:
      return 'Object';
  }
}

/** The record of an object this client just created, as the server stored it. */
export function localRecord(projectId: string, id: string, version: number, element: (Change & { op: 'create' })['element']): ElementRecord {
  const el = element;
  return {
    id,
    projectId,
    layerId: el.layerId,
    kind: el.kind,
    crs: el.crs,
    coords: el.coords,
    ...(el.params ? { params: el.params } : {}),
    version,
    ...(el.kind === 'text' ? { text: el.text ?? '' } : {}),
    bbox:
      el.kind === 'text'
        ? textBBox([el.coords[0]![0]!, el.coords[0]![1]!], el.text ?? '', textParams(el.params))
        : recordBBox(el.coords, el.params),
  };
}
