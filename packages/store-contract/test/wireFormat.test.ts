// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { ElementRecord } from '../src/GeometryStore.ts';
import { ElementEncoder, compactCurve, decodeElements, encodeElements } from '../src/wireFormat.ts';

const rec = (over: Partial<ElementRecord> = {}): ElementRecord => ({
  id: '12345678901',
  projectId: '',
  layerId: '7',
  kind: 'polyline',
  crs: 'EPSG:7801',
  coords: [
    [1.1, 2.2, 0],
    [3.3, 4.4, 0],
  ],
  version: 3,
  bbox: [1.1, 2.2, 3.3, 4.4],
  ...over,
});

describe('binary element wire format (performance spec I)', () => {
  it('round-trips records exactly', () => {
    const batch = {
      truncated: false,
      elements: [
        rec(),
        rec({ id: '2', kind: 'point', coords: [[0.1, -0.2]], bbox: [0.1, -0.2, 0.1, -0.2] }),
        rec({ id: '3', kind: 'arc', params: { cx: 1, cy: 2, r: 3, startAngle: 0.5, endAngle: 2, ccw: 1, custom: 9.5 } }),
      ],
    };
    expect(decodeElements(encodeElements(batch))).toEqual(batch);
  });

  it('carries the truncated flag with no elements', () => {
    expect(decodeElements(encodeElements({ truncated: true, elements: [] }))).toEqual({ truncated: true, elements: [] });
  });

  it('keeps every float64 bit-exactly (guardrail G2)', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.double({ noNaN: true }), fc.double({ noNaN: true })), { minLength: 1, maxLength: 20 }), (pts) => {
        const r = rec({ coords: pts.map(([x, y]) => [x, y]) });
        const back = decodeElements(encodeElements({ truncated: false, elements: [r] })).elements[0]!;
        back.coords.forEach((c, i) => {
          expect(Object.is(c[0], pts[i]![0])).toBe(true);
          expect(Object.is(c[1], pts[i]![1])).toBe(true);
        });
      }),
    );
  });

  it('is smaller than the same data as JSON', () => {
    const coords = Array.from({ length: 50 }, (_, i) => [500000.123456789 + i, 4650000.987654321 + i, 0]);
    const batch = { truncated: false, elements: Array.from({ length: 100 }, (_, i) => rec({ id: String(i), coords })) };
    expect(encodeElements(batch).length).toBeLessThan(JSON.stringify(batch).length * 0.75);
  });

  it('rejects data that is not its own', () => {
    expect(() => decodeElements(new TextEncoder().encode('{"elements":[]}'))).toThrow(/magic/);
    const good = encodeElements({ truncated: false, elements: [rec()] });
    expect(() => decodeElements(good.subarray(0, good.length - 3))).toThrow(/truncated/);
  });

  it('sends circles and arcs as definition plus endpoints (G)', () => {
    const path = Array.from({ length: 100 }, (_, i) => [i, i]);
    expect(compactCurve(rec({ kind: 'arc', coords: path, params: { cx: 0, cy: 0, r: 1, startAngle: 0, endAngle: 1, ccw: 1 } })).coords).toEqual([
      [0, 0],
      [99, 99],
    ]);
    expect(compactCurve(rec({ kind: 'circle', coords: path, params: { cx: 0, cy: 0, r: 1 } })).coords).toEqual([[0, 0]]);
    expect(compactCurve(rec({ coords: path })).coords).toHaveLength(100);
  });
});

describe('ElementEncoder (streamed cells)', () => {
  const join = (chunks: Uint8Array[]) => {
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
  const batch = [
    rec(),
    rec({ id: 'a', kind: 'arc', coords: [[0, 0], [1, 1]], params: { cx: 0, cy: 0, r: 1, startAngle: 0, endAngle: 1, ccw: 1, custom: 5 } }),
    rec({ id: 't', kind: 'text', coords: [[2, 2]], text: 'Здравей '.repeat(20), params: { height: 2 } }),
    rec({ id: 'i', kind: 'insert', coords: [[3, 3]], blockId: '42', transform: [1, 0, 0, 1, 3, 3] }),
  ];

  it('writes the same bytes in small pieces as in one', () => {
    for (const size of [1, 7, 64, 1 << 20]) {
      const enc = new ElementEncoder(size);
      for (const r of batch) enc.add(r);
      expect(enc.count).toBe(batch.length);
      expect(join(enc.finish(true))).toEqual(encodeElements({ truncated: true, elements: batch }));
    }
  });

  it('decodes back, and an empty batch is a valid one', () => {
    const enc = new ElementEncoder(16);
    for (const r of batch) enc.add(r);
    expect(decodeElements(join(enc.finish(false))).elements).toHaveLength(4);
    expect(decodeElements(join(new ElementEncoder().finish(false)))).toEqual({ truncated: false, elements: [] });
  });
});

