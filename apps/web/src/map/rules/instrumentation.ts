// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * Client-side performance instrumentation.
 *
 * Exists so the budgets in the architecture document are measured rather than asserted: 60 fps
 * sustained, hover to highlight under 16 ms, client heap under 1.5 GB at 10M objects. The
 * automated performance tests read exactly these counters, so what CI checks and what a
 * developer sees in the status bar cannot drift apart.
 */

export interface PerfSnapshot {
  readonly fps: number;
  readonly minFps: number;
  readonly frameMs: number;
  readonly tileLoadCount: number;
  readonly tileLoadP95Ms: number;
  readonly tileErrorCount: number;
  /** The most recent tile failure, human-readable, or null. */
  readonly lastTileError: string | null;
  readonly heapMb: number | null;
  readonly hitTestP95Ms: number;
  /** Slowest 5 % of recent frames, in ms (performance spec Q). */
  readonly frameP95Ms: number;
  /** Requests by kind and outcome (spec Q): what was asked, cancelled, served from a cache or skipped. */
  readonly requests: Readonly<Record<RequestKind, RequestCounts>>;
}

export type RequestKind = 'tile' | 'cell';
export interface RequestCounts {
  started: number;
  cancelled: number;
  /** Answered by the browser's cache or local storage, no server work. */
  cached: number;
  /** Not requested at all (tile inside loaded cells, in-between zoom level). */
  skipped: number;
}

interface MemoryInfo {
  usedJSHeapSize: number;
}

export class PerfMonitor {
  #frames = 0;
  #fps = 0;
  #minFps = Number.POSITIVE_INFINITY;
  #lastFrame = 0;
  #frameMs = 0;
  #windowStart = 0;
  #raf: number | null = null;

  readonly #tileTimes: number[] = [];
  readonly #hitTestTimes: number[] = [];
  readonly #frameTimes: number[] = [];
  readonly #requests: Record<RequestKind, RequestCounts> = { tile: emptyCounts(), cell: emptyCounts() };
  #tileErrors = 0;
  #lastTileError: string | null = null;

  start(): void {
    if (this.#raf !== null) return;
    this.#windowStart = performance.now();
    this.#lastFrame = this.#windowStart;

    const tick = (now: number) => {
      this.#frameMs = now - this.#lastFrame;
      // Only while the tab is drawing: a background tab's gaps are not slow frames.
      if (document.visibilityState === 'visible' && this.#frameMs < 1000) push(this.#frameTimes, this.#frameMs);
      this.#lastFrame = now;
      this.#frames++;

      const elapsed = now - this.#windowStart;
      if (elapsed >= 1000) {
        this.#fps = (this.#frames * 1000) / elapsed;
        // Ignore the first window: startup is not representative of steady-state rendering.
        if (this.#minFps !== Number.POSITIVE_INFINITY || this.#fps > 0) {
          this.#minFps = Math.min(this.#minFps, this.#fps);
        }
        this.#frames = 0;
        this.#windowStart = now;
      }
      this.#raf = requestAnimationFrame(tick);
    };
    this.#raf = requestAnimationFrame(tick);
  }

  stop(): void {
    if (this.#raf !== null) cancelAnimationFrame(this.#raf);
    this.#raf = null;
  }

  recordTileLoad(ms: number): void {
    push(this.#tileTimes, ms);
  }

  /** Counts one request outcome (spec Q). */
  countRequest(kind: RequestKind, outcome: keyof RequestCounts, n = 1): void {
    this.#requests[kind][outcome] += n;
  }

  recordTileError(detail?: string): void {
    this.#tileErrors++;
    if (detail) this.#lastTileError = detail;
  }

  /** Wraps a hit test so the 16 ms interaction budget is measured on real user input. */
  measureHitTest<T>(fn: () => T): T {
    const t0 = performance.now();
    try {
      return fn();
    } finally {
      push(this.#hitTestTimes, performance.now() - t0);
    }
  }

  snapshot(): PerfSnapshot {
    const memory = (performance as unknown as { memory?: MemoryInfo }).memory;
    return {
      fps: round(this.#fps),
      minFps: this.#minFps === Number.POSITIVE_INFINITY ? 0 : round(this.#minFps),
      frameMs: round(this.#frameMs),
      tileLoadCount: this.#tileTimes.length,
      tileLoadP95Ms: round(percentile(this.#tileTimes, 0.95)),
      tileErrorCount: this.#tileErrors,
      lastTileError: this.#lastTileError,
      heapMb: memory ? round(memory.usedJSHeapSize / 1024 / 1024) : null,
      hitTestP95Ms: round(percentile(this.#hitTestTimes, 0.95)),
      frameP95Ms: round(percentile(this.#frameTimes, 0.95)),
      requests: { tile: { ...this.#requests.tile }, cell: { ...this.#requests.cell } },
    };
  }

  reset(): void {
    this.#tileTimes.length = 0;
    this.#hitTestTimes.length = 0;
    this.#frameTimes.length = 0;
    this.#requests.tile = emptyCounts();
    this.#requests.cell = emptyCounts();
    this.#tileErrors = 0;
    this.#lastTileError = null;
    this.#minFps = Number.POSITIVE_INFINITY;
  }
}

const SAMPLE_LIMIT = 500;

function emptyCounts(): RequestCounts {
  return { started: 0, cancelled: 0, cached: 0, skipped: 0 };
}

function push(arr: number[], value: number): void {
  arr.push(value);
  if (arr.length > SAMPLE_LIMIT) arr.shift();
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index]!;
}

function round(v: number): number {
  return Math.round(v * 10) / 10;
}
