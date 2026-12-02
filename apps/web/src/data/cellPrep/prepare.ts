// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { PrepDataError, type PreparedCell, compareOutputs, readPrepared } from './format.ts';
import { prepareJs } from './prepareJs.ts';

/**
 * EXPERIMENT (2026-11-30): prepares a cell in the cell worker — with the Rust module
 * (/cellprep.wasm, built by `.\wcad.ps1 build-wasm`) when asked for and available, otherwise with
 * the JavaScript twin. The module's first cell is checked against the twin; on any disagreement
 * or failure the twin is used from then on.
 */

export type PrepEngine = 'js' | 'wasm';

export interface PrepOptions {
  readonly tolerance: number;
  readonly rings: boolean;
  readonly engine: PrepEngine;
}

interface CellPrepExports {
  readonly memory: WebAssembly.Memory;
  cp_alloc(len: number): number;
  cp_free(ptr: number, len: number): void;
  cp_prepare(ptr: number, len: number, tolerance: number, rings: number): number;
  cp_out_ptr(): number;
  cp_out_free(): void;
}

let module: Promise<CellPrepExports | null> | null = null;
let checked = false;
let disabled = false;

/** Loads the module once; null when it is not there (not built) or does not start. */
export function loadWasm(url = '/cellprep.wasm', fetchBytes: (u: string) => Promise<ArrayBuffer | null> = fetchWasm): Promise<CellPrepExports | null> {
  module ??= (async () => {
    try {
      const bytes = await fetchBytes(url);
      if (!bytes) {
        console.warn('[wcad] cellprep.wasm not found (run .\\wcad.ps1 build-wasm): using the JavaScript twin');
        return null;
      }
      const { instance } = await WebAssembly.instantiate(bytes, {});
      return instance.exports as unknown as CellPrepExports;
    } catch (err) {
      console.warn('[wcad] cellprep.wasm did not start: using the JavaScript twin', err);
      return null;
    }
  })();
  return module;
}

async function fetchWasm(url: string): Promise<ArrayBuffer | null> {
  const res = await fetch(new URL(url, self.location.origin).href);
  if (!res.ok) return null;
  const bytes = await res.arrayBuffer();
  // Vite answers unknown paths with index.html: not a module.
  const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  return head[0] === 0 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d ? bytes : null;
}

/** Runs the module on `input`; the output is a view into its memory, valid until cp_out_free. */
export function runWasm<T>(ex: CellPrepExports, input: Uint8Array, tolerance: number, rings: boolean, read: (out: Uint8Array) => T): T {
  const p = ex.cp_alloc(input.length);
  try {
    new Uint8Array(ex.memory.buffer, p, input.length).set(input);
    const n = ex.cp_prepare(p, input.length, tolerance, rings ? 1 : 0);
    // Read the memory only now: preparing may have grown it (a new buffer).
    return read(new Uint8Array(ex.memory.buffer, ex.cp_out_ptr(), n));
  } finally {
    ex.cp_free(p, input.length);
    ex.cp_out_free();
  }
}

export async function prepareCell(input: Uint8Array, opts: PrepOptions): Promise<PreparedCell> {
  const t0 = performance.now();
  if (opts.engine === 'wasm' && !disabled) {
    const ex = await loadWasm();
    if (ex) {
      try {
        const t1 = performance.now();
        return runWasm(ex, input, opts.tolerance, opts.rings, (out) => {
          const objects = new DataView(out.buffer, out.byteOffset, out.byteLength).getUint32(8, true);
          if (!checked && objects > 0) {
            checked = true;
            const diff = compareOutputs(out, prepareJs(input, opts.tolerance, opts.rings));
            if (diff) {
              disabled = true;
              console.warn(`[wcad] cellprep.wasm disagrees with the JavaScript twin (${diff}): using the twin`);
              throw new Error('disagrees');
            }
            console.info('[wcad] cellprep.wasm checked against the JavaScript twin: same result');
          }
          return readPrepared(out, input, { tolerance: opts.tolerance, rings: opts.rings, engine: 'wasm', t0: t1 });
        });
      } catch (err) {
        if (err instanceof PrepDataError) throw err; // bad data: the twin would say the same
        if (!disabled) {
          disabled = true;
          console.warn('[wcad] cellprep.wasm failed: using the JavaScript twin', err);
        }
      }
    }
  }
  return readPrepared(prepareJs(input, opts.tolerance, opts.rings), input, { tolerance: opts.tolerance, rings: opts.rings, engine: 'js', t0 });
}
