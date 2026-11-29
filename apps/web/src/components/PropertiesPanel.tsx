// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useEffect, useState } from 'react';
import { type ElementRecord, TEXT_HALIGN, TEXT_MAX_CHARS, TEXT_VALIGN, textParams } from '@wcad/store-contract';
import { parseTextInput } from '../map/rules/textRules.ts';

/**
 * Element properties plus the free-form JSON metadata editor.
 *
 * Metadata is fetched lazily by the caller when the panel opens and is never carried on the
 * render path (architecture doc section 10).
 */
export function PropertiesPanel(props: {
  element: ElementRecord | null;
  axisLabels: readonly [string, string, string];
  onClose: () => void;
  onSaveMetadata: (id: string, metadata: Record<string, unknown>) => Promise<void>;
  /** Saves a text's content and parameters (text spec §5); resolves with a problem or null. */
  onSaveText?: (id: string, content: string, params: Record<string, number>) => Promise<string | null>;
  /** False for a Geometry viewer: attributes are neither fetched nor shown. */
  attributesVisible?: boolean;
  /** False for read-only roles. */
  editable?: boolean;
  /** A block reference's block name and ATTRIB values (null when not visible to this role). */
  block?: { name: string | null; attributes: ReadonlyArray<{ tag: string; value: string }> | null } | null;
  /** Owners only see ATTRIB values (block-management spec §5). */
  blockAttributesVisible?: boolean;
}) {
  const attributesVisible = props.attributesVisible ?? true;
  const editable = props.editable ?? true;
  const { element, axisLabels } = props;
  const [text, setText] = useState('{}');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setText(JSON.stringify(element?.metadata ?? {}, null, 2));
    setError(null);
  }, [element?.id, element?.version]);

  if (!element) return null;

  const save = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      setError('Metadata must be a JSON object.');
      return;
    }
    setError(null);
    void props.onSaveMetadata(element.id, parsed as Record<string, unknown>);
  };

  return (
    <aside className="properties">
      <div className="properties-header">
        <h2>Properties</h2>
        <button onClick={props.onClose}>×</button>
      </div>

      <dl>
        <dt>Id</dt>
        <dd>{element.id}</dd>
        <dt>Type</dt>
        <dd>{element.kind}</dd>
        <dt>Layer</dt>
        <dd>{element.layerId}</dd>
        <dt>CRS</dt>
        <dd>{element.crs}</dd>
        <dt>Version</dt>
        <dd>{element.version}</dd>
        <dt>Vertices</dt>
        <dd>{element.coords.length}</dd>
      </dl>

      {element.kind === 'text' && <TextSection element={element} editable={editable} onSave={props.onSaveText} />}
      {element.kind === 'insert' && <BlockSection element={element} block={props.block ?? null} attributesVisible={props.blockAttributesVisible ?? false} />}

      {element.params && element.kind !== 'text' && (
        <>
          <h3>Parametric definition</h3>
          <table className="params">
            <tbody>
              {Object.entries(element.params).map(([k, v]) => (
                <tr key={k}>
                  <td>{k}</td>
                  <td>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h3>Coordinates ({axisLabels.join(' / ')})</h3>
      <div className="coords">
        {element.coords.slice(0, 20).map((c, i) => (
          <div key={i}>
            {/* Full precision, deliberately: this is authoritative float64 data, not a display value. */}
            {c.map((v) => v.toPrecision(12)).join('   ')}
          </div>
        ))}
        {element.coords.length > 20 && <div>… {element.coords.length - 20} more</div>}
      </div>

      <h3>Attributes (JSON)</h3>
      {attributesVisible ? (
        <>
          <textarea value={text} readOnly={!editable} onChange={(e) => setText(e.target.value)} spellCheck={false} rows={12} />
          {error && <p className="error">{error}</p>}
          {editable && (
            <button className="primary" onClick={save}>
              Save attributes
            </button>
          )}
        </>
      ) : (
        <p className="muted-note">Your role (Geometry viewer) does not include access to attributes.</p>
      )}
    </aside>
  );
}

const HALIGN_LABEL = { left: 'Left', center: 'Centre', right: 'Right' } as const;
const VALIGN_LABEL = { baseline: 'Baseline', bottom: 'Bottom', middle: 'Middle', top: 'Top' } as const;

/** Content, height, rotation and alignment of a text (text spec §5). */
function TextSection(props: {
  element: ElementRecord;
  editable: boolean;
  onSave: ((id: string, content: string, params: Record<string, number>) => Promise<string | null>) | undefined;
}) {
  const p = textParams(props.element.params);
  const [content, setContent] = useState(props.element.text ?? '');
  const [height, setHeight] = useState(String(p.height));
  const [rotation, setRotation] = useState(String(p.rotation));
  const [halign, setHalign] = useState(p.halign);
  const [valign, setValign] = useState(p.valign);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    const q = textParams(props.element.params);
    setContent(props.element.text ?? '');
    setHeight(String(q.height));
    setRotation(String(q.rotation));
    setHalign(q.halign);
    setValign(q.valign);
    setProblem(null);
  }, [props.element.id, props.element.version]);

  const save = async () => {
    const parsed = parseTextInput(content, height, rotation);
    if (!parsed.ok) {
      setProblem(parsed.problem);
      return;
    }
    if (!props.onSave) return;
    const err = await props.onSave(props.element.id, parsed.content, {
      height: parsed.height,
      rotation: parsed.rotation,
      widthFactor: p.widthFactor,
      halign,
      valign,
    });
    setProblem(err);
  };
  const ro = !props.editable || !props.onSave;
  return (
    <>
      <h3>Text</h3>
      <div className="text-edit">
        <span>Content</span>
        <input aria-label="Text content" value={content} maxLength={Math.max(TEXT_MAX_CHARS, content.length)} readOnly={ro} onChange={(e) => setContent(e.target.value)} />
        <span>Height</span>
        <input aria-label="Text height" inputMode="decimal" value={height} readOnly={ro} onChange={(e) => setHeight(e.target.value)} />
        <span>Rotation °</span>
        <input aria-label="Text rotation" inputMode="decimal" value={rotation} readOnly={ro} onChange={(e) => setRotation(e.target.value)} />
        <span>Horizontal</span>
        <select aria-label="Horizontal alignment" value={halign} disabled={ro} onChange={(e) => setHalign(Number(e.target.value))}>
          {TEXT_HALIGN.map((a, i) => (
            <option key={a} value={i}>
              {HALIGN_LABEL[a]}
            </option>
          ))}
        </select>
        <span>Vertical</span>
        <select aria-label="Vertical alignment" value={valign} disabled={ro} onChange={(e) => setValign(Number(e.target.value))}>
          {TEXT_VALIGN.map((a, i) => (
            <option key={a} value={i}>
              {VALIGN_LABEL[a]}
            </option>
          ))}
        </select>
      </div>
      {problem && <p className="error">{problem}</p>}
      {!ro && (
        <button className="primary" onClick={() => void save()}>
          Save text
        </button>
      )}
    </>
  );
}

/**
 * A block reference (block-management spec §6): its block, insertion point, rotation and scales,
 * and — for Owners only — its ATTRIB values, apart from the attribute JSON.
 */
function BlockSection(props: {
  element: ElementRecord;
  block: { name: string | null; attributes: ReadonlyArray<{ tag: string; value: string }> | null } | null;
  attributesVisible: boolean;
}) {
  const ref = (props.element.blockRef ?? {}) as Record<string, unknown>;
  const num = (k: string, d: number) => (typeof ref[k] === 'number' ? (ref[k] as number) : d);
  const p = props.element.coords[0] ?? [];
  const grid = ref['minsert'] as { row: number; column: number } | undefined;
  return (
    <>
      <h3>Block</h3>
      <dl>
        <dt>Block</dt>
        <dd>{props.block?.name ?? '…'}</dd>
        <dt>Insertion point</dt>
        <dd>{[p[0], p[1], p[2] ?? 0].map((v) => (v ?? 0).toPrecision(12)).join('   ')}</dd>
        <dt>Rotation</dt>
        <dd>{num('rotation', 0).toFixed(4)}°</dd>
        <dt>Scale X / Y / Z</dt>
        <dd>
          {num('xscale', 1)} / {num('yscale', 1)} / {num('zscale', 1)}
        </dd>
        {grid && (
          <>
            <dt>Grid copy</dt>
            <dd>
              row {grid.row + 1}, column {grid.column + 1}
            </dd>
          </>
        )}
      </dl>
      <h3>Block attributes</h3>
      {!props.attributesVisible ? (
        <p className="muted-note">Block attribute values are visible to project owners only.</p>
      ) : props.block?.attributes && props.block.attributes.length > 0 ? (
        <table className="params block-attrs">
          <tbody>
            {props.block.attributes.map((a, i) => (
              <tr key={`${a.tag}-${i}`}>
                <td>{a.tag}</td>
                <td>{a.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted-note">This block reference has no attribute values.</p>
      )}
    </>
  );
}

