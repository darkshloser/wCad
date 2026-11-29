// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { defaultRegistry } from '@wcad/geo-core';
import { canCancel, canUndo, curveDistortion, fileProblem, isActive, progressPercent, suggestCrs, timeLeft } from '../../src/import/importRules.ts';
import { formatBytes, formatDuration } from '../../src/import/importRules.ts';

const candidates = defaultRegistry
  .list()
  .filter((d) => d.kind !== 'local')
  .map((d) => ({ code: d.code, name: d.name, extent: d.extent as [number, number, number, number] }));

describe('coordinate system suggestion (import spec §1.1)', () => {
  it('puts the project CRS first when it fits, and asks when several fit', () => {
    // 500,000 / 4,650,000 lies inside both EPSG:32635 and EPSG:7801.
    const s = suggestCrs([499_000, 4_649_000, 501_000, 4_651_000], 'EPSG:7801', candidates);
    expect(s.ranked[0]).toBe('EPSG:7801');
    expect(s.ranked).toContain('EPSG:32635');
    expect(s.mustConfirm).toBe(true);
  });

  it('orders by the most specific area when the project CRS does not fit', () => {
    const s = suggestCrs([499_000, 4_649_000, 501_000, 4_651_000], 'EPSG:27700', candidates);
    expect(s.ranked[0]).toBe('EPSG:7801'); // smaller valid area than UTM 35N
  });

  it('small degree values put the geographic system first, but the user still confirms', () => {
    // 23 / 42 are also valid metres near the origin of some projected grids (e.g. EPSG:27700).
    const s = suggestCrs([23.1, 42.5, 23.4, 42.8], 'EPSG:7801', candidates);
    expect(s.ranked[0]).toBe('EPSG:4326');
    expect(s.mustConfirm).toBe(true);
  });

  it('never imports on a guess when nothing fits or there is no extent', () => {
    expect(suggestCrs([1e9, 1e9, 1e9 + 1, 1e9 + 1], 'EPSG:7801', candidates)).toEqual({ ranked: ['EPSG:7801'], mustConfirm: true });
    expect(suggestCrs(null, 'EPSG:7801', candidates).mustConfirm).toBe(true);
  });
});

describe('curve distortion estimate (spec §3)', () => {
  it('is zero for a similarity transform and small between neighbouring projected systems', () => {
    expect(curveDistortion(([x, y]) => [2 * x + 5, 2 * y - 3], [100, 100], 10)).toBeCloseTo(0, 9);
    const d = curveDistortion((p) => defaultRegistry.transform('EPSG:32635', 'EPSG:7801', p), [500_000, 4_650_000], 50);
    expect(d).toBeLessThan(0.001);
  });
});

describe('import state rules', () => {
  it('cancel while not finished; undo once finished with objects', () => {
    expect(canCancel('running')).toBe(true);
    expect(canCancel('succeeded')).toBe(false);
    expect(canUndo('succeeded')).toBe(true);
    expect(canUndo('failed')).toBe(true);
    expect(canUndo('undone')).toBe(false);
    expect(isActive('undoing')).toBe(true);
    expect(isActive('ready')).toBe(false);
  });

  it('accepts DXF up to the limit only', () => {
    expect(fileProblem({ name: 'a.DXF', size: 10 }, 100)).toBeNull();
    expect(fileProblem({ name: 'a.dwg', size: 10 }, 100)).toMatch(/Only DXF/);
    expect(fileProblem({ name: 'a.dxf', size: 101 }, 100)).toMatch(/larger/);
    expect(fileProblem({ name: 'points.TXT', size: 10 }, 100, 'csv')).toBeNull();
    expect(fileProblem({ name: 'points.csv', size: 10 }, 100)).toMatch(/Only DXF/);
    expect(fileProblem({ name: 'a.dxf', size: 10 }, 100, 'csv')).toMatch(/CSV, TXT or TSV/);
  });

  it('progress and time left', () => {
    expect(progressPercent(50, 200)).toBe(25);
    expect(progressPercent(5, 0)).toBeNull();
    expect(timeLeft(50, 100, 60_000)).toBe('1 min left');
    expect(timeLeft(0, 100, 60_000)).toBeNull();
  });

  it('shows zero as zero, not "1 KB"', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(500)).toBe('500 B');
    expect(formatBytes(824 * 1024)).toBe('824 KB');
    expect(formatDuration(42)).toBe('42 s');
    expect(formatDuration(5400)).toBe('1.5 h');
  });
});
