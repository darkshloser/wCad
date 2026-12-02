// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { Map as OlMap } from 'ol';
import type BaseLayer from 'ol/layer/Base';
import { heapMB } from './viewLoader.ts';

/**
 * EXPERIMENT (2026-12-01, "draw once"): a new map (opening a project, or after an import or its
 * undo) keeps the editable copy's layers hidden while its cells load, then shows them in one step,
 * so OpenLayers builds its drawing buffers once instead of after every group of cells. The shell
 * shows a blocking dialog meanwhile (components/DrawingOverlay.tsx). Later loads (pans, zooms)
 * are not affected.
 */

export type DrawingState = { readonly phase: 'loading'; readonly done: number; readonly total: number } | { readonly phase: 'drawing' };

export interface DrawOnceDeps {
  map(): OlMap;
  /** The layers to keep hidden until everything has loaded. */
  layers(): BaseLayer[];
  objects(): number;
  onState(state: DrawingState | null): void;
}

/** How long to wait for the first complete frame before closing the dialog anyway. */
const GIVE_UP_MS = 120_000;

export class DrawOnce {
  #loading = true;
  #done = false;
  readonly #deps: DrawOnceDeps;

  constructor(deps: DrawOnceDeps) {
    this.#deps = deps;
  }

  /** The layers stay hidden: the first load has not finished. */
  get hidden(): boolean {
    return this.#loading;
  }

  /** Loading or drawing: the map takes no input. */
  get busy(): boolean {
    return !this.#done;
  }

  start(): void {
    this.#deps.onState({ phase: 'loading', done: 0, total: 0 });
  }

  progress(done: number, total: number): void {
    if (this.#loading) this.#deps.onState({ phase: 'loading', done, total });
  }

  /** The first load finished: show the layers and wait for the frame that has drawn them. */
  loadEnded(): void {
    if (!this.#loading) return;
    this.#loading = false;
    const t0 = performance.now();
    this.#deps.onState({ phase: 'drawing' });
    const map = this.#deps.map();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const close = (note: string) => {
      if (this.#done) return;
      this.#done = true;
      clearTimeout(timer);
      console.info(`[wcad] drew ${this.#deps.objects()} objects in one step: ${(performance.now() - t0).toFixed(0)} ms${note}, ${heapMB()}`);
      this.#deps.onState(null);
    };
    // rendercomplete waits for every visible layer to be ready, WebGL buffers included.
    map.once('rendercomplete', () => close(''));
    timer = setTimeout(() => close(' (stopped waiting)'), GIVE_UP_MS);
    for (const layer of this.#deps.layers()) layer.setVisible(true);
    map.render();
  }

  /** The map is going away: no dialog left behind. */
  dispose(): void {
    if (!this.#done) {
      this.#done = true;
      this.#loading = false;
      this.#deps.onState(null);
    }
  }
}
