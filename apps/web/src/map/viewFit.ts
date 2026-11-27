// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';

/**
 * Zoom to data (knowledge/selection-spec.md §4.3), DOM-free so it is unit-tested.
 *
 * The leftmost/lowest objects go to the bottom-left of the window and the rightmost/highest to
 * the top-right, with a margin. The map is never stretched: the scale is the largest that fits
 * both directions, so one direction touches the margins and the other is centred.
 */

/** Margin on each side, as a fraction of the window. */
export const FIT_MARGIN = 0.03;
/** About 1:500 on screen: the closest a fit zooms in (a single point, a tiny drawing). */
export const MIN_FIT_RESOLUTION = 0.13;

export interface ViewFit {
  readonly center: readonly [number, number];
  /** Map units per pixel. */
  readonly resolution: number;
}

/** The view that shows `extent` in a window of `size` pixels; null for no extent or no window. */
export function fitExtent(
  extent: BBox | null | undefined,
  size: readonly [number, number],
  opts: { margin?: number; minResolution?: number } = {},
): ViewFit | null {
  if (!extent || !extent.every(Number.isFinite) || extent[2] < extent[0] || extent[3] < extent[1]) return null;
  const [w, h] = size;
  if (!(w > 0) || !(h > 0)) return null;
  const margin = opts.margin ?? FIT_MARGIN;
  const usableW = w * (1 - 2 * margin);
  const usableH = h * (1 - 2 * margin);
  const resolution = Math.max(
    opts.minResolution ?? MIN_FIT_RESOLUTION,
    (extent[2] - extent[0]) / usableW,
    (extent[3] - extent[1]) / usableH,
  );
  return { center: [(extent[0] + extent[2]) / 2, (extent[1] + extent[3]) / 2], resolution };
}

/** True when the typed command means Zoom to data: ZE, Z E, ZOOM E, ZOOM EXTENTS (any case). */
export function isZoomExtentsCommand(text: string): boolean {
  return /^\s*z(oom)?\s*e(xtents?)?\s*$/i.test(text);
}

/** Where each project was last viewed, per browser (spec §4.3 "Opening a project"). */
export function savedViewKey(projectId: string): string {
  return `wcad.view.${projectId}`;
}

export function parseSavedView(raw: string | null): ViewFit | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { center?: unknown; resolution?: unknown };
    const c = v.center as number[] | undefined;
    if (!Array.isArray(c) || c.length !== 2 || !c.every(Number.isFinite)) return null;
    if (typeof v.resolution !== 'number' || !(v.resolution > 0)) return null;
    return { center: [c[0]!, c[1]!], resolution: v.resolution };
  } catch {
    return null;
  }
}
