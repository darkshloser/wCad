// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type ViewSettings, wantsWebGL } from '../settings/viewSettings.ts';
import { graphicsEnv } from '../settings/graphicsEnv.ts';

/**
 * The view menu (spec §4.1): how the application itself is displayed. Each item applies at once
 * and closes the menu; a check mark shows the current state.
 */
export function ViewMenu(props: {
  pixel: [number, number];
  view: ViewSettings;
  onChange: (patch: Partial<ViewSettings>) => void;
}) {
  const { view, onChange } = props;
  const mark = (on: boolean) => <span className="menu-check">{on ? '✓' : ''}</span>;
  return (
    <div
      className="context-menu view-menu"
      role="menu"
      aria-label="View"
      style={{ left: props.pixel[0], top: props.pixel[1] }}
    >
      <div className="menu-heading">View</div>
      <button role="menuitemcheckbox" aria-checked={view.basemap} onClick={() => onChange({ basemap: !view.basemap })}>
        {mark(view.basemap)}Basemap
      </button>
      <div className="menu-separator" />
      <button
        role="menuitemradio"
        aria-checked={view.background === 'dark'}
        onClick={() => onChange({ background: 'dark' })}
      >
        {mark(view.background === 'dark')}Background: Dark
      </button>
      <button
        role="menuitemradio"
        aria-checked={view.background === 'light'}
        onClick={() => onChange({ background: 'light' })}
      >
        {mark(view.background === 'light')}Background: Light
      </button>
      <div className="menu-separator" />
      <button
        role="menuitemcheckbox"
        aria-checked={view.showPerf}
        onClick={() => onChange({ showPerf: !view.showPerf })}
      >
        {mark(view.showPerf)}Performance readout
      </button>
      <div className="menu-separator" />
      {(() => {
        const env = graphicsEnv();
        const on = wantsWebGL(view.graphics, env);
        return (
          <button
            role="menuitemcheckbox"
            aria-checked={on}
            disabled={!env.webglSupported}
            title={
              env.webglSupported
                ? 'Draws the editable objects with the graphics card (WebGL). Turn off if drawing looks wrong on this device.'
                : 'This browser or device does not offer WebGL.'
            }
            onClick={() => onChange({ graphics: on ? 'canvas' : 'webgl' })}
          >
            {mark(on)}Graphics card drawing (WebGL)
          </button>
        );
      })()}
    </div>
  );
}
