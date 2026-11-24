// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { createTileScheme } from '../src/scheme.ts';
import { isPrepared, preparedLevels } from '../src/prepare.ts';

describe('prepared zoomed-out tiles (performance spec L)', () => {
  const extent = [0, 0, 10_000, 10_000] as const;
  const scheme = createTileScheme('EPSG:7801', extent);

  it('prepares every level up to the last within the tile budget', () => {
    const levels = preparedLevels(scheme, extent, 1024);
    // A square extent fills the pyramid: 4^z tiles at zoom z, so zoom 5 (1024) is the last.
    expect(levels.maxZoom).toBe(5);
    expect(levels.tiles).toHaveLength(1 + 4 + 16 + 64 + 256 + 1024);
    expect(isPrepared(levels, { z: 5, x: 0, y: 0 })).toBe(true);
    expect(isPrepared(levels, { z: 6, x: 0, y: 0 })).toBe(false);
  });

  it('a long thin project prepares deeper levels', () => {
    const thin = [0, 0, 100_000, 100] as const;
    const s = createTileScheme('EPSG:7801', thin);
    expect(preparedLevels(s, thin, 1024).maxZoom).toBeGreaterThan(5);
  });
});
