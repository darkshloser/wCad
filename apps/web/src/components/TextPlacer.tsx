// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useState } from 'react';
import { TEXT_MAX_CHARS } from '@wcad/store-contract';
import { DEFAULT_TEXT_HEIGHT, parseTextInput } from '../map/rules/textRules.ts';

const HEIGHT_KEY = 'wcad.textHeight';

/** The height last used for a new text in this browser (text spec §5), else 2.5. */
export function lastTextHeight(): number {
  try {
    const v = Number(localStorage.getItem(HEIGHT_KEY));
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_TEXT_HEIGHT;
  } catch {
    return DEFAULT_TEXT_HEIGHT;
  }
}

export function rememberTextHeight(height: number): void {
  try {
    localStorage.setItem(HEIGHT_KEY, String(height));
  } catch {
    // Private mode: the default is used next time.
  }
}

/**
 * The Text tool's input box (text spec §5), at the clicked point: the text (up to 100 characters),
 * height and rotation. Enter saves, Esc cancels.
 */
export function TextPlacer(props: {
  pixel: readonly [number, number];
  onSave: (content: string, height: number, rotation: number) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [content, setContent] = useState('');
  const [height, setHeight] = useState(String(lastTextHeight()));
  const [rotation, setRotation] = useState('0');
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const parsed = parseTextInput(content, height, rotation);
    if (!parsed.ok) {
      setProblem(parsed.problem);
      return;
    }
    setSaving(true);
    const err = await props.onSave(parsed.content, parsed.height, parsed.rotation);
    setSaving(false);
    if (err) setProblem(err);
  };
  const keys = (e: React.KeyboardEvent) => {
    // The map's own keys (Esc, Del, Backspace) must not act while typing.
    e.stopPropagation();
    if (e.key === 'Enter') void save();
    if (e.key === 'Escape') props.onCancel();
  };

  return (
    <div className="text-placer" style={{ left: props.pixel[0], top: props.pixel[1] }} onKeyDown={keys} role="dialog" aria-label="New text">
      <input
        autoFocus
        aria-label="Text"
        placeholder="Text"
        maxLength={TEXT_MAX_CHARS}
        value={content}
        onChange={(e) => (setContent(e.target.value), setProblem(null))}
        autoComplete="off"
        spellCheck={false}
      />
      <label>
        Height
        <input aria-label="Text height" inputMode="decimal" value={height} onChange={(e) => setHeight(e.target.value)} />
      </label>
      <label>
        Rotation °
        <input aria-label="Text rotation" inputMode="decimal" value={rotation} onChange={(e) => setRotation(e.target.value)} />
      </label>
      <span className="text-count">
        {[...content].length}/{TEXT_MAX_CHARS}
      </span>
      <button className="primary" disabled={saving} onClick={() => void save()}>
        Save
      </button>
      <button onClick={props.onCancel}>Cancel</button>
      {problem && <p className="error">{problem}</p>}
    </div>
  );
}
