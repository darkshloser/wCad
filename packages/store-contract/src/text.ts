// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';

/**
 * Text objects (knowledge/text-spec.md): the rules shared by the API (checking what is saved), the
 * store (the footprint it indexes) and the browser (drawing and selecting). The Python importer
 * computes the same footprint (wcad_workers/text.py); both run packages/store-contract/test-data/text_cases.json.
 */

/** Longest text that may be saved (spec §1). Imported texts keep their full content. */
export const TEXT_MAX_CHARS = 100;

export const TEXT_HALIGN = ['left', 'center', 'right'] as const;
export const TEXT_VALIGN = ['baseline', 'bottom', 'middle', 'top'] as const;
export type TextHAlign = (typeof TEXT_HALIGN)[number];
export type TextVAlign = (typeof TEXT_VALIGN)[number];

/** A text's numeric parameters, as stored in `params` (alignments by their index above). */
export interface TextParams {
  readonly height: number;
  /** Degrees, counter-clockwise. */
  readonly rotation: number;
  readonly widthFactor: number;
  readonly halign: number;
  readonly valign: number;
}

/** Character width and line spacing, in text heights (spec §2). */
export const CHAR_WIDTH = 0.6;
export const LINE_SPACING = 1.4;

/** The parameters of a text, with defaults for anything missing or out of range. */
export function textParams(params: Readonly<Record<string, number>> | undefined): TextParams {
  const p = params ?? {};
  const num = (v: number | undefined, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const height = num(p['height'], 1);
  const widthFactor = num(p['widthFactor'], 1);
  const halign = Math.trunc(num(p['halign'], 0));
  const valign = Math.trunc(num(p['valign'], 0));
  return {
    height: height > 0 ? height : 1,
    rotation: num(p['rotation'], 0),
    widthFactor: widthFactor > 0 ? widthFactor : 1,
    halign: halign >= 0 && halign < TEXT_HALIGN.length ? halign : 0,
    valign: valign >= 0 && valign < TEXT_VALIGN.length ? valign : 0,
  };
}

export function textLines(content: string): string[] {
  return content.split(/\r\n|\n|\r/);
}

/**
 * The text's approximate box (spec §2), as its four corners counter-clockwise from the lower left
 * of the unrotated box: width 0.6 × height × width factor per character of the longest line; the
 * first line one height tall, each further line 1.4 heights lower; placed by the alignment and
 * rotated about the anchor.
 */
export function textCorners(anchor: readonly [number, number], content: string, params: TextParams): Array<[number, number]> {
  const lines = textLines(content);
  const longest = Math.max(0, ...lines.map((l) => [...l].length));
  const h = params.height;
  const w = CHAR_WIDTH * h * params.widthFactor * longest;
  const total = h * (1 + LINE_SPACING * (lines.length - 1));
  const x0 = params.halign === 1 ? -w / 2 : params.halign === 2 ? -w : 0;
  // Local y: up is positive. Baseline: the first line sits on the anchor, the rest below it.
  const [y0, y1] =
    params.valign === 3 ? [-total, 0] : params.valign === 2 ? [-total / 2, total / 2] : params.valign === 1 ? [0, total] : [h - total, h];
  const t = (params.rotation * Math.PI) / 180;
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  const local: Array<[number, number]> = [
    [x0, y0],
    [x0 + w, y0],
    [x0 + w, y1],
    [x0, y1],
  ];
  return local.map(([x, y]) => [anchor[0] + x * cos - y * sin, anchor[1] + x * sin + y * cos]);
}

export function textBBox(anchor: readonly [number, number], content: string, params: TextParams): BBox {
  const c = textCorners(anchor, content, params);
  const xs = c.map((p) => p[0]);
  const ys = c.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Why a text may not be saved (spec §1, §5), or null. */
export function textProblem(content: unknown, params: Readonly<Record<string, number>> | undefined): string | null {
  if (typeof content !== 'string' || content.trim() === '') return 'A text needs some content.';
  if ([...content].length > TEXT_MAX_CHARS) return `A text may have at most ${TEXT_MAX_CHARS} characters.`;
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(content)) return 'A text may not contain control characters.';
  const p = params ?? {};
  const h = p['height'];
  if (typeof h !== 'number' || !Number.isFinite(h) || h <= 0 || h > 100_000) return 'The text height must be a positive number.';
  for (const k of ['rotation', 'widthFactor'] as const) {
    if (p[k] !== undefined && !Number.isFinite(p[k])) return `The text ${k} must be a number.`;
  }
  if (p['widthFactor'] !== undefined && !(p['widthFactor'] > 0 && p['widthFactor'] <= 100)) return 'The width factor must be between 0 and 100.';
  if (p['halign'] !== undefined && !(Number.isInteger(p['halign']) && p['halign'] >= 0 && p['halign'] < TEXT_HALIGN.length)) return 'Unknown horizontal alignment.';
  if (p['valign'] !== undefined && !(Number.isInteger(p['valign']) && p['valign'] >= 0 && p['valign'] < TEXT_VALIGN.length)) return 'Unknown vertical alignment.';
  return null;
}
