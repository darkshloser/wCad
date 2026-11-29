// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { FeatureLike } from 'ol/Feature';
import type { Point } from 'ol/geom';
import { Fill, Stroke, Style, Text as TextStyle } from 'ol/style';
import { type ElementRecord, textParams } from '@wcad/store-contract';
import { olTextPlacement, textFont, textVisible } from '../rules/textRules.ts';
import { SELECT_COLOR } from './styles.ts';

/** What the text style needs to know about the editable copy and the selection. */
export interface TextStyleState {
  record(id: string): ElementRecord | undefined;
  isSelected(id: string): boolean;
  /** Hovered, or the target of an open menu. */
  isHighlighted(id: string): boolean;
}

/**
 * A text's look at this zoom (text spec §4): drawn at its anchor in drawing units, hidden below
 * 4 pixels; a selected or hovered text also shows its box.
 */
export function textStyleFunction(state: TextStyleState) {
  return (feature: FeatureLike, resolution: number): Style[] | undefined => {
    const id = feature.get('elementId') as string | undefined;
    const rec = id ? state.record(id) : undefined;
    // A text inside a block carries its own content and parameters (block-management spec §4).
    const blockText = feature.get('blockText') as { text: string; params: Record<string, number> } | undefined;
    if (!rec || (rec.kind !== 'text' && !blockText)) return undefined;
    const p = textParams(blockText ? blockText.params : rec.params);
    const content = blockText ? blockText.text : (rec.text ?? '');
    const selected = state.isSelected(rec.id);
    const hover = state.isHighlighted(rec.id);
    const color = selected ? SELECT_COLOR : hover ? '#3b82f6' : '#2b6cb0';
    const styles: Style[] = [];
    if (selected || hover) {
      styles.push(new Style({ stroke: new Stroke({ color, width: selected ? 2 : 1, lineDash: [4, 3] }) }));
    }
    if (textVisible(p.height, resolution)) {
      const place = olTextPlacement(p);
      styles.push(
        new Style({
          geometry: feature.get('anchor') as Point,
          text: new TextStyle({
            text: content,
            font: textFont(p.height, resolution),
            textAlign: place.textAlign,
            textBaseline: place.textBaseline,
            rotation: place.rotation,
            scale: place.scale,
            rotateWithView: true,
            overflow: true,
            fill: new Fill({ color }),
          }),
        }),
      );
    }
    return styles;
  };
}
