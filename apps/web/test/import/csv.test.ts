// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  columnNames,
  detectDecimal,
  detectDelimiter,
  detectEncoding,
  detectHeader,
  guessRoles,
  parseAngle,
  parseNumber,
  preview,
  sampleLines,
  splitLine,
  suggestSwap,
} from '../../src/import/csv.ts';

// Shared with the worker (import spec §8.3): the preview must read values as the import will.
const CASES = JSON.parse(readFileSync(new URL('../../../../packages/store-contract/test-data/csv_cases.json', import.meta.url), 'utf8')) as {
  numbers: Array<{ text: string; decimal: '.' | ','; expect: number | null }>;
  angles: Array<{ text: string; axis: 'x' | 'y'; decimal: '.' | ','; expect: number | null }>;
  lines: Array<{ line: string; delimiter: string; qualifier: string; expect: string[] }>;
};

const close = (got: number | null, want: number | null) => (want === null ? expect(got).toBeNull() : expect(got).toBeCloseTo(want, 12));

describe('values and lines, shared with the worker', () => {
  it.each(CASES.numbers)('number $text ($decimal)', (c) => close(parseNumber(c.text, c.decimal), c.expect));
  it.each(CASES.angles)('angle $text', (c) => close(parseAngle(c.text, c.axis, c.decimal), c.expect));
  it.each(CASES.lines)('line $line', (c) => expect(splitLine(c.line, c.delimiter, c.qualifier)).toEqual(c.expect));
});

const enc = (s: string) => new TextEncoder().encode(s);

describe('detection (spec §8.1 step 1)', () => {
  it('encoding: BOM, valid UTF-8, else Windows-1251', () => {
    expect(detectEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))).toBe('utf-8');
    expect(detectEncoding(new Uint8Array([0xff, 0xfe, 0x41, 0]))).toBe('utf-16le');
    expect(detectEncoding(enc('ID;Код\n1;Шахта'))).toBe('utf-8');
    // "Код" in Windows-1251 is not valid UTF-8.
    expect(detectEncoding(new Uint8Array([0x49, 0x44, 0x3b, 0xca, 0xee, 0xe4]))).toBe('windows-1251');
    // A sample cut inside a two-byte character is still UTF-8.
    expect(detectEncoding(enc('Шахта').subarray(0, 3))).toBe('utf-8');
  });

  it('the three examples of the proposal', () => {
    const a = ['PointID,East,North,Elevation,Description', 'P001,468250.50,4721500.25,125.40,Manhole', 'P002,468270.20,4721520.10,126.10,Water Valve'];
    const b = ['ID;X;Y;Z;Code', '101;468250,50;4721500,25;125,40;MH', '102;468270,20;4721520,10;126,10;WV'];
    const c = ['Name    Longitude    Latitude    Description', 'Point1  24.7451      42.1352     Building', 'Point2  24.7462      42.1363     Road'];
    expect(detectDelimiter(a)).toBe(',');
    expect(detectDelimiter(b)).toBe(';');
    expect(detectDelimiter(c)).toBe(' ');
    expect(detectDelimiter(['Name\tLongitude\tLatitude', 'Point1\t24.7451\t42.1352'])).toBe('\t');

    const rowsB = b.map((l) => splitLine(l, ';', '"'));
    expect(detectDecimal(rowsB, ';')).toBe(',');
    expect(detectHeader(rowsB, ',')).toBe(true);
    expect(detectHeader(rowsB.slice(1), ',')).toBe(false);

    const rowsA = a.map((l) => splitLine(l, ',', '"'));
    expect(guessRoles(rowsA[0]!, rowsA.slice(1), '.')).toEqual({ roles: ['id', 'x', 'y', 'z', 'description'], geographic: false });
    const rowsC = c.map((l) => splitLine(l, ' ', '"'));
    expect(guessRoles(rowsC[0]!, rowsC.slice(1), '.')).toEqual({ roles: ['id', 'x', 'y', 'description'], geographic: true });
  });

  it('roles from values when there is no header', () => {
    const rows = [['P1', '468250.5', '4721500.25', '125.4', 'MH']];
    expect(guessRoles(columnNames(null, 5), rows, '.').roles).toEqual(['id', 'x', 'y', 'z', 'attribute']);
  });

  it('column names are made unique', () => {
    expect(columnNames(['X', 'Y', 'Code', 'code', ''], 6)).toEqual(['X', 'Y', 'Code', 'code (2)', 'Column 5', 'Column 6']);
  });

  it('sample lines drop a cut last line', () => {
    expect(sampleLines(enc('a\nb\nc'), 'utf-8', false)).toEqual(['a', 'b']);
    expect(sampleLines(enc('﻿a\r\nb\n'), 'utf-8', true)).toEqual(['a', 'b']);
  });
});

describe('preview (spec §8.1)', () => {
  const lines = ['PointID,East,North', 'P1,468250.5,4721500.25', '', 'P2,abc,4721500', 'P3,468250.5'];
  const o = { delimiter: ',', qualifier: '"' as const, decimal: '.' as const, header: true, skipEmpty: true, dms: false, columns: ['id', 'x', 'y'] as const };

  it('marks invalid rows with the worker’s reasons', () => {
    const p = preview(lines, { ...o, columns: [...o.columns] }, false);
    expect(p.header).toEqual(['PointID', 'East', 'North']);
    expect(p.rows.map((r) => [r.line, r.problem])).toEqual([
      [2, null],
      [4, "X is not a number: 'abc'"],
      [5, 'Y is missing'],
    ]);
    expect(p.rows[0]).toMatchObject({ x: 468250.5, y: 4721500.25 });
  });

  it('DMS only with a geographic CRS', () => {
    const l = ['Lon,Lat', `24°44'42.4"E,42.1352`];
    const opts = { ...o, columns: ['x', 'y'] as ('x' | 'y')[], dms: true };
    expect(preview(l, opts, true).rows[0]!.problem).toBeNull();
    expect(preview(l, opts, false).rows[0]!.problem).toMatch(/X is not a number/);
  });
});

describe('swap X and Y (spec §8.1 step 2)', () => {
  it('suggests a swap only when swapped fits and as-read does not', () => {
    const area: [number, number, number, number] = [250000, 4590000, 750000, 4770000]; // EPSG:7801
    expect(suggestSwap([[4721500.25, 468250.5]], area)).toBe(true);
    expect(suggestSwap([[468250.5, 4721500.25]], area)).toBe(false);
    expect(suggestSwap([], area)).toBe(false);
  });
});
