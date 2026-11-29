// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useState } from 'react';
import { type CsvEncoding, type CsvRole, DELIMITERS, ENCODINGS, ROLE_LABEL, preview } from '../../../import/csv.ts';
import type { Parsing } from './wizardState.ts';

/** Step 1 of the CSV wizard (import spec §8.1): the file, its format, and a live preview. */

export function PickCsv(props: { onFile: (f: File) => void }) {
  const [over, setOver] = useState(false);
  return (
    <div
      className={`import-drop ${over ? 'over' : ''}`}
      onDragOver={(e) => (e.preventDefault(), setOver(true))}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const f = e.dataTransfer.files[0];
        if (f) props.onFile(f);
      }}
    >
      <p>Drop a CSV, TXT or TSV file here, or</p>
      <label className="primary-button">
        Choose a file…
        <input
          type="file"
          accept=".csv,.txt,.tsv,text/csv,text/plain"
          hidden
          aria-label="CSV or TXT file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) props.onFile(f);
          }}
        />
      </label>
      <p className="muted-note">One point per row. Any separator, column names and encoding; you map the columns in the next steps.</p>
    </div>
  );
}

export function FileStep(props: {
  parsing: Parsing;
  onParsing: (p: Partial<Parsing>) => void;
  view: ReturnType<typeof preview>;
  names: readonly string[];
  roles: readonly CsvRole[];
}) {
  const p = props.parsing;
  const known = DELIMITERS.some((d) => d.value === p.delimiter);
  return (
    <div className="import-step">
      <div className="csv-grid">
        <label>
          Column separator
          <select value={known ? p.delimiter : 'custom'} onChange={(e) => props.onParsing({ delimiter: e.target.value === 'custom' ? '#' : e.target.value })}>
            {DELIMITERS.map((d) => (
              <option key={d.label} value={d.value}>
                {d.label}
              </option>
            ))}
            <option value="custom">Other…</option>
          </select>
          {!known && (
            <input
              className="csv-custom"
              maxLength={1}
              value={p.delimiter}
              aria-label="Custom separator"
              onChange={(e) => e.target.value && props.onParsing({ delimiter: e.target.value })}
            />
          )}
        </label>
        <label>
          Text qualifier
          <select value={p.qualifier} onChange={(e) => props.onParsing({ qualifier: e.target.value as Parsing['qualifier'] })}>
            <option value={'"'}>Double quote (")</option>
            <option value="'">Single quote (')</option>
            <option value="">None</option>
          </select>
        </label>
        <label>
          Encoding
          <select value={p.encoding} onChange={(e) => props.onParsing({ encoding: e.target.value as CsvEncoding })}>
            {ENCODINGS.map((e) => (
              <option key={e.value} value={e.value}>
                {e.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Decimal separator
          <select value={p.decimal} onChange={(e) => props.onParsing({ decimal: e.target.value as '.' | ',' })}>
            <option value=".">Point (125.40)</option>
            <option value=",">Comma (125,40)</option>
          </select>
        </label>
        <label className="import-check">
          <input type="checkbox" checked={p.header} onChange={(e) => props.onParsing({ header: e.target.checked })} />
          First row contains headers
        </label>
        <label className="import-check">
          <input type="checkbox" checked={p.skipEmpty} onChange={(e) => props.onParsing({ skipEmpty: e.target.checked })} />
          Skip empty rows
        </label>
      </div>
      {p.decimal === p.delimiter && !p.qualifier && <p className="import-note">With "," as both separator and decimal mark, values must be quoted: choose a text qualifier.</p>}
      <h3>Data preview</h3>
      <PreviewTable view={props.view} names={props.names} roles={props.roles} />
    </div>
  );
}

export function PreviewTable(props: { view: ReturnType<typeof preview>; names: readonly string[]; roles: readonly CsvRole[] }) {
  const cols = props.names.length;
  return (
    <div className="csv-preview">
      <table className="import-table">
        <thead>
          <tr>
            <th>Row</th>
            {props.names.map((n, i) => (
              <th key={i} className={props.roles[i] === 'skip' ? 'skip' : ''}>
                {n}
                {props.roles[i] && props.roles[i] !== 'attribute' && <span className="csv-role"> {ROLE_LABEL[props.roles[i]!]}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.view.rows.map((r) => (
            <tr key={r.line} className={r.problem ? 'warn' : ''} title={r.problem ?? ''}>
              <td className="num">{r.line}</td>
              {Array.from({ length: cols }, (_, i) => (
                <td key={i} className={['x', 'y', 'z'].includes(props.roles[i] ?? '') ? 'num' : ''}>
                  {r.fields[i] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {props.view.rows.length === 0 && <p className="muted-note">No data rows in the first part of the file.</p>}
      {props.view.rows.some((r) => r.problem) && <p className="import-note">Rows in orange would be skipped: {props.view.rows.find((r) => r.problem)!.problem}.</p>}
    </div>
  );
}
