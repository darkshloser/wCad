// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import { ELEMENT_PARAM_KEYS, type ElementRecord, codeToKind } from '@wcad/store-contract';
import type { PreparedCell } from './format.ts';

/**
 * EXPERIMENT (2026-11-30): the records of a prepared cell, the same as decodeElements gives,
 * except that `coords` is built from the flat array only when something reads it (snapping,
 * editing, Properties) — drawing uses the prepared display coordinates instead.
 */
export function preparedRecords(p: PreparedCell, projectId: string): ElementRecord[] {
  const out = new Array<ElementRecord>(p.count);
  const texts = new Map<number, string>();
  p.textIdx.forEach((n, k) => texts.set(n, p.texts[k]!));
  const blocks = new Map<number, number>();
  p.blockIdx.forEach((n, k) => blocks.set(n, k));
  let custom = 0;
  for (let i = 0; i < p.count; i++) {
    let params: Record<string, number> | undefined;
    if (p.flags[i]! & 2) {
      params = {};
      for (let k = p.paramStart[i]!; k < p.paramStart[i + 1]!; k++) {
        const key = p.paramKey[k]!;
        params[key === 255 ? p.customNames[custom++]! : ELEMENT_PARAM_KEYS[key]!] = p.paramVal[k]!;
      }
    }
    const bbox: BBox = [p.bbox[i * 4]!, p.bbox[i * 4 + 1]!, p.bbox[i * 4 + 2]!, p.bbox[i * 4 + 3]!];
    const text = texts.get(i);
    const block = blocks.get(i);
    const rec: Record<string, unknown> = {
      id: p.ids[i]!,
      projectId,
      layerId: p.layers[i]!,
      kind: codeToKind(p.kinds[i]!),
      crs: p.crs,
      get coords(): number[][] {
        const v = exactCoords(p, i);
        Object.defineProperty(this, 'coords', { value: v, writable: true, enumerable: true, configurable: true });
        return v;
      },
      set coords(v: number[][]) {
        Object.defineProperty(this, 'coords', { value: v, writable: true, enumerable: true, configurable: true });
      },
      ...(params ? { params } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(block !== undefined ? { blockId: p.blockIds[block]!, transform: Array.from(p.transforms.subarray(block * 6, block * 6 + 6)) } : {}),
      version: p.versions[i]!,
      bbox,
    };
    out[i] = rec as unknown as ElementRecord;
  }
  return out;
}

function exactCoords(p: PreparedCell, i: number): number[][] {
  const dim = p.flags[i]! & 1 ? 3 : 2;
  const a = p.exactStart[i]!;
  const n = (p.exactStart[i + 1]! - a) / dim;
  const coords = new Array<number[]>(n);
  for (let k = 0; k < n; k++) {
    const o = a + k * dim;
    coords[k] = dim === 3 ? [p.exact[o]!, p.exact[o + 1]!, p.exact[o + 2]!] : [p.exact[o]!, p.exact[o + 1]!];
  }
  return coords;
}
