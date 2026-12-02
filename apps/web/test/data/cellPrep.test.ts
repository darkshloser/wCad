// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
// EXPERIMENT (2026-11-30): cell preparation (src/data/cellPrep) against the existing decoding and drawing.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Geometry, SimpleGeometry } from 'ol/geom';
import Circle from 'ol/geom/Circle';
import { type ElementRecord, decodeElements, encodeElements } from '@wcad/store-contract';
import { compareOutputs, readPrepared } from '../../src/data/cellPrep/format.ts';
import { loadWasm, runWasm } from '../../src/data/cellPrep/prepare.ts';
import { prepareJs } from '../../src/data/cellPrep/prepareJs.ts';
import { preparedRecords } from '../../src/data/cellPrep/records.ts';
import { preparedFeature, toFeature } from '../../src/map/engine/features.ts';

const base = { projectId: '', crs: 'EPSG:7801', version: 3 } as const;
const SAMPLE: ElementRecord[] = [
  { ...base, id: 'p1', layerId: 'L1', kind: 'point', coords: [[1, 2, 3]], bbox: [1, 2, 1, 2] },
  { ...base, id: 'l1', layerId: 'L1', kind: 'line', coords: [[0, 0], [10, 5]], bbox: [0, 0, 10, 5] },
  { ...base, id: 'pl', layerId: 'Слой', kind: 'polyline', coords: [[0, 0, 1], [1, 1, 2], [2, 0, 3], [3, 4, 5]], bbox: [0, 0, 3, 4] },
  { ...base, id: 'pg', layerId: 'L2', kind: 'polygon', coords: [[0, 0], [4, 0], [4, 4], [0, 0]], bbox: [0, 0, 4, 4] },
  {
    ...base, id: 'a1', layerId: 'L2', kind: 'arc', coords: [[15, 10], [10, 15]], bbox: [10, 10, 15, 15],
    params: { cx: 10, cy: 10, r: 5, startAngle: 0, endAngle: Math.PI / 2, ccw: 1 },
  },
  {
    ...base, id: 'a2', layerId: 'L2', kind: 'arc', coords: [[105, 100], [100, 95]], bbox: [95, 95, 105, 105],
    params: { cx: 100, cy: 100, r: 5, startAngle: 0, endAngle: -Math.PI / 2, ccw: 0, myCustom: 7 },
  },
  { ...base, id: 'c1', layerId: 'L3', kind: 'circle', coords: [[25, 20]], bbox: [15, 10, 35, 30], params: { cx: 20, cy: 20, r: 5 } },
  {
    ...base, id: 't1', layerId: 'L3', kind: 'text', coords: [[5, 5]], bbox: [5, 5, 9, 6], text: 'Здравей',
    params: { height: 1, rotation: 0.3 },
  },
  { ...base, id: 'i1', layerId: 'L3', kind: 'insert', coords: [[7, 7]], bbox: [7, 7, 7, 7], blockId: 'b1', transform: [1, 0, 0, 1, 7, 7] },
];

const input = encodeElements({ truncated: false, elements: SAMPLE });
const meta = (tolerance: number, rings: boolean) => ({ tolerance, rings, engine: 'js' as const, t0: 0 });
const flatOf = (g: Geometry) => (g instanceof Circle ? [...g.getCenter(), g.getRadius()] : (g as SimpleGeometry).getFlatCoordinates());

describe('cell preparation (experiment)', () => {
  it('gives the same records as decodeElements', () => {
    const p = readPrepared(prepareJs(input, 0.01, false), input, meta(0.01, false));
    const got = preparedRecords(p, '').map((r) => ({ ...r }));
    expect(got).toEqual(decodeElements(input).elements);
  });

  it('builds coordinates only when read, and accepts new ones', () => {
    const p = readPrepared(prepareJs(input, 0.01, false), input, meta(0.01, false));
    const rec = preparedRecords(p, 'x')[2]! as { coords: unknown };
    expect(Object.getOwnPropertyDescriptor(rec, 'coords')?.get).toBeTypeOf('function');
    expect(rec.coords).toEqual(SAMPLE[2]!.coords);
    expect(Object.getOwnPropertyDescriptor(rec, 'coords')?.get).toBeUndefined();
    rec.coords = [[9, 9]];
    expect(rec.coords).toEqual([[9, 9]]);
  });

  for (const ring of [false, true]) {
    for (const tolerance of [0.001, 0.5, 50]) {
      it(`draws what toFeature draws (ring ${ring}, tolerance ${tolerance})`, () => {
        const p = readPrepared(prepareJs(input, tolerance, ring), input, meta(tolerance, ring));
        const recs = preparedRecords(p, '');
        recs.forEach((rec, i) => {
          const expected = toFeature(decodeElements(input).elements[i]!, tolerance, ring)!;
          const got = preparedFeature(p, i, rec, ring) ?? toFeature(rec, tolerance, ring)!;
          expect(got.getGeometry()!.getType()).toBe(expected.getGeometry()!.getType());
          expect(flatOf(got.getGeometry()!)).toEqual(flatOf(expected.getGeometry()!));
          expect([got.get('elementId'), got.get('version'), got.get('kind')]).toEqual([rec.id, rec.version, rec.kind]);
        });
      });
    }
  }

  it('reports bad data like decodeElements', () => {
    const cut = input.subarray(0, input.length - 3);
    expect(() => decodeElements(cut)).toThrow('Element data is truncated');
    expect(() => readPrepared(prepareJs(cut, 1, false), cut, meta(1, false))).toThrow('Element data is truncated');
    const extra = new Uint8Array(input.length + 1);
    extra.set(input);
    expect(() => readPrepared(prepareJs(extra, 1, false), extra, meta(1, false))).toThrow('Unexpected bytes after element data');
  });

  it('tells outputs apart', () => {
    const a = prepareJs(input, 0.01, true);
    expect(compareOutputs(a, prepareJs(input, 0.01, true))).toBeNull();
    expect(compareOutputs(a, prepareJs(input, 0.02, true))).toMatch(/^disp/);
  });

  // Runs once the Rust module is built (`.\wcad.ps1 build-wasm`).
  const wasmPath = fileURLToPath(new URL('../../public/cellprep.wasm', import.meta.url));
  it.skipIf(!existsSync(wasmPath))('the Rust module agrees with the JavaScript twin', async () => {
    const bytes = readFileSync(wasmPath);
    const ex = await loadWasm('cellprep.wasm', async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    expect(ex).not.toBeNull();
    for (const [tol, ring] of [[0.001, true], [0.5, false], [50, true]] as const) {
      const diff = runWasm(ex!, input, tol, ring, (out) => compareOutputs(out, prepareJs(input, tol, ring)));
      expect(diff).toBeNull();
    }
    const cut = input.subarray(0, input.length - 3);
    expect(runWasm(ex!, cut, 1, false, (out) => Array.from(out.subarray(0, 8)))).toEqual(Array.from(prepareJs(cut, 1, false).subarray(0, 8)));
  });
});
