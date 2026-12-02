// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * EXPERIMENT (2026-11-30): the prepared-cell format "WCP1" written by the Rust module
 * (apps/web/wasm/cellprep) and by its JavaScript twin (prepareJs.ts), and the PreparedCell read
 * from it: flat typed arrays that move to the main thread without copying (transfer), plus the
 * strings. Layout (little-endian):
 *
 *   header   'WCP1' | u32 status | u32 count | u32 truncated | u32 crsOff | u32 crsLen
 *   16 sections, each u32 byteLength | bytes, in SECTIONS order
 *
 * Offsets in strRefs, textRefs, blockRefs and customRefs point into the input (WCE1) bytes.
 */

export const SECTIONS = [
  'kinds', // u8[N]
  'flags', // u8[N]
  'versions', // u32[N]
  'bbox', // f64[4N]
  'exactStart', // u32[N+1], in numbers
  'exact', // f64[], 2 or 3 per vertex (flags bit0)
  'dispStart', // u32[N+1]
  'disp', // f64[], xy pairs to draw
  'paramStart', // u32[N+1]
  'paramKey', // u8[]
  'paramVal', // f64[]
  'strRefs', // u32[4N]: idOff, idLen, layerOff, layerLen
  'textRefs', // u32[3 per text]: index, off, len
  'blockRefs', // u32[3 per reference]: index, off, len
  'transforms', // f64[6 per reference]
  'customRefs', // u32[2 per custom param name]: off, len
] as const;

export const DISP_SECTION = SECTIONS.indexOf('disp');
export const HEADER_BYTES = 24;

export const PREP_ERRORS: Readonly<Record<number, string>> = {
  1: 'Not wCAD element data (bad magic)',
  2: 'Element data is truncated',
  3: 'Unknown param key',
  4: 'Unexpected bytes after element data',
};

/** The cell's data is not valid (the same error decodeElements gives). */
export class PrepDataError extends Error {}

export interface PreparedCell {
  readonly count: number;
  readonly truncated: boolean;
  readonly crs: string;
  /** What the display coordinates were made for. */
  readonly tolerance: number;
  readonly rings: boolean;
  readonly engine: 'wasm' | 'js';
  /** Time to prepare and read, in the worker. */
  readonly prepareMs: number;
  readonly kinds: Uint8Array;
  readonly flags: Uint8Array;
  readonly versions: Uint32Array;
  readonly bbox: Float64Array;
  readonly exactStart: Uint32Array;
  readonly exact: Float64Array;
  readonly dispStart: Uint32Array;
  readonly disp: Float64Array;
  readonly paramStart: Uint32Array;
  readonly paramKey: Uint8Array;
  readonly paramVal: Float64Array;
  readonly ids: string[];
  readonly layers: string[];
  readonly textIdx: Uint32Array;
  readonly texts: string[];
  readonly blockIdx: Uint32Array;
  readonly blockIds: string[];
  readonly transforms: Float64Array;
  /** Names of params with key 255, in the order they occur. */
  readonly customNames: string[];
}

/** The section boundaries of an output: [start, end) byte offsets per section. */
export function sectionBounds(out: Uint8Array): Array<[number, number]> {
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const bounds: Array<[number, number]> = [];
  let o = HEADER_BYTES;
  for (let s = 0; s < SECTIONS.length; s++) {
    if (o + 4 > out.length) throw new Error('Prepared cell is truncated');
    const len = dv.getUint32(o, true);
    o += 4;
    if (o + len > out.length) throw new Error('Prepared cell is truncated');
    bounds.push([o, o + len]);
    o += len;
  }
  return bounds;
}

const decoder = new TextDecoder();

/** UTF-8 → string; short ASCII strings (ids, layer names) without TextDecoder. */
export function utf8(bytes: Uint8Array, off: number, len: number): string {
  if (len <= 64) {
    let ascii = true;
    for (let i = off; i < off + len; i++) {
      if (bytes[i]! >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) return String.fromCharCode.apply(null, bytes.subarray(off, off + len) as unknown as number[]);
  }
  return decoder.decode(bytes.subarray(off, off + len));
}

/** Reads an output into a PreparedCell; `input` is the WCE1 data the strings point into. */
export function readPrepared(
  out: Uint8Array,
  input: Uint8Array,
  meta: { tolerance: number; rings: boolean; engine: 'wasm' | 'js'; t0: number },
): PreparedCell {
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  if (out.length < HEADER_BYTES || out[0] !== 0x57 || out[1] !== 0x43 || out[2] !== 0x50 || out[3] !== 0x31) {
    throw new Error('Not a prepared cell');
  }
  const status = dv.getUint32(4, true);
  if (status !== 0) throw new PrepDataError(PREP_ERRORS[status] ?? `Cell preparation failed (${status})`);
  const count = dv.getUint32(8, true);
  const truncated = dv.getUint32(12, true) === 1;
  const crs = utf8(input, dv.getUint32(16, true), dv.getUint32(20, true));
  const b = sectionBounds(out);
  // A copy per section: aligned, and its own buffer to transfer.
  const raw = (s: number) => out.slice(b[s]![0], b[s]![1]).buffer;
  const u8 = (s: number) => new Uint8Array(raw(s));
  const u32 = (s: number) => new Uint32Array(raw(s));
  const f64 = (s: number) => new Float64Array(raw(s));

  const strRefs = u32(11);
  const ids = new Array<string>(count);
  const layers = new Array<string>(count);
  // Layer names repeat: decode each distinct byte sequence once.
  const layerCache = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    ids[i] = utf8(input, strRefs[i * 4]!, strRefs[i * 4 + 1]!);
    const lo = strRefs[i * 4 + 2]!;
    const ll = strRefs[i * 4 + 3]!;
    const raw = ll <= 64 ? String.fromCharCode.apply(null, input.subarray(lo, lo + ll) as unknown as number[]) : null;
    let name = raw === null ? undefined : layerCache.get(raw);
    if (name === undefined) {
      name = utf8(input, lo, ll);
      if (raw !== null) layerCache.set(raw, name);
    }
    layers[i] = name;
  }
  const triples = (refs: Uint32Array) => {
    const idx = new Uint32Array(refs.length / 3);
    const strs = new Array<string>(idx.length);
    for (let k = 0; k < idx.length; k++) {
      idx[k] = refs[k * 3]!;
      strs[k] = utf8(input, refs[k * 3 + 1]!, refs[k * 3 + 2]!);
    }
    return { idx, strs };
  };
  const texts = triples(u32(12));
  const blocks = triples(u32(13));
  const custom = u32(15);
  const customNames: string[] = [];
  for (let k = 0; k < custom.length; k += 2) customNames.push(utf8(input, custom[k]!, custom[k + 1]!));

  return {
    count,
    truncated,
    crs,
    tolerance: meta.tolerance,
    rings: meta.rings,
    engine: meta.engine,
    prepareMs: performance.now() - meta.t0,
    kinds: u8(0),
    flags: u8(1),
    versions: u32(2),
    bbox: f64(3),
    exactStart: u32(4),
    exact: f64(5),
    dispStart: u32(6),
    disp: f64(7),
    paramStart: u32(8),
    paramKey: u8(9),
    paramVal: f64(10),
    ids,
    layers,
    textIdx: texts.idx,
    texts: texts.strs,
    blockIdx: blocks.idx,
    blockIds: blocks.strs,
    transforms: f64(14),
    customNames,
  };
}

/** The buffers to transfer with postMessage. */
export function transferables(p: PreparedCell): ArrayBuffer[] {
  return [
    p.kinds, p.flags, p.versions, p.bbox, p.exactStart, p.exact, p.dispStart, p.disp,
    p.paramStart, p.paramKey, p.paramVal, p.textIdx, p.blockIdx, p.transforms,
  ].map((a) => a.buffer as ArrayBuffer);
}

/**
 * Whether two outputs agree: every section byte for byte, except the display coordinates, which
 * may differ in the last bits (Rust's and the browser's sin/cos). Null when they agree, else what
 * differs.
 */
export function compareOutputs(a: Uint8Array, b: Uint8Array): string | null {
  for (let i = 0; i < HEADER_BYTES; i++) if (a[i] !== b[i]) return `header byte ${i}`;
  const ba = sectionBounds(a);
  const bb = sectionBounds(b);
  for (let s = 0; s < SECTIONS.length; s++) {
    const [a0, a1] = ba[s]!;
    const [b0, b1] = bb[s]!;
    if (a1 - a0 !== b1 - b0) return `${SECTIONS[s]}: length ${a1 - a0} vs ${b1 - b0}`;
    if (s === DISP_SECTION) {
      const x = new Float64Array(a.slice(a0, a1).buffer);
      const y = new Float64Array(b.slice(b0, b1).buffer);
      for (let i = 0; i < x.length; i++) {
        if (!(Math.abs(x[i]! - y[i]!) <= 1e-9 * Math.max(1, Math.abs(x[i]!)))) return `disp[${i}]: ${x[i]} vs ${y[i]}`;
      }
      continue;
    }
    for (let i = 0; i < a1 - a0; i++) if (a[a0 + i] !== b[b0 + i]) return `${SECTIONS[s]}: byte ${i}`;
  }
  return null;
}
