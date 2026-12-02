// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { HEADER_BYTES, SECTIONS } from './format.ts';

/**
 * EXPERIMENT (2026-11-30): the JavaScript twin of apps/web/wasm/cellprep/src/lib.rs. Same input
 * (WCE1), same rules, same output bytes (WCP1, format.ts) — the worker checks the Rust module
 * against it and uses it when the module is missing or disagrees. Keep the two in step.
 */

const TAU = 2 * Math.PI;
const PARAM_KEYS = 13;
const CUSTOM_KEY = 255;
const MAX_SEGMENTS = 4096;

class Grow<T extends Uint8Array | Uint32Array | Float64Array> {
  a: T;
  n = 0;
  readonly #make: (n: number) => T;
  constructor(make: (n: number) => T, cap = 256) {
    this.#make = make;
    this.a = make(cap);
  }
  push(v: number): void {
    if (this.n === this.a.length) this.#grow(this.n + 1);
    this.a[this.n++] = v;
  }
  reserve(extra: number): void {
    if (this.n + extra > this.a.length) this.#grow(this.n + extra);
  }
  #grow(min: number): void {
    const next = this.#make(Math.max(min, this.a.length * 2));
    next.set(this.a.subarray(0, this.n) as never);
    this.a = next;
  }
  view(): T {
    return this.a.subarray(0, this.n) as T;
  }
}

const u8s = () => new Grow((n) => new Uint8Array(n));
const u32s = () => new Grow((n) => new Uint32Array(n));
const f64s = () => new Grow((n) => new Float64Array(n));

export class PrepError extends Error {
  constructor(readonly code: number) {
    super(`prepare error ${code}`);
  }
}

function sweepAngle(start: number, end: number, ccw: boolean): number {
  let d = (end - start) % TAU;
  if (ccw) {
    if (d <= 0) d += TAU;
  } else if (d >= 0) d -= TAU;
  return d;
}

function segmentCount(r: number, sweep: number, tol: number): number {
  const s = Math.abs(sweep);
  if (tol >= r) return Math.max(1, Math.ceil(s / (Math.PI / 2)));
  return Math.min(MAX_SEGMENTS, Math.max(1, Math.ceil(s / (2 * Math.acos(1 - tol / r)))));
}

function tessellateArc(d: Grow<Float64Array>, cx: number, cy: number, r: number, start: number, end: number, ccw: boolean, tol: number): boolean {
  const ok = Number.isFinite(r) && r > 0 && Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(cx) && Number.isFinite(cy);
  if (!ok || !(tol > 0)) return false;
  const sweep = sweepAngle(start, end, ccw);
  const n = segmentCount(r, sweep, tol);
  d.reserve((n + 1) * 2);
  d.push(cx + r * Math.cos(start));
  d.push(cy + r * Math.sin(start));
  for (let i = 1; i < n; i++) {
    const a = start + (sweep * i) / n;
    d.push(cx + r * Math.cos(a));
    d.push(cy + r * Math.sin(a));
  }
  d.push(cx + r * Math.cos(end));
  d.push(cy + r * Math.sin(end));
  return true;
}

function circleSegments(r: number, tol: number): number {
  if (!(r > 0) || !(tol > 0) || tol >= r) return 16;
  return Math.min(720, Math.max(16, Math.ceil(Math.PI / Math.acos(1 - tol / r))));
}

function circleRing(d: Grow<Float64Array>, cx: number, cy: number, r: number, tol: number): void {
  const sides = circleSegments(r, tol);
  d.reserve((sides + 1) * 2);
  for (let i = 0; i <= sides; i++) {
    const a = ((i % sides) * 2 * Math.PI) / sides;
    d.push(cx + r * Math.cos(a));
    d.push(cy + r * Math.sin(a));
  }
}

/** WCE1 → WCP1 (or an error output, like the Rust module). */
export function prepareJs(b: Uint8Array, tolerance: number, rings: boolean): Uint8Array {
  try {
    return prepare(b, tolerance, rings);
  } catch (err) {
    if (!(err instanceof PrepError)) throw err;
    const out = new Uint8Array(HEADER_BYTES);
    out.set([0x57, 0x43, 0x50, 0x31]);
    new DataView(out.buffer).setUint32(4, err.code, true);
    return out;
  }
}

function prepare(b: Uint8Array, tolerance: number, rings: boolean): Uint8Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 0;
  const need = (n: number) => {
    if (o + n > b.length) throw new PrepError(2);
  };
  const u8 = () => {
    need(1);
    return b[o++]!;
  };
  const u32 = () => {
    need(4);
    const v = dv.getUint32(o, true);
    o += 4;
    return v;
  };
  const f64 = () => {
    need(8);
    const v = dv.getFloat64(o, true);
    o += 8;
    return v;
  };
  const str = (): [number, number] => {
    need(2);
    const len = dv.getUint16(o, true);
    o += 2;
    need(len);
    const at = o;
    o += len;
    return [at, len];
  };

  need(9);
  if (b[0] !== 0x57 || b[1] !== 0x43 || b[2] !== 0x45 || b[3] !== 0x31) throw new PrepError(1);
  o = 4;
  const truncated = u8() & 1;
  const count = u32();
  const [crsOff, crsLen] = str();

  const kinds = u8s(), flagsCol = u8s(), versions = u32s(), bbox = f64s();
  const exactStart = u32s(), exact = f64s(), dispStart = u32s(), disp = f64s();
  const paramStart = u32s(), paramKey = u8s(), paramVal = f64s();
  const strRefs = u32s(), textRefs = u32s(), blockRefs = u32s(), transforms = f64s(), customRefs = u32s();
  exactStart.push(0);
  dispStart.push(0);
  paramStart.push(0);

  const params = new Float64Array(PARAM_KEYS);
  for (let n = 0; n < count; n++) {
    const [idOff, idLen] = str();
    const [layerOff, layerLen] = str();
    const kind = u8();
    const flags = u8();
    kinds.push(kind);
    flagsCol.push(flags);
    versions.push(u32());
    strRefs.push(idOff);
    strRefs.push(idLen);
    strRefs.push(layerOff);
    strRefs.push(layerLen);
    for (let k = 0; k < 4; k++) bbox.push(f64());
    const nCoords = u32();
    const dim = flags & 1 ? 3 : 2;
    need(nCoords * dim * 8);
    exact.reserve(nCoords * dim);
    const xyStart = o;
    for (let k = 0; k < nCoords * dim; k++) exact.push(f64());
    exactStart.push(exact.n);

    params.fill(NaN);
    let hasParams = false;
    if (flags & 2) {
      const np = u8();
      for (let k = 0; k < np; k++) {
        const key = u8();
        if (key === CUSTOM_KEY) {
          const [off, len] = str();
          customRefs.push(off);
          customRefs.push(len);
        } else if (key >= PARAM_KEYS) throw new PrepError(3);
        const v = f64();
        paramKey.push(key);
        paramVal.push(v);
        if (key < PARAM_KEYS) {
          params[key] = v;
          hasParams = true;
        }
      }
    }
    paramStart.push(paramKey.n);
    if (flags & 4) {
      const [off, len] = str();
      textRefs.push(n);
      textRefs.push(off);
      textRefs.push(len);
    }
    if (flags & 8) {
      const [off, len] = str();
      blockRefs.push(n);
      blockRefs.push(off);
      blockRefs.push(len);
      for (let k = 0; k < 6; k++) transforms.push(f64());
    }

    // The stored x, y of each vertex (read again from the input).
    const pushXY = (max: number) => {
      const m = Math.min(nCoords, max);
      disp.reserve(m * 2);
      for (let k = 0; k < m; k++) {
        disp.push(dv.getFloat64(xyStart + k * dim * 8, true));
        disp.push(dv.getFloat64(xyStart + k * dim * 8 + 8, true));
      }
    };
    const [cx, cy, r, sa, ea, ccw] = [params[0]!, params[1]!, params[2]!, params[3]!, params[4]!, params[5]!];
    if (kind === 5 && hasParams && !Number.isNaN(cx) && !Number.isNaN(r) && !Number.isNaN(sa) && !Number.isNaN(ea)) {
      if (!tessellateArc(disp, cx, cy, r, sa, ea, ccw === 1, tolerance)) pushXY(nCoords);
    } else if (kind === 6 && hasParams && !Number.isNaN(cx) && !Number.isNaN(r)) {
      if (rings) circleRing(disp, cx, cy, r, tolerance);
    } else if (kind === 1) {
      pushXY(1);
    } else if (kind >= 2 && kind <= 6) {
      pushXY(nCoords);
    }
    dispStart.push(disp.n);
  }
  if (o !== b.length) throw new PrepError(4);

  const cols = [
    kinds, flagsCol, versions, bbox, exactStart, exact, dispStart, disp,
    paramStart, paramKey, paramVal, strRefs, textRefs, blockRefs, transforms, customRefs,
  ].map((g) => g.view());
  let size = HEADER_BYTES;
  for (const c of cols) size += 4 + c.byteLength;
  const out = new Uint8Array(size);
  const ov = new DataView(out.buffer);
  out.set([0x57, 0x43, 0x50, 0x31]);
  ov.setUint32(4, 0, true);
  ov.setUint32(8, count, true);
  ov.setUint32(12, truncated, true);
  ov.setUint32(16, crsOff, true);
  ov.setUint32(20, crsLen, true);
  let at = HEADER_BYTES;
  for (let s = 0; s < SECTIONS.length; s++) {
    const c = cols[s]!;
    ov.setUint32(at, c.byteLength, true);
    at += 4;
    // Typed arrays are in platform order, which is little-endian on every browser platform.
    out.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), at);
    at += c.byteLength;
  }
  return out;
}
