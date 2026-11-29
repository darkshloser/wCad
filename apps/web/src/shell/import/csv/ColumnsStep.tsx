// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type CsvRole, ROLE_LABEL, preview } from '../../../import/csv.ts';

/** Step 2 of the CSV wizard (import spec §8.1): what each column is. */

export function ColumnsStep(props: {
  names: readonly string[];
  roles: CsvRole[];
  onRoles: (r: CsvRole[]) => void;
  view: ReturnType<typeof preview>;
  geographic: boolean;
  swapHint: boolean;
  crs: string;
}) {
  const set = (i: number, role: CsvRole) => {
    const next = [...props.roles];
    // X, Y, Z, Point ID and Description are unique: the column that had it becomes an attribute.
    if (['x', 'y', 'z', 'id', 'description'].includes(role)) next.forEach((r, k) => r === role && (next[k] = 'attribute'));
    next[i] = role;
    props.onRoles(next);
  };
  const ix = props.roles.indexOf('x');
  const iy = props.roles.indexOf('y');
  return (
    <div className="import-step">
      <p className="muted-note">
        Choose what each column holds. Column names are only a suggestion: X is not assumed to be longitude, nor Y latitude. Unmapped columns become attributes of the points, named after the column.
      </p>
      <table className="import-table csv-mapping">
        <thead>
          <tr>
            <th>Column</th>
            <th>Sample values</th>
            <th>Destination</th>
          </tr>
        </thead>
        <tbody>
          {props.names.map((n, i) => (
            <tr key={i}>
              <td>{n}</td>
              <td className="muted-note">
                {props.view.rows
                  .slice(0, 3)
                  .map((r) => r.fields[i] ?? '')
                  .join(' · ')}
              </td>
              <td>
                <select aria-label={`Destination of ${n}`} value={props.roles[i] ?? 'attribute'} onChange={(e) => set(i, e.target.value as CsvRole)}>
                  {(Object.keys(ROLE_LABEL) as CsvRole[]).map((r) => (
                    <option key={r} value={r}>
                      {r === 'x' && props.geographic ? 'X — longitude' : r === 'y' && props.geographic ? 'Y — latitude' : ROLE_LABEL[r]}
                    </option>
                  ))}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="import-actions left">
        <button
          disabled={ix < 0 || iy < 0}
          onClick={() => {
            const next = [...props.roles];
            next[ix] = 'y';
            next[iy] = 'x';
            props.onRoles(next);
          }}
        >
          Swap X ↔ Y
        </button>
      </div>
      {(ix < 0 || iy < 0) && <p className="import-note">Choose one X and one Y column.</p>}
      {props.swapHint && (
        <p className="import-note">
          As mapped, the first rows fall outside the area of {props.crs}, but they fit with X and Y swapped (in Bulgarian practice X is often the northing). Check the columns, or use Swap X ↔ Y.
        </p>
      )}
    </div>
  );
}
