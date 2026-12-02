// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { DrawingState } from '../map/engine/drawOnce.ts';

/**
 * EXPERIMENT (2026-12-01, "draw once"): covers the whole page while a new map loads its objects
 * and draws them in one step (map/engine/drawOnce.ts), so nothing can be clicked meanwhile.
 * `title`: what is being drawn ("Import of blocks.dxf finished…" or opening the drawing).
 */
export function DrawingOverlay(props: { state: DrawingState; title: string }) {
  const { state, title } = props;
  const detail =
    state.phase === 'drawing'
      ? 'Drawing the objects on the screen…'
      : state.total > 0
        ? `Loading objects: ${state.done} of ${state.total} areas`
        : 'Loading objects…';
  const pct = state.phase === 'loading' && state.total > 0 ? Math.round((100 * state.done) / state.total) : null;
  return (
    <div className="modal-backdrop drawing-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="modal drawing-box">
        <h2>{title}</h2>
        <p aria-live="polite">{detail}</p>
        <div className="drawing-bar">
          <div className={pct === null ? 'drawing-bar-busy' : 'drawing-bar-fill'} style={pct === null ? undefined : { width: `${pct}%` }} />
        </div>
        <p className="drawing-hint">Please wait — the map is not available until this finishes.</p>
      </div>
    </div>
  );
}
