// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import type { ElementRecord } from './GeometryStore.ts';
import { codeToKind, kindToCode } from './kinds.ts';

/**
 * Binary wire format for the working copy (knowledge/performance-and-sync-spec.md, items I and G).
 *
 * JSON spends most of its time turning float64 coordinates into decimal text and back. This
 * format carries them as raw IEEE-754 doubles — bit-exact (guardrail G2) and about half the size —
 * and is decoded in a Web Worker so the main thread never parses a large response.
 *
 * Layout, little-endian, version 1:
 *
 *   header   'WCE1' | u8 flags (bit0 truncated) | u32 count | str crs
 *   element  str id | str layerId | u8 kind | u8 flags (bit0 z, bit1 params, bit2 text) | u32 version
 *            | f64×4 bbox | u32 nCoords | f64×(2|3)×nCoords
 *            | [u8 nParams | nParams × (u8 key | [str name when key=255] | f64 value)]
 *            | [str text]   (text-spec §6; data without bit2 reads as before)
 *            | [str blockId | f64×6 transform]   (bit3: a block reference, block-management spec §4)
 *   str      u16 byteLength | UTF-8 bytes
 */

export const ELEMENTS_MEDIA_TYPE = 'application/vnd.wcad.elements';

/** Most objects an area may hold for the working copy to load (performance spec H). */
export const WORKING_SET_LIMIT = 20_000;

const MAGIC = [0x57, 0x43, 0x45, 0x31]; // 'WCE1'
// New keys only ever go at the end: the index is what travels.
const PARAM_KEYS = ['cx', 'cy', 'r', 'startAngle', 'endAngle', 'ccw', 'rx', 'ry', 'rotation', 'height', 'widthFactor', 'halign', 'valign'] as const;

/** Version of the element format, part of cell addresses so cached cells of an older one are not reused. */
export const ELEMENTS_FORMAT_VERSION = 3;
const CUSTOM_KEY = 255;

export interface ElementBatch {
  readonly truncated: boolean;
  readonly elements: readonly ElementRecord[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeElements(batch: ElementBatch): Uint8Array {
  const crs = batch.elements[0]?.crs ?? '';
  const parts: Uint8Array[] = [];
  let size = 0;
  const out = (b: Uint8Array) => {
    parts.push(b);
    size += b.length;
  };
  const str = (s: string) => {
    const bytes = encoder.encode(s);
    if (bytes.length > 0xffff) throw new Error('String too long for the element wire format');
    const head = new Uint8Array(2);
    new DataView(head.buffer).setUint16(0, bytes.length, true);
    out(head);
    out(bytes);
  };

  const header = new Uint8Array(9);
  header.set(MAGIC, 0);
  header[4] = batch.truncated ? 1 : 0;
  new DataView(header.buffer).setUint32(5, batch.elements.length, true);
  out(header);
  str(crs);

  for (const el of batch.elements) {
    str(el.id);
    str(el.layerId);
    const hasZ = el.coords.length > 0 && el.coords.every((c) => c.length >= 3);
    const params = el.params ? Object.entries(el.params).filter(([, v]) => typeof v === 'number') : [];
    const dim = hasZ ? 3 : 2;

    const fixed = new Uint8Array(1 + 1 + 4 + 32 + 4 + el.coords.length * dim * 8);
    const dv = new DataView(fixed.buffer);
    let o = 0;
    dv.setUint8(o, kindToCode(el.kind));
    o += 1;
    const hasText = typeof el.text === 'string';
    const isRef = typeof el.blockId === 'string' && el.transform?.length === 6;
    dv.setUint8(o, (hasZ ? 1 : 0) | (params.length > 0 ? 2 : 0) | (hasText ? 4 : 0) | (isRef ? 8 : 0));
    o += 1;
    dv.setUint32(o, el.version, true);
    o += 4;
    for (const v of el.bbox) {
      dv.setFloat64(o, v, true);
      o += 8;
    }
    dv.setUint32(o, el.coords.length, true);
    o += 4;
    for (const c of el.coords) {
      for (let i = 0; i < dim; i++) {
        dv.setFloat64(o, c[i]!, true);
        o += 8;
      }
    }
    out(fixed);

    if (params.length > 0) {
      if (params.length > 255) throw new Error('Too many params for the element wire format');
      out(Uint8Array.of(params.length));
      for (const [key, value] of params) {
        const index = (PARAM_KEYS as readonly string[]).indexOf(key);
        out(Uint8Array.of(index >= 0 ? index : CUSTOM_KEY));
        if (index < 0) str(key);
        const f = new Uint8Array(8);
        new DataView(f.buffer).setFloat64(0, value, true);
        out(f);
      }
    }
    if (typeof el.text === 'string') str(el.text);
    if (typeof el.blockId === 'string' && el.transform?.length === 6) {
      str(el.blockId);
      const t = new Uint8Array(48);
      const tv = new DataView(t.buffer);
      el.transform.forEach((v, i) => tv.setFloat64(i * 8, v, true));
      out(t);
    }
  }

  const result = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    result.set(p, at);
    at += p.length;
  }
  return result;
}

export function decodeElements(input: ArrayBuffer | Uint8Array): ElementBatch {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 0;
  const need = (n: number) => {
    if (o + n > bytes.length) throw new Error('Element data is truncated');
  };
  const str = (): string => {
    need(2);
    const len = dv.getUint16(o, true);
    o += 2;
    need(len);
    const s = decoder.decode(bytes.subarray(o, o + len));
    o += len;
    return s;
  };
  const f64 = (): number => {
    need(8);
    const v = dv.getFloat64(o, true);
    o += 8;
    return v;
  };

  need(9);
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== MAGIC[i]) throw new Error('Not wCAD element data (bad magic)');
  }
  const truncated = (bytes[4]! & 1) === 1;
  const count = dv.getUint32(5, true);
  o = 9;
  const crs = str();

  const elements: ElementRecord[] = new Array(count);
  for (let n = 0; n < count; n++) {
    const id = str();
    const layerId = str();
    need(6);
    const kind = codeToKind(dv.getUint8(o));
    const flags = dv.getUint8(o + 1);
    const version = dv.getUint32(o + 2, true);
    o += 6;
    const bbox: BBox = [f64(), f64(), f64(), f64()];
    need(4);
    const nCoords = dv.getUint32(o, true);
    o += 4;
    const dim = flags & 1 ? 3 : 2;
    need(nCoords * dim * 8);
    const coords: number[][] = new Array(nCoords);
    for (let i = 0; i < nCoords; i++) {
      const c = new Array<number>(dim);
      for (let d = 0; d < dim; d++) c[d] = f64();
      coords[i] = c;
    }
    let params: Record<string, number> | undefined;
    if (flags & 2) {
      need(1);
      const np = dv.getUint8(o);
      o += 1;
      params = {};
      for (let i = 0; i < np; i++) {
        need(1);
        const key = dv.getUint8(o);
        o += 1;
        const name = key === CUSTOM_KEY ? str() : PARAM_KEYS[key];
        if (name === undefined) throw new Error(`Unknown param key ${key}`);
        params[name] = f64();
      }
    }
    const text = flags & 4 ? str() : undefined;
    let blockId: string | undefined;
    let transform: number[] | undefined;
    if (flags & 8) {
      blockId = str();
      transform = [f64(), f64(), f64(), f64(), f64(), f64()];
    }
    elements[n] = {
      id,
      projectId: '',
      layerId,
      kind,
      crs,
      coords,
      ...(params ? { params } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(blockId !== undefined ? { blockId, transform } : {}),
      version,
      bbox,
    };
  }
  if (o !== bytes.length) throw new Error('Unexpected bytes after element data');
  return { truncated, elements };
}

/**
 * Circles and arcs travel as their definition plus endpoints, not their stored outline
 * (performance spec G). The stored path's first and last points ARE the exact endpoints
 * (geo-core tessellate computes them from the angles), so nothing precise is lost; the client
 * draws curves from `params` anyway.
 */
export function compactCurve(rec: ElementRecord): ElementRecord {
  if ((rec.kind !== 'circle' && rec.kind !== 'arc') || !rec.params || rec.coords.length <= 2) return rec;
  const first = rec.coords[0]!;
  const last = rec.coords[rec.coords.length - 1]!;
  return { ...rec, coords: rec.kind === 'circle' ? [first] : [first, last] };
}
