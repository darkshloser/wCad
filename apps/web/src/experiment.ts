// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * EXPERIMENT (2026-11-29, to be reverted): no tiles at all — no grey backdrop, no basemap — and
 * the editable copy (blue objects) at every zoom, with no 20,000-object limit. Set to false to
 * restore the normal behaviour. The API has the matching switch in apps/api/src/routes/cells.ts.
 */
export const EXPERIMENT_NO_TILES = true;

/**
 * EXPERIMENT (2026-11-30, to be reverted): how cells of the editable copy are made ready to draw.
 * 'off': as before (records decoded in the worker, copied to the page, features built there);
 * 'js': prepared in the worker by JavaScript (data/cellPrep/prepareJs.ts);
 * 'wasm': prepared in the worker by the Rust module (apps/web/wasm/cellprep, `.\wcad.ps1 build-wasm`),
 * falling back to 'js' when it is missing. `?prep=off|js|wasm` in the address overrides it.
 */
export type CellPrepMode = 'off' | 'js' | 'wasm';
export const EXPERIMENT_CELL_PREP: CellPrepMode = 'wasm';

let chosen: CellPrepMode | null = null;

/** The mode, read once (choosing a project rewrites the address without `prep`). */
export function cellPrepMode(): CellPrepMode {
  if (chosen) return chosen;
  chosen = EXPERIMENT_CELL_PREP;
  try {
    const q = new URLSearchParams(globalThis.location?.search ?? '').get('prep');
    if (q === 'off' || q === 'js' || q === 'wasm') chosen = q;
  } catch {
    // no address (tests)
  }
  console.info(`[wcad] cell preparation: ${chosen}`);
  return chosen;
}
