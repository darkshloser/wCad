// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { TEXT_MAX_CHARS, type TextParams } from '@wcad/store-contract';

/**
 * How texts are drawn (knowledge/text-spec.md §4). DOM-free so the rules are unit-tested; the
 * engine turns them into OpenLayers styles.
 */

/** Below this size on screen a text is not drawn (spec §1). */
export const TEXT_MIN_PX = 4;
/** Font size per text height: a CAD text height is the capital height, about 0.7 of the font size. */
export const FONT_PER_HEIGHT = 1.4;
/** Height of a new text until the user chooses another (spec §5). */
export const DEFAULT_TEXT_HEIGHT = 2.5;

/** The text's height on screen, in pixels. */
export function textPixels(height: number, resolution: number): number {
  return resolution > 0 ? height / resolution : 0;
}

export function textVisible(height: number, resolution: number): boolean {
  return textPixels(height, resolution) >= TEXT_MIN_PX;
}

/** The CSS font for a text at this resolution. */
export function textFont(height: number, resolution: number): string {
  return `${(textPixels(height, resolution) * FONT_PER_HEIGHT).toFixed(2)}px sans-serif`;
}

const OL_ALIGN = ['left', 'center', 'right'] as const;
const OL_BASELINE = ['alphabetic', 'bottom', 'middle', 'top'] as const;

/** OpenLayers text placement for the stored alignment and rotation. */
export function olTextPlacement(p: TextParams): {
  textAlign: (typeof OL_ALIGN)[number];
  textBaseline: (typeof OL_BASELINE)[number];
  /** Radians clockwise (OpenLayers) from degrees counter-clockwise (CAD). */
  rotation: number;
  scale: [number, number];
} {
  return {
    textAlign: OL_ALIGN[p.halign] ?? 'left',
    textBaseline: OL_BASELINE[p.valign] ?? 'alphabetic',
    rotation: -(p.rotation * Math.PI) / 180,
    scale: [p.widthFactor, 1],
  };
}

/** The Text tool's input (spec §5): trimmed content, height and rotation, or why not. */
export function parseTextInput(
  content: string,
  height: string,
  rotation: string,
): { ok: true; content: string; height: number; rotation: number } | { ok: false; problem: string } {
  const c = content.replace(/[\r\n]+/g, ' ').trim();
  if (!c) return { ok: false, problem: 'Type the text first.' };
  if ([...c].length > TEXT_MAX_CHARS) return { ok: false, problem: `At most ${TEXT_MAX_CHARS} characters.` };
  const h = Number(height.replace(',', '.'));
  if (!Number.isFinite(h) || h <= 0) return { ok: false, problem: 'The height must be a positive number.' };
  const r = rotation.trim() === '' ? 0 : Number(rotation.replace(',', '.'));
  if (!Number.isFinite(r)) return { ok: false, problem: 'The rotation must be a number of degrees.' };
  return { ok: true, content: c, height: h, rotation: ((r % 360) + 360) % 360 };
}
