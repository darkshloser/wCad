// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';

/**
 * CSV / TXT point import, browser side (knowledge/import-into-project-spec.md §8): detection of
 * the options and the live preview of the first rows. The whole file is checked by the worker
 * (`csv_import.py`) with the options chosen here. parseNumber, parseAngle and splitLine follow the
 * worker's rules exactly; both run the cases in packages/store-contract/test-data/csv_cases.json.
 */

export type CsvEncoding = 'utf-8' | 'windows-1251' | 'windows-1252' | 'iso-8859-1' | 'iso-8859-5' | 'utf-16le' | 'utf-16be';
export type CsvRole = 'x' | 'y' | 'z' | 'id' | 'description' | 'attribute' | 'skip';
export type DuplicateMode = 'keep-all' | 'keep-first' | 'skip-all';

/** The options sent with "Check the file" (validated again by the API). */
export interface CsvOptions {
  readonly encoding: CsvEncoding;
  /** One character; ' ' = one or more spaces or tabs. */
  readonly delimiter: string;
  readonly qualifier: '"' | "'" | '';
  readonly decimal: '.' | ',';
  readonly header: boolean;
  readonly skipEmpty: boolean;
  readonly columns: readonly CsvRole[];
  readonly names: readonly string[];
  readonly dms: boolean;
  readonly layer: string;
  readonly duplicates: DuplicateMode;
  readonly tolerance: number;
  readonly invalidRows: 'skip' | 'reject';
}

export const ENCODINGS: ReadonlyArray<{ value: CsvEncoding; label: string }> = [
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'windows-1251', label: 'Windows-1251 (Cyrillic)' },
  { value: 'windows-1252', label: 'Windows-1252 (Western)' },
  { value: 'iso-8859-1', label: 'ISO-8859-1' },
  { value: 'iso-8859-5', label: 'ISO-8859-5 (Cyrillic)' },
  { value: 'utf-16le', label: 'UTF-16 LE' },
  { value: 'utf-16be', label: 'UTF-16 BE' },
];

export const DELIMITERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: ',', label: 'Comma (,)' },
  { value: ';', label: 'Semicolon (;)' },
  { value: '\t', label: 'Tab' },
  { value: '|', label: 'Pipe (|)' },
  { value: ' ', label: 'Spaces' },
];

export const ROLE_LABEL: Readonly<Record<CsvRole, string>> = {
  x: 'X coordinate',
  y: 'Y coordinate',
  z: 'Z coordinate',
  id: 'Point ID',
  description: 'Description',
  attribute: 'Attribute',
  skip: 'Skip',
};

// ------------------------------------------------------------------------------------ values

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const DMS_SYMBOLS = /(''|[°º:′″'"])/g;
const UNSIGNED = /^\d+(\.\d+)?$/;

/** A plain decimal in the chosen notation, or null (no thousands separators). */
export function parseNumber(text: string, decimal: '.' | ','): number | null {
  let s = text.trim();
  if (decimal === ',') {
    if (s.includes('.') || (s.match(/,/g)?.length ?? 0) > 1) return null;
    s = s.replace(',', '.');
  } else if (s.includes(',')) return null;
  if (!NUMBER.test(s)) return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
}

/** Degrees, decimal or degrees-minutes-seconds, with an optional hemisphere (N/S for y, E/W for x). */
export function parseAngle(text: string, axis: 'x' | 'y', decimal: '.' | ','): number | null {
  const plain = parseNumber(text, decimal);
  if (plain !== null) return plain;
  let s = text.trim();
  let hemi: string | null = null;
  const isHemi = (c: string) => ['N', 'S', 'E', 'W'].includes(c.toUpperCase()) && c !== '';
  if (isHemi(s.slice(0, 1))) {
    hemi = s.slice(0, 1).toUpperCase();
    s = s.slice(1).trim();
  }
  if (isHemi(s.slice(-1))) {
    if (hemi !== null) return null;
    hemi = s.slice(-1).toUpperCase();
    s = s.slice(0, -1).trim();
  }
  if (hemi !== null && !(axis === 'y' ? ['N', 'S'] : ['E', 'W']).includes(hemi)) return null;
  if (decimal === ',') {
    if (s.includes('.')) return null;
    s = s.replaceAll(',', '.');
  } else if (s.includes(',')) return null;
  const negative = s.startsWith('-');
  if (s.startsWith('+') || s.startsWith('-')) s = s.slice(1);
  if (negative && hemi !== null) return null;
  const parts = s.replace(DMS_SYMBOLS, ' ').split(/\s+/).filter(Boolean);
  if (parts.length < 1 || parts.length > 3 || !parts.every((p) => UNSIGNED.test(p))) return null;
  const values = parts.map(Number);
  if (values.slice(0, -1).some((v) => !Number.isInteger(v)) || values.slice(1).some((v) => v >= 60)) return null;
  let deg = values[0]!;
  if (values.length > 1) deg = deg + values[1]! / 60;
  if (values.length > 2) deg = deg + values[2]! / 3600;
  return negative || hemi === 'S' || hemi === 'W' ? -deg : deg;
}

/**
 * One line into fields. Delimiter ' ' = runs of spaces and tabs. A field starting with the
 * qualifier runs to the closing one (doubled = literal); unquoted fields are trimmed.
 */
export function splitLine(line: string, delimiter: string, qualifier: string): string[] {
  const spaces = delimiter === ' ';
  const isSep = (ch: string) => (spaces ? ch === ' ' || ch === '\t' : ch === delimiter);
  if (spaces) {
    line = line.replace(/^[ \t]+|[ \t]+$/g, '');
    if (line === '') return [];
  }
  const n = line.length;
  const fields: string[] = [];
  let i = 0;
  for (;;) {
    while (i < n && (line[i] === ' ' || line[i] === '\t') && !isSep(line[i]!)) i++;
    let value: string;
    if (qualifier && i < n && line[i] === qualifier) {
      i++;
      let buf = '';
      while (i < n) {
        const ch = line[i]!;
        if (ch === qualifier) {
          if (i + 1 < n && line[i + 1] === qualifier) {
            buf += qualifier;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        buf += ch;
        i++;
      }
      const start = i;
      while (i < n && !isSep(line[i]!)) i++;
      value = buf + line.slice(start, i).trim();
    } else {
      const start = i;
      while (i < n && !isSep(line[i]!)) i++;
      value = line.slice(start, i).trim();
    }
    fields.push(value);
    if (i >= n) return fields;
    i++;
    if (spaces) while (i < n && (line[i] === ' ' || line[i] === '\t')) i++;
    else if (i === n) {
      fields.push('');
      return fields;
    }
  }
}

// ------------------------------------------------------------------------------------ detection

/** Byte-order mark, then valid UTF-8, else Windows-1251 (the usual Bulgarian export). */
export function detectEncoding(bytes: Uint8Array): CsvEncoding {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  // Streaming decode: a sample that stops inside a multi-byte character is not an error.
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    return 'utf-8';
  } catch {
    // not UTF-8
  }
  return 'windows-1251';
}

/** The sample's text lines; the last one is dropped when the sample stops mid-file (it may be cut). */
export function sampleLines(bytes: Uint8Array, encoding: CsvEncoding, wholeFile: boolean): string[] {
  let text = new TextDecoder(encoding).decode(bytes);
  if (text.startsWith('﻿')) text = text.slice(1);
  const lines = text.split(/\r\n|\n|\r/);
  if (!wholeFile) lines.pop();
  else if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** The separator whose split gives the most consistent column count (at least 2). */
export function detectDelimiter(lines: readonly string[]): string {
  const sample = lines.filter((l) => l.trim() !== '').slice(0, 30);
  let best = ',';
  let bestScore = 0;
  // Order breaks ties: a real separator before "spaces".
  for (const d of ['\t', ';', ',', '|', ' ']) {
    const counts = sample.map((l) => splitLine(l, d, '"').length);
    const freq = new Map<number, number>();
    for (const c of counts) freq.set(c, (freq.get(c) ?? 0) + 1);
    let mode = 0;
    let modeFreq = 0;
    for (const [c, f] of freq) if (f > modeFreq || (f === modeFreq && c > mode)) [mode, modeFreq] = [c, f];
    if (mode < 2) continue;
    const score = modeFreq / sample.length + (d === ' ' ? -0.01 : 0);
    if (score > bestScore + 1e-9) [best, bestScore] = [d, score];
  }
  return best;
}

export function detectDecimal(rows: readonly (readonly string[])[], delimiter: string): '.' | ',' {
  if (delimiter === ',') return '.';
  let comma = 0;
  let point = 0;
  for (const r of rows.slice(0, 50))
    for (const c of r) {
      if (/^[+-]?\d+,\d+$/.test(c.trim())) comma++;
      else if (/^[+-]?\d+\.\d+$/.test(c.trim())) point++;
    }
  return comma > point ? ',' : '.';
}

/** A header when the first row has a non-number where the next rows have numbers. */
export function detectHeader(rows: readonly (readonly string[])[], decimal: '.' | ','): boolean {
  const [first, ...rest] = rows.filter((r) => r.some((c) => c.trim() !== ''));
  if (!first || rest.length === 0) return false;
  return first.some((cell, i) => {
    if (parseNumber(cell, decimal) !== null || cell.trim() === '') return false;
    const below = rest.slice(0, 10).map((r) => r[i] ?? '');
    return below.filter((c) => parseNumber(c, decimal) !== null).length >= Math.ceil(below.length / 2);
  });
}

const NAME_ROLES: ReadonlyArray<[RegExp, CsvRole | 'lon' | 'lat']> = [
  [/^(lon|long|longitude|lng|λ|дължина)$/i, 'lon'],
  [/^(lat|latitude|φ|ширина)$/i, 'lat'],
  [/^(x|e|east|easting|х|изток)$/i, 'x'],
  [/^(y|n|north|northing|у|север)$/i, 'y'],
  [/^(z|h|elev|elevation|height|alt|altitude|кота|височина|н)$/i, 'z'],
  [/^(id|pointid|point_id|point id|pt|ptid|name|no|nr|number|point|номер|точка|име)$/i, 'id'],
  [/^(desc|description|code|описание|код|бележка|note|remark)$/i, 'description'],
];

export interface RoleGuess {
  readonly roles: CsvRole[];
  /** The columns were named longitude/latitude: suggest a geographic CRS. */
  readonly geographic: boolean;
}

/**
 * Suggested roles from column names, else from the values (numbers become X, Y, Z in order).
 * Only a suggestion: the wizard always shows it for the user to change (spec §8.1 step 2).
 */
export function guessRoles(names: readonly string[], rows: readonly (readonly string[])[], decimal: '.' | ','): RoleGuess {
  const roles: CsvRole[] = names.map(() => 'attribute');
  let geographic = false;
  const taken = new Set<CsvRole>();
  names.forEach((raw, i) => {
    const name = raw.trim();
    for (const [re, role] of NAME_ROLES) {
      if (!re.test(name)) continue;
      const r: CsvRole = role === 'lon' ? 'x' : role === 'lat' ? 'y' : role;
      if (role === 'lon' || role === 'lat') geographic = true;
      if (!taken.has(r)) {
        roles[i] = r;
        taken.add(r);
      }
      break;
    }
  });
  if (!taken.has('x') || !taken.has('y')) {
    // By values: the numeric columns, in order, that are not already used.
    const numeric = names
      .map((_, i) => i)
      .filter((i) => roles[i] === 'attribute' && rows.length > 0 && rows.slice(0, 20).every((r) => parseNumber(r[i] ?? '', decimal) !== null));
    for (const role of ['x', 'y', 'z'] as const) {
      if (taken.has(role)) continue;
      const i = numeric.shift();
      if (i === undefined) break;
      roles[i] = role;
      taken.add(role);
    }
    if (!taken.has('id')) {
      const i = roles.findIndex((r, k) => r === 'attribute' && rows.slice(0, 20).some((row) => parseNumber(row[k] ?? '', decimal) === null));
      if (i >= 0) roles[i] = 'id';
    }
  }
  return { roles, geographic };
}

/** Column names: the header's (made unique), or "Column N". */
export function columnNames(header: readonly string[] | null, count: number): string[] {
  const seen = new Map<string, number>();
  return Array.from({ length: count }, (_, i) => {
    const n = (header?.[i] ?? '').trim() || `Column ${i + 1}`;
    const k = n.toLowerCase();
    seen.set(k, (seen.get(k) ?? 0) + 1);
    return seen.get(k)! === 1 ? n : `${n} (${seen.get(k)})`;
  });
}

// ------------------------------------------------------------------------------------ preview

export interface PreviewRow {
  readonly line: number;
  readonly fields: readonly string[];
  readonly x: number | null;
  readonly y: number | null;
  /** Why the row is invalid, the worker's wording; null when it is fine. */
  readonly problem: string | null;
}

export interface Preview {
  readonly header: readonly string[] | null;
  readonly columnCount: number;
  readonly rows: readonly PreviewRow[];
}

/** The parsed sample, with the same row checks as the worker (no transformation). */
export function preview(lines: readonly string[], o: Pick<CsvOptions, 'delimiter' | 'qualifier' | 'decimal' | 'header' | 'skipEmpty' | 'dms' | 'columns'>, geographic: boolean, limit = 20): Preview {
  let header: string[] | null = null;
  const rows: PreviewRow[] = [];
  let columnCount = 0;
  const ix = o.columns.indexOf('x');
  const iy = o.columns.indexOf('y');
  const iz = o.columns.indexOf('z');
  const dms = o.dms && geographic;
  const coord = (t: string, axis: 'x' | 'y') => (dms ? parseAngle(t, axis, o.decimal) : parseNumber(t, o.decimal));
  const axes = geographic ? ['Longitude', 'Latitude'] : ['X', 'Y'];
  for (let k = 0; k < lines.length && rows.length < limit; k++) {
    const line = lines[k]!;
    if (o.header && header === null && line.trim() !== '') {
      header = splitLine(line, o.delimiter, o.qualifier);
      columnCount = Math.max(columnCount, header.length);
      continue;
    }
    const fields = line.trim() === '' ? [] : splitLine(line, o.delimiter, o.qualifier);
    if (fields.every((f) => f.trim() === '')) {
      if (o.skipEmpty) continue;
      rows.push({ line: k + 1, fields, x: null, y: null, problem: 'empty row' });
      continue;
    }
    columnCount = Math.max(columnCount, fields.length);
    let problem: string | null = null;
    const xy: Array<number | null> = [null, null];
    if (ix < 0 || iy < 0) problem = 'choose the X and Y columns';
    else
      [ix, iy].forEach((idx, a) => {
        if (problem) return;
        const t = fields[idx] ?? '';
        if (t.trim() === '') problem = `${axes[a]} is missing`;
        else if ((xy[a] = coord(t, a === 0 ? 'x' : 'y')) === null) problem = `${axes[a]} is not a number: '${t.slice(0, 40)}'`;
      });
    if (!problem && geographic && !(Math.abs(xy[0]!) <= 180 && Math.abs(xy[1]!) <= 90)) problem = 'longitude must be within ±180 and latitude within ±90';
    if (!problem && iz >= 0 && (fields[iz] ?? '').trim() !== '' && parseNumber(fields[iz]!, o.decimal) === null) {
      problem = `Z is not a number: '${fields[iz]!.slice(0, 40)}'`;
    }
    rows.push({ line: k + 1, fields, x: problem ? null : xy[0]!, y: problem ? null : xy[1]!, problem });
  }
  return { header, columnCount, rows };
}

/**
 * True when the sample lies outside the CRS's area as read, but inside it with X and Y swapped —
 * typically northing in the "X" column (Bulgarian practice). The wizard then offers a swap.
 */
export function suggestSwap(points: ReadonlyArray<readonly [number, number]>, area: BBox): boolean {
  if (points.length === 0) return false;
  const inside = (x: number, y: number) => x >= area[0] && x <= area[2] && y >= area[1] && y <= area[3];
  const asRead = points.filter(([x, y]) => inside(x, y)).length / points.length;
  const swapped = points.filter(([x, y]) => inside(y, x)).length / points.length;
  return asRead < 0.5 && swapped >= 0.8;
}

/** .csv, .txt and .tsv files are point imports (spec §8.3; the server uses the same rule). */
export function isCsvFile(name: string): boolean {
  return /\.(csv|txt|tsv)$/i.test(name);
}
