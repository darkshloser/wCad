// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { createTileScheme, gridTag, gridTileKey, stripGridTag, tileKey } from '../src/scheme.ts';

describe('grid-tagged cache keys (import spec §4)', () => {
  const a = createTileScheme('EPSG:7801', [0, 0, 1000, 1000]);
  const grown = createTileScheme('EPSG:7801', [0, 0, 5000, 1000]);
  const tile = { z: 3, x: 1, y: 2 };

  it('a grown extent gives a different grid and therefore different keys', () => {
    expect(gridTag(a)).toBe(gridTag(createTileScheme('EPSG:7801', [0, 0, 1000, 1000])));
    expect(gridTag(a)).not.toBe(gridTag(grown));
    expect(gridTileKey(a, '7', tile)).not.toBe(gridTileKey(grown, '7', tile));
  });

  it('a new tile epoch gives new keys on the same grid', () => {
    expect(gridTileKey(a, '7', tile, undefined, '3')).not.toBe(gridTileKey(a, '7', tile, undefined, '4'));
    expect(gridTileKey(a, '7', tile, undefined, '3')).toMatch(/^[0-9a-f]{12}-3r\d+:7\//);
  });

  it('the plain key is recovered for generation', () => {
    expect(stripGridTag(gridTileKey(a, '7', tile, ['1'], '12'))).toBe(tileKey('7', tile, ['1']));
    expect(stripGridTag(gridTileKey(a, '7', tile, ['2', '1']))).toBe(tileKey('7', tile, ['1', '2']));
    expect(stripGridTag('7/3/1/2')).toBe('7/3/1/2');
  });
});
