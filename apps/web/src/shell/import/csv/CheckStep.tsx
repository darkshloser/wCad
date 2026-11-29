// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { DuplicateMode } from '../../../import/csv.ts';
import { Progress, uploadDetail } from '../importParts.tsx';
import type { Check, Upload } from './wizardState.ts';

/** Step 4 of the CSV wizard (import spec §8.1): the server's check, then the import. */

export function CheckStep(props: {
  upload: Upload | null;
  fileSize: number;
  check: Check;
  invalidRows: 'skip' | 'reject';
  duplicates: DuplicateMode;
  onRetryUpload: () => void;
  onDownload: () => void;
}) {
  const { upload, check } = props;
  if (upload?.state === 'uploading') {
    return (
      <div className="import-step">
        <p>The file is still uploading; the check starts as soon as it is complete.</p>
        <Progress done={upload.progress?.sentBytes ?? 0} total={props.fileSize} detail={uploadDetail(upload.progress, props.fileSize, upload.started)} />
      </div>
    );
  }
  if (upload?.state === 'failed') {
    return (
      <div className="import-step">
        <p className="modal-error">The upload failed: {upload.error}</p>
        <button onClick={props.onRetryUpload}>Upload again</button>
      </div>
    );
  }
  if (check.state === 'failed') return <p className="modal-error">{check.error}</p>;
  if (check.state !== 'done') {
    return (
      <div className="import-step">
        <p>Checking every row of the file…</p>
        <Progress done={check.state === 'running' ? check.done : 0} total={check.state === 'running' ? check.total : 0} detail="Reading values, transforming coordinates and looking for duplicates." />
      </div>
    );
  }
  const a = check.analysis;
  const rejected = props.invalidRows === 'reject' && a.invalid > 0;
  const dupText = { 'keep-all': 'all kept', 'keep-first': 'later ones skipped', 'skip-all': 'all points of these groups skipped' }[props.duplicates];
  return (
    <div className="import-step">
      <h3>Import validation</h3>
      <table className="import-table csv-summary">
        <tbody>
          <tr>
            <td>Total records</td>
            <td className="num">{a.records.toLocaleString('en')}</td>
          </tr>
          <tr className="ok">
            <td>Valid records</td>
            <td className="num">{a.valid.toLocaleString('en')}</td>
          </tr>
          <tr className={a.invalid > 0 ? 'bad' : ''}>
            <td>Invalid records</td>
            <td className="num">{a.invalid.toLocaleString('en')}</td>
          </tr>
          <tr className={a.duplicates > 0 ? 'warn' : ''}>
            <td>Duplicate records {a.duplicates > 0 ? `(${dupText})` : ''}</td>
            <td className="num">{a.duplicates.toLocaleString('en')}</td>
          </tr>
          <tr>
            <td>
              <strong>Points to import</strong> → layer “{a.layer}”{a.layerIsNew ? ' (new)' : ''}
            </td>
            <td className="num">
              <strong>{a.willImport.toLocaleString('en')}</strong>
            </td>
          </tr>
        </tbody>
      </table>
      {a.skippedEmpty > 0 && <p className="muted-note">{a.skippedEmpty.toLocaleString('en')} empty rows skipped.</p>}
      {a.outsideArea && (
        <p className="import-note">
          Some points lie outside the area where {a.sourceCrs} is used. Check the coordinate system and the X/Y columns before importing.
        </p>
      )}
      {rejected && <p className="modal-error">“Reject the whole file” is chosen and the file has invalid rows: nothing will be imported. Go back to change the option or fix the file.</p>}
      {a.sourceCrs !== a.targetCrs && <p className="muted-note">Transformed from {a.sourceCrs} into the project’s {a.targetCrs}.</p>}
      {(a.invalid > 0 || a.duplicates > 0) && (
        <>
          {a.errors.length > 0 && (
            <details open={a.invalid <= 10}>
              <summary>
                {a.errorsTruncated ? `First ${a.errors.length} of ${a.invalid.toLocaleString('en')}` : a.invalid.toLocaleString('en')} invalid rows
              </summary>
              <table className="import-table">
                <tbody>
                  {a.errors.map((e) => (
                    <tr key={e.row}>
                      <td className="num">{e.row}</td>
                      <td>{e.reason}</td>
                      <td className="muted-note csv-line">{e.line}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
          <button className="link" onClick={props.onDownload}>
            Download the error report (all invalid and duplicate rows, CSV)
          </button>
        </>
      )}
    </div>
  );
}
