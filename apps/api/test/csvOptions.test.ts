// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { sanitizeCsvOptions } from '../src/csvOptions.ts';
import { cleanFileName, importFormat } from '../src/routes/imports.ts';

const base = { encoding: 'utf-8', delimiter: ';', columns: ['id', 'x', 'y'], names: ['ID', 'X', 'Y'], layer: 'Survey' };

describe('CSV import options (import spec §8)', () => {
  it('fills defaults and keeps only known fields', () => {
    const o = sanitizeCsvOptions({ ...base, extra: 'dropped' });
    expect(o).toEqual({
      encoding: 'utf-8',
      delimiter: ';',
      qualifier: '"',
      decimal: '.',
      header: true,
      skipEmpty: true,
      columns: ['id', 'x', 'y'],
      names: ['ID', 'X', 'Y'],
      dms: false,
      layer: 'Survey',
      duplicates: 'keep-all',
      tolerance: 0.001,
      invalidRows: 'skip',
    });
  });

  it('refuses what the worker could not apply', () => {
    const bad = (over: Record<string, unknown>) => () => sanitizeCsvOptions({ ...base, ...over });
    expect(bad({ encoding: 'ebcdic' })).toThrow(/encoding/);
    expect(bad({ delimiter: ';;' })).toThrow(/separator/);
    expect(bad({ delimiter: '.' })).toThrow(/separator/);
    expect(bad({ qualifier: ';' })).toThrow(/qualifier/);
    expect(bad({ columns: ['x', 'x', 'y'] })).toThrow(/exactly one X/);
    expect(bad({ columns: ['z', 'x', 'y', 'z'], names: ['a', 'b', 'c', 'd'] })).toThrow(/At most one Z/);
    expect(bad({ columns: ['x', 'y', 'nope'] })).toThrow(/role/);
    expect(bad({ names: ['a'] })).toThrow(/names/);
    expect(bad({ layer: '  ' })).toThrow(/layer/);
    expect(bad({ tolerance: 0 })).toThrow(/tolerance/);
    expect(bad({ duplicates: 'merge' })).toThrow(/duplicates/);
    expect(bad({ delimiter: ',', decimal: ',', qualifier: '' })).toThrow(/quoted/);
  });

  it('cleans names: control characters out, empty ones become "Column N"', () => {
    expect(sanitizeCsvOptions({ ...base, names: ['I\u0000D', '', 'Y'] }).names).toEqual(['ID', 'Column 2', 'Y']);
  });

  it('file types and formats', () => {
    expect(importFormat('a.CSV')).toBe('csv');
    expect(importFormat('a.txt')).toBe('csv');
    expect(importFormat('a.tsv')).toBe('csv');
    expect(importFormat('a.dxf')).toBe('dxf');
    expect(cleanFileName('C:\\data\\points.txt')).toBe('points.txt');
    expect(() => cleanFileName('a.dwg')).toThrow(/DXF, CSV/);
  });
});
