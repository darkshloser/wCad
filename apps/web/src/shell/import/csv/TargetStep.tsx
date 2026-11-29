// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { ProjectDetail } from '../../../data/api.ts';
import type { DuplicateMode } from '../../../import/csv.ts';

/** Step 3 of the CSV wizard (import spec §8.1): source CRS, target layer, duplicates, invalid rows. */

export function TargetStep(props: {
  project: ProjectDetail;
  candidates: ReadonlyArray<{ code: string; name: string; kind: string }>;
  ranked: readonly string[];
  mustConfirm: boolean;
  crs: string;
  onCrs: (c: string) => void;
  otherCrs: string;
  onOtherCrs: (c: string) => void;
  geographic: boolean;
  dms: boolean;
  onDms: (b: boolean) => void;
  layers: readonly string[];
  layer: string;
  onLayer: (l: string) => void;
  duplicates: DuplicateMode;
  onDuplicates: (d: DuplicateMode) => void;
  toleranceMm: string;
  onToleranceMm: (t: string) => void;
  invalidRows: 'skip' | 'reject';
  onInvalidRows: (m: 'skip' | 'reject') => void;
}) {
  const existing = props.layers.find((l) => l.trim().toLowerCase() === props.layer.trim().toLowerCase());
  return (
    <div className="import-step">
      <h3>Coordinate system of the file</h3>
      <select aria-label="Coordinate system of the file" value={props.crs} onChange={(e) => props.onCrs(e.target.value)}>
        <option value="">Choose…</option>
        {props.candidates.map((c) => (
          <option key={c.code} value={c.code}>
            {c.code} — {c.name}
            {c.code === props.project.crs ? ' (the project’s)' : ''}
            {props.ranked.includes(c.code) ? ' · fits the first rows' : ''}
          </option>
        ))}
        <option value="other">Other EPSG code…</option>
      </select>
      {props.crs === 'other' && (
        <input className="csv-epsg" placeholder="EPSG:32634" value={props.otherCrs} onChange={(e) => props.onOtherCrs(e.target.value)} aria-label="EPSG code" />
      )}
      <p className="muted-note">
        wCAD never assumes a coordinate system from the numbers alone.
        {props.mustConfirm && props.crs === '' ? ' Several systems fit the first rows — please choose the one the file uses.' : ''}
      </p>
      {props.geographic && (
        <label className="import-check">
          <input type="checkbox" checked={props.dms} onChange={(e) => props.onDms(e.target.checked)} />
          Longitude/latitude may be in degrees-minutes-seconds (24°44'42.4"E, 24 44 42.4, N42.1352)
        </label>
      )}
      <p>
        Destination: the project’s <strong>{props.project.crs}</strong>
        {props.crs && props.crs !== props.project.crs ? ' — the points will be transformed.' : '.'}
      </p>

      <h3>Target layer</h3>
      <input list="csv-layers" value={props.layer} onChange={(e) => props.onLayer(e.target.value)} aria-label="Target layer" maxLength={255} />
      <datalist id="csv-layers">
        {props.layers.map((l) => (
          <option key={l} value={l} />
        ))}
      </datalist>
      <p className="muted-note">{existing ? `Existing layer “${existing}”.` : 'A new layer will be created.'}</p>

      <h3>Duplicate points</h3>
      <p className="muted-note">
        Points closer than{' '}
        <input className="csv-tolerance" value={props.toleranceMm} onChange={(e) => props.onToleranceMm(e.target.value)} aria-label="Duplicate tolerance in millimetres" /> mm (after
        transformation) count as duplicates.
      </p>
      {(
        [
          ['keep-first', 'Keep the first point, skip the later ones'],
          ['keep-all', 'Keep all points'],
          ['skip-all', 'Skip every point of a duplicate group'],
        ] as const
      ).map(([v, label]) => (
        <label key={v} className="import-check">
          <input type="radio" name="csv-dups" checked={props.duplicates === v} onChange={() => props.onDuplicates(v)} />
          {label}
        </label>
      ))}

      <h3>Invalid rows</h3>
      <label className="import-check">
        <input type="radio" name="csv-invalid" checked={props.invalidRows === 'skip'} onChange={() => props.onInvalidRows('skip')} />
        Skip them and report them (with a downloadable error report)
      </label>
      <label className="import-check">
        <input type="radio" name="csv-invalid" checked={props.invalidRows === 'reject'} onChange={() => props.onInvalidRows('reject')} />
        Reject the whole file if any row is invalid
      </label>
    </div>
  );
}
