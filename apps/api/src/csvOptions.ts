// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { HttpError } from './http.ts';

/**
 * Parsing and import options of a CSV/TXT point import (import spec §8). The browser sends them
 * with "Check the file"; they are stored with the import and passed to the worker unchanged, so
 * they are checked here once, strictly — the worker trusts their shape.
 */
export interface CsvOptions {
  readonly encoding: CsvEncoding;
  /** One character; ' ' means "one or more spaces or tabs". */
  readonly delimiter: string;
  /** '"', "'" or '' (none). */
  readonly qualifier: string;
  readonly decimal: '.' | ',';
  readonly header: boolean;
  readonly skipEmpty: boolean;
  /** The role of each column, by position. */
  readonly columns: readonly CsvRole[];
  /** Attribute name of each column (the header, or "Column N"). */
  readonly names: readonly string[];
  /** Accept degrees-minutes-seconds in the X/Y columns (geographic source CRS). */
  readonly dms: boolean;
  /** Target layer: an existing layer's name or a new one. */
  readonly layer: string;
  readonly duplicates: 'keep-all' | 'keep-first' | 'skip-all';
  /** Duplicate tolerance in project units (metres), after transformation. */
  readonly tolerance: number;
  readonly invalidRows: 'skip' | 'reject';
}

export const CSV_ENCODINGS = ['utf-8', 'windows-1251', 'windows-1252', 'iso-8859-1', 'iso-8859-5', 'utf-16le', 'utf-16be'] as const;
export type CsvEncoding = (typeof CSV_ENCODINGS)[number];
export const CSV_ROLES = ['x', 'y', 'z', 'id', 'description', 'attribute', 'skip'] as const;
export type CsvRole = (typeof CSV_ROLES)[number];

const MAX_COLUMNS = 500;

function bad(message: string): never {
  throw new HttpError(400, 'bad_request', message);
}

export function sanitizeCsvOptions(raw: unknown): CsvOptions {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) bad('options must be an object.');
  const o = raw as Record<string, unknown>;

  const encoding = String(o['encoding'] ?? 'utf-8').toLowerCase();
  if (!(CSV_ENCODINGS as readonly string[]).includes(encoding)) bad(`Unsupported encoding: ${encoding}.`);

  const delimiter = String(o['delimiter'] ?? '');
  if ([...delimiter].length !== 1 || /[\r\n0-9.\-+]/.test(delimiter)) bad('The separator must be one character other than a digit, sign, point or line break.');

  const qualifier = String(o['qualifier'] ?? '"');
  if (!['"', "'", ''].includes(qualifier)) bad('The text qualifier must be ", \' or none.');
  if (qualifier && qualifier === delimiter) bad('The separator and the text qualifier must differ.');

  const decimal = o['decimal'] === ',' ? ',' : o['decimal'] === '.' || o['decimal'] === undefined ? '.' : bad('The decimal separator must be "." or ",".');
  if (decimal === delimiter && !qualifier) bad('With "," as both separator and decimal mark, values must be quoted: choose a text qualifier.');

  const columns = o['columns'];
  if (!Array.isArray(columns) || columns.length === 0 || columns.length > MAX_COLUMNS) bad(`columns must list 1–${MAX_COLUMNS} roles.`);
  for (const c of columns) if (!(CSV_ROLES as readonly string[]).includes(c as string)) bad(`Unknown column role: ${String(c)}.`);
  const count = (r: CsvRole) => columns.filter((c) => c === r).length;
  if (count('x') !== 1 || count('y') !== 1) bad('Choose exactly one X and one Y column.');
  for (const r of ['z', 'id', 'description'] as const) if (count(r) > 1) bad(`At most one ${r === 'z' ? 'Z' : r === 'id' ? 'Point ID' : 'Description'} column.`);

  const namesRaw = o['names'];
  if (!Array.isArray(namesRaw) || namesRaw.length !== columns.length) bad('names must name every column.');
  const names = namesRaw.map((n, i) => {
    const s = String(n ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100);
    return s || `Column ${i + 1}`;
  });

  const layer = String(o['layer'] ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!layer || layer.length > 255) bad('Choose or name the target layer.');

  const duplicates = String(o['duplicates'] ?? 'keep-all');
  if (!['keep-all', 'keep-first', 'skip-all'].includes(duplicates)) bad('duplicates must be keep-all, keep-first or skip-all.');
  const tolerance = Number(o['tolerance'] ?? 0.001);
  if (!Number.isFinite(tolerance) || tolerance <= 0 || tolerance > 1000) bad('The duplicate tolerance must be between 0 and 1000.');

  const invalidRows = String(o['invalidRows'] ?? 'skip');
  if (!['skip', 'reject'].includes(invalidRows)) bad('invalidRows must be skip or reject.');

  return {
    encoding: encoding as CsvEncoding,
    delimiter,
    qualifier,
    decimal,
    header: o['header'] !== false,
    skipEmpty: o['skipEmpty'] !== false,
    columns: columns as CsvRole[],
    names,
    dms: o['dms'] === true,
    layer,
    duplicates: duplicates as CsvOptions['duplicates'],
    tolerance,
    invalidRows: invalidRows as CsvOptions['invalidRows'],
  };
}
