// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import { type TileCoord, type TileScheme, tilesForBBox } from './scheme.ts';

/**
 * Which zoomed-out tiles are prepared ahead of time (knowledge/performance-and-sync-spec.md, L).
 *
 * Zoomed-out tiles summarise the most objects and are the slowest to build, yet there are few of
 * them. Every level from 0 up to the last one needing at most `maxTiles` tiles over the project
 * extent is prepared after an import and refreshed in the background after edits, so no viewer
 * ever waits for one to be generated.
 */
export const WARM_MAX_TILES = 1024;

export interface PreparedLevels {
  /** Highest prepared zoom; -1 when even zoom 0 exceeds the budget (it never does: 1 tile). */
  readonly maxZoom: number;
  readonly tiles: readonly TileCoord[];
}

export function preparedLevels(scheme: TileScheme, extent: BBox, maxTiles = WARM_MAX_TILES): PreparedLevels {
  const tiles: TileCoord[] = [];
  let maxZoom = -1;
  for (let z = 0; z <= scheme.maxZoom; z++) {
    const level = tilesForBBox(scheme, z, extent);
    if (level.length > maxTiles) break;
    tiles.push(...level);
    maxZoom = z;
  }
  return { maxZoom, tiles };
}

/** True when `tile` belongs to a prepared level: refreshed in the background, never on request. */
export function isPrepared(levels: PreparedLevels, tile: TileCoord): boolean {
  return tile.z <= levels.maxZoom;
}
