// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TEXT_MAX_CHARS, decodeElements, encodeElements, textBBox, textParams, textProblem } from '../src/index.ts';

// Shared with the importer (text spec §2): the box it stores is the box the browser selects by.
const CASES = JSON.parse(readFileSync(new URL('../../../apps/workers/tests/data/text_cases.json', import.meta.url), 'utf8')).boxes as Array<{
  anchor: [number, number];
  content: string;
  params: Record<string, number>;
  expect: [number, number, number, number];
}>;

describe('text box (text spec §2)', () => {
  it.each(CASES)('$content', (c) => {
    const got = textBBox(c.anchor, c.content, textParams(c.params));
    got.forEach((v, i) => expect(v).toBeCloseTo(c.expect[i]!, 9));
  });
});

describe('what may be saved (text spec §1, §5)', () => {
  const ok = { height: 2.5 };
  it('1 to 100 characters, a positive height, known alignments', () => {
    expect(textProblem('Manhole 12', ok)).toBeNull();
    expect(textProblem('x'.repeat(TEXT_MAX_CHARS), ok)).toBeNull();
    expect(textProblem('x'.repeat(TEXT_MAX_CHARS + 1), ok)).toMatch(/at most 100/);
    expect(textProblem('Ш'.repeat(100), ok)).toBeNull(); // characters, not bytes
    expect(textProblem('   ', ok)).toMatch(/content/);
    expect(textProblem(undefined, ok)).toMatch(/content/);
    expect(textProblem('a\u0007b', ok)).toMatch(/control/);
    expect(textProblem('a', { height: 0 })).toMatch(/height/);
    expect(textProblem('a', { height: 1, halign: 3 })).toMatch(/horizontal/);
    expect(textProblem('a', { height: 1, valign: 1.5 })).toMatch(/vertical/);
    expect(textProblem('a', { height: 1, widthFactor: 0 })).toMatch(/width factor/);
  });
});

describe('wire format carries texts (text spec §6)', () => {
  it('round-trips content and text params; data without texts reads as before', () => {
    const el = {
      id: '1',
      projectId: '',
      layerId: '2',
      kind: 'text' as const,
      crs: 'EPSG:7801',
      coords: [[1, 2]],
      params: { height: 2.5, rotation: 30, widthFactor: 1, halign: 1, valign: 2 },
      text: 'Шахта №7',
      version: 3,
      bbox: [0, 0, 5, 5] as [number, number, number, number],
    };
    const back = decodeElements(encodeElements({ truncated: false, elements: [el] })).elements[0]!;
    expect(back.text).toBe('Шахта №7');
    expect(back.params).toEqual(el.params);
    const point = { ...el, kind: 'point' as const, text: undefined, params: undefined };
    expect(decodeElements(encodeElements({ truncated: false, elements: [point] })).elements[0]!.text).toBeUndefined();
  });
});

describe('wire format carries block references (block-management spec §4)', () => {
  it('round-trips the definition id and the 2D transform', () => {
    const ref = {
      id: '9',
      projectId: '',
      layerId: '2',
      kind: 'insert' as const,
      crs: 'EPSG:7801',
      coords: [[500_400, 4_650_400]],
      blockId: '77',
      transform: [0.5, -0.8660254037844386, 0.8660254037844386, 0.5, 500_400.125, 4_650_400.875],
      version: 1,
      bbox: [500_399, 4_650_399, 500_401, 4_650_401] as [number, number, number, number],
    };
    const back = decodeElements(encodeElements({ truncated: false, elements: [ref] })).elements[0]!;
    expect(back.blockId).toBe('77');
    expect(back.transform).toEqual(ref.transform); // bit-exact doubles
  });
});

