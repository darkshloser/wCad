// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { textParams } from '@wcad/store-contract';
import { olTextPlacement, parseTextInput, textFont, textPixels, textVisible } from '../../../src/map/rules/textRules.ts';

describe('drawing texts (text spec §4)', () => {
  it('size in drawing units: pixels = height ÷ resolution, hidden under 4 px', () => {
    expect(textPixels(2.5, 0.1)).toBeCloseTo(25);
    expect(textVisible(2.5, 0.5)).toBe(true); // 5 px
    expect(textVisible(2.5, 1)).toBe(false); // 2.5 px
    expect(textFont(2.5, 0.1)).toBe('35.00px sans-serif'); // capital height ≈ the text height
  });

  it('alignment, rotation (CAD counter-clockwise → OpenLayers clockwise) and width factor', () => {
    const p = olTextPlacement(textParams({ height: 1, rotation: 90, widthFactor: 0.8, halign: 2, valign: 3 }));
    expect(p).toMatchObject({ textAlign: 'right', textBaseline: 'top', scale: [0.8, 1] });
    expect(p.rotation).toBeCloseTo(-Math.PI / 2);
    expect(olTextPlacement(textParams({ height: 1 }))).toMatchObject({ textAlign: 'left', textBaseline: 'alphabetic', rotation: -0 });
  });
});

describe('the Text tool input (text spec §5)', () => {
  it('accepts 1–100 characters, a positive height and degrees', () => {
    expect(parseTextInput('  MH 12 ', '2,5', '')).toEqual({ ok: true, content: 'MH 12', height: 2.5, rotation: 0 });
    expect(parseTextInput('a', '1', '-90')).toMatchObject({ ok: true, rotation: 270 });
    expect(parseTextInput('Ш'.repeat(100), '1', '0').ok).toBe(true);
    expect(parseTextInput('x'.repeat(101), '1', '0')).toEqual({ ok: false, problem: 'At most 100 characters.' });
    expect(parseTextInput(' ', '1', '0').ok).toBe(false);
    expect(parseTextInput('a', '0', '0').ok).toBe(false);
    expect(parseTextInput('a', '1', 'east').ok).toBe(false);
  });
});
