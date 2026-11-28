// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type LodLevel, selectLodForZoom } from './lod.ts';
import { type TileScheme, zoomForResolution } from './scheme.ts';

/**
 * Cells of the editable copy (knowledge/performance-and-sync-spec.md S, U): tiles of the project's
 * own pyramid, one zoom level coarser than the view's tiles, so a cell is about two tiles — about
 * 1,024 screen pixels — wide. Shared by the API (which builds cells) and the browser (which asks
 * for them), so both agree on the grid and the level of detail by construction.
 */

/** The cell zoom for a view resolution (CRS units per pixel). */
export function cellZoomForResolution(scheme: TileScheme, res: number): number {
  return Math.max(0, zoomForResolution(scheme, res) - 1);
}

/**
 * Level of detail of a cell: the simplified geometry whose error stays under half a pixel at the
 * view zoom the cell serves (one level finer than the cell), else exact.
 */
export function cellLod(scheme: TileScheme, cellZ: number): LodLevel {
  return selectLodForZoom(scheme, Math.min(cellZ + 1, scheme.maxZoom));
}
