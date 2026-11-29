// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * DOM-free rules of the adaptive upload (knowledge/import-into-project-spec.md §5.2): which byte
 * ranges still have to be sent, how big the next part is, and how fast it is going.
 *
 * Why adaptive: in some browser setups large request bodies stall while small ones pass (seen
 * with Brave on Windows: 8 MB parts never arrived, an 824 KB one did). Parts therefore start at
 * 1 MB, grow towards the server's limit while they arrive quickly, and shrink when one stalls.
 */

export interface Range {
  readonly offset: number;
  readonly length: number;
}

export const START_PART_BYTES = 1024 * 1024;
export const MIN_PART_BYTES = 256 * 1024;
/** A part that arrived this fast lets the next ones be twice as big. */
export const FAST_PART_MS = 2000;

/** The byte ranges of a `size`-byte file not covered by `parts` (which may overlap). */
export function missingRanges(parts: ReadonlyArray<readonly [number, number] | Range>, size: number): Range[] {
  const sorted = parts
    .map((p) => (Array.isArray(p) ? { offset: p[0], length: p[1] } : (p as Range)))
    .sort((a, b) => a.offset - b.offset);
  const out: Range[] = [];
  let pos = 0;
  for (const p of sorted) {
    if (p.offset > pos) out.push({ offset: pos, length: Math.min(p.offset, size) - pos });
    pos = Math.max(pos, p.offset + p.length);
    if (pos >= size) break;
  }
  if (pos < size) out.push({ offset: pos, length: size - pos });
  return out;
}

/**
 * Hands out the next part to send, at the current part size, and adapts that size. A part given
 * back (stalled, failed) is sent again first — possibly split into smaller parts.
 */
export class PartScheduler {
  #queue: Range[];
  #size: number;
  readonly #min: number;
  readonly #max: number;

  constructor(missing: readonly Range[], opts: { start?: number; min?: number; max: number }) {
    this.#queue = missing.filter((r) => r.length > 0).map((r) => ({ ...r }));
    this.#max = opts.max;
    this.#min = Math.min(opts.min ?? MIN_PART_BYTES, opts.max);
    this.#size = Math.min(opts.start ?? START_PART_BYTES, opts.max);
  }

  get partSize(): number {
    return this.#size;
  }

  get remainingBytes(): number {
    return this.#queue.reduce((n, r) => n + r.length, 0);
  }

  /** The next part, or null when nothing is left to hand out. */
  next(): Range | null {
    const head = this.#queue[0];
    if (!head) return null;
    const length = Math.min(this.#size, head.length);
    const part = { offset: head.offset, length };
    if (length === head.length) this.#queue.shift();
    else this.#queue[0] = { offset: head.offset + length, length: head.length - length };
    return part;
  }

  /** A part that must be sent again; it goes first. */
  giveBack(part: Range): void {
    this.#queue.unshift(part);
  }

  /** A part arrived in `ms`: quick full-size parts let the size grow. */
  succeeded(part: Range, ms: number): void {
    if (part.length >= this.#size && ms < FAST_PART_MS) this.#size = Math.min(this.#max, this.#size * 2);
  }

  /** A part stalled or failed: smaller parts from now on. Returns false when already smallest. */
  stalled(): boolean {
    if (this.#size <= this.#min) return false;
    this.#size = Math.max(this.#min, Math.floor(this.#size / 2));
    return true;
  }
}

/** Speed over the last few seconds; null until there is at least a second of data. */
export class SpeedMeter {
  readonly #samples: Array<{ at: number; bytes: number }> = [];
  readonly #windowMs: number;

  constructor(windowMs = 5000) {
    this.#windowMs = windowMs;
  }

  /** `total` = bytes sent so far (including parts still in flight), at time `at` (ms). */
  add(at: number, total: number): void {
    this.#samples.push({ at, bytes: total });
    while (this.#samples.length > 2 && at - this.#samples[1]!.at > this.#windowMs) this.#samples.shift();
  }

  bytesPerSecond(): number | null {
    const first = this.#samples[0];
    const last = this.#samples[this.#samples.length - 1];
    if (!first || !last || last.at - first.at < 1000) return null;
    return Math.max(0, ((last.bytes - first.bytes) * 1000) / (last.at - first.at));
  }
}

/** Seconds left at the current speed, or null when the speed is not known yet. */
export function secondsLeft(remainingBytes: number, bytesPerSecond: number | null): number | null {
  if (bytesPerSecond === null || bytesPerSecond <= 0) return null;
  return remainingBytes / bytesPerSecond;
}
