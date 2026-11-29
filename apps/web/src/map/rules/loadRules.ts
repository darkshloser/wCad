// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * When to load (knowledge/performance-and-sync-spec.md R). DOM-free so the timing rules are
 * unit-tested; the engine and the tile layer only feed them events.
 */

/** The editable copy loads after the view has been still this long. */
export const SETTLE_MS = 500;

/**
 * Runs `load` once the view has been still for `delayMs`, and cancels a load still running when
 * the view moves again. `moved()` on every move start, `settled()` on every move end.
 */
export class SettledLoader {
  readonly #delayMs: number;
  readonly #load: (signal: AbortSignal) => Promise<void>;
  readonly #onCancel: () => void;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: AbortController | null = null;

  constructor(load: (signal: AbortSignal) => Promise<void>, opts: { delayMs?: number; onCancel?: () => void } = {}) {
    this.#load = load;
    this.#delayMs = opts.delayMs ?? SETTLE_MS;
    this.#onCancel = opts.onCancel ?? (() => undefined);
  }

  /** The view started moving: nothing scheduled runs, and a running load stops. */
  moved(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#running) {
      this.#running.abort();
      this.#running = null;
      this.#onCancel();
    }
  }

  /** The view stopped: load after the delay, unless it moves again first. */
  settled(): void {
    this.moved();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.now();
    }, this.#delayMs);
  }

  /** Load at once (opening the project, after a conflict). */
  async now(): Promise<void> {
    this.#running?.abort();
    const ctl = new AbortController();
    this.#running = ctl;
    try {
      await this.#load(ctl.signal);
    } finally {
      if (this.#running === ctl) this.#running = null;
    }
  }

  dispose(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#running?.abort();
    this.#running = null;
  }
}

export interface ZoomState {
  /** A view animation (wheel zoom, Zoom to data) is running. */
  readonly animating: boolean;
  /** A gesture (drag, pinch) is in progress. */
  readonly interacting: boolean;
  readonly resolution: number;
  /** Where an animation ends, when it changes the resolution. */
  readonly nextResolution: number | undefined;
  /** Resolution when the current gesture started. */
  readonly gestureStartResolution: number | undefined;
}

/**
 * Whether tiles of zoom level `z` may be requested now (spec R): not while a zoom is in progress,
 * except those of the level the zoom ends on. Pans load at once.
 */
export function mayRequestTiles(s: ZoomState, z: number, zForResolution: (res: number) => number): boolean {
  if (s.animating && s.nextResolution !== undefined && s.nextResolution !== s.resolution) {
    return z === zForResolution(s.nextResolution);
  }
  // A pinch: the final level is not known until the fingers lift.
  if (s.interacting && s.gestureStartResolution !== undefined && s.gestureStartResolution !== s.resolution) return false;
  return true;
}
