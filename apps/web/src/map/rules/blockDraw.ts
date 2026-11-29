// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { tessellate } from '@wcad/geo-core';
import { textParams } from '@wcad/store-contract';

/**
 * Drawing a block reference in the editable copy (knowledge/block-management-spec.md §4): the
 * definition's objects placed by the reference's transform. DOM-free and unit-tested; geometry is
 * computed per reference in the browser, never copied per reference on the server.
 */

/** One object of a definition, as the API sends it (spec §2.1). */
export interface BlockEntity {
  readonly kind: string;
  readonly coords?: ReadonlyArray<readonly number[]>;
  readonly params?: Readonly<Record<string, number>>;
  readonly text?: string;
}

export interface BlockDefinitionData {
  readonly id: string;
  readonly name: string;
  readonly incomplete: boolean;
  readonly entities: readonly BlockEntity[];
}

/** [a, b, d, e, xoff, yoff]: x' = a·x + b·y + xoff, y' = d·x + e·y + yoff (base point included). */
export type BlockTransform = readonly number[];

export function place(t: BlockTransform, x: number, y: number): [number, number] {
  return [t[0]! * x + t[1]! * y + t[4]!, t[2]! * x + t[3]! * y + t[5]!];
}

/** The reference's rotation (degrees, counter-clockwise) and its X and Y scale. */
export function transformParts(t: BlockTransform): { rotation: number; xscale: number; yscale: number } {
  return {
    rotation: (Math.atan2(t[2]!, t[0]!) * 180) / Math.PI,
    xscale: Math.hypot(t[0]!, t[2]!),
    yscale: Math.hypot(t[1]!, t[3]!),
  };
}

export interface PlacedBlock {
  /** Lines, polylines, polygon rings and curves, as map-coordinate paths. */
  readonly paths: Array<Array<[number, number]>>;
  readonly points: Array<[number, number]>;
  readonly texts: Array<{ anchor: [number, number]; text: string; params: Record<string, number> }>;
}

/**
 * The definition placed by `t`. Curves are tessellated in the block's own coordinates to
 * `tolerance` map units divided by the scale, so they look as smooth at any scale.
 */
export function placeBlock(def: BlockDefinitionData, t: BlockTransform, tolerance: number): PlacedBlock {
  const { rotation, xscale, yscale } = transformParts(t);
  const scale = Math.max(1e-12, Math.min(xscale, yscale));
  const tol = Math.max(tolerance / scale, 1e-9);
  const out: PlacedBlock = { paths: [], points: [], texts: [] };
  for (const e of def.entities) {
    const p = e.params ?? {};
    if (e.kind === 'text') {
      const xy = e.coords?.[0];
      if (!xy) continue;
      const tp = textParams(p);
      out.texts.push({
        anchor: place(t, xy[0]!, xy[1]!),
        text: e.text ?? '',
        params: { ...tp, height: tp.height * yscale, rotation: tp.rotation + rotation },
      });
      continue;
    }
    if ((e.kind === 'circle' || e.kind === 'arc') && typeof p['cx'] === 'number' && typeof p['cy'] === 'number' && typeof p['r'] === 'number') {
      out.paths.push(curvePath(e.kind, p, tol).map(([x, y]) => place(t, x, y)));
      continue;
    }
    const coords = e.coords ?? [];
    if (coords.length === 0) continue;
    if (e.kind === 'point' || coords.length === 1) {
      out.points.push(place(t, coords[0]![0]!, coords[0]![1]!));
      continue;
    }
    const path = coords.map((c) => place(t, c[0]!, c[1]!));
    if (e.kind === 'polygon') {
      const [f, l] = [path[0]!, path[path.length - 1]!];
      if (f[0] !== l[0] || f[1] !== l[1]) path.push([f[0], f[1]]);
    }
    out.paths.push(path);
  }
  return out;
}

/** A circle, arc or elliptical arc in block coordinates. */
function curvePath(kind: string, p: Readonly<Record<string, number>>, tol: number): Array<[number, number]> {
  const cx = p['cx']!;
  const cy = p['cy']!;
  const r = p['r']!;
  const ratio = p['ratio'] ?? 1;
  const rot = p['rotation'] ?? 0;
  const full = kind === 'circle';
  const start = full ? 0 : (p['startAngle'] ?? 0);
  const end = full ? 2 * Math.PI : (p['endAngle'] ?? 2 * Math.PI);
  if (ratio === 1 && rot === 0) {
    const pts = tessellate({ center: [cx, cy], radius: r, startAngle: start, endAngle: full ? 0 : end, ccw: p['ccw'] !== 0 }, tol);
    return pts.map((q) => [q[0], q[1]]);
  }
  // Ellipse: sample the parameter range; segment count from the sagitta of the larger axis.
  let span = end - start;
  if (span <= 0) span += 2 * Math.PI;
  const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tol / r)));
  const n = Math.min(2048, Math.max(8, Math.ceil(span / Math.max(step, 1e-3))));
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const out: Array<[number, number]> = [];
  for (let i = 0; i <= n; i++) {
    const a = start + (span * i) / n;
    const x = r * Math.cos(a);
    const y = r * ratio * Math.sin(a);
    out.push([cx + x * cos - y * sin, cy + x * sin + y * cos]);
  }
  return out;
}
