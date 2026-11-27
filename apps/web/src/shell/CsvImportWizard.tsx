// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useEffect, useMemo, useRef, useState } from 'react';
import { defaultRegistry } from '@wcad/geo-core';
import { type Api, ApiError, type CsvAnalysis, type ProjectDetail } from '../auth/api.ts';
import { type UploadProgress, uploadForImport } from '../auth/upload.ts';
import {
  type CsvEncoding,
  type CsvOptions,
  type CsvRole,
  DELIMITERS,
  type DuplicateMode,
  ENCODINGS,
  ROLE_LABEL,
  columnNames,
  detectDecimal,
  detectDelimiter,
  detectEncoding,
  detectHeader,
  guessRoles,
  preview,
  sampleLines,
  splitLine,
  suggestSwap,
} from '../import/csv.ts';
import { fileProblem, formatBytes, progressPercent, suggestCrs } from '../import/importRules.ts';
import { Progress, uploadDetail } from './importParts.tsx';

const MAX_BYTES = 4 * 1024 ** 3;
/** The start of the file read in the browser for detection and the preview. */
const SAMPLE_BYTES = 512 * 1024;
const POLL_MS = 1500;
const STEPS = ['File and format', 'Columns', 'Coordinates and layer', 'Check and import'] as const;

type Upload =
  | { state: 'uploading'; progress: UploadProgress | null; started: number }
  | { state: 'done'; importId: string }
  | { state: 'failed'; error: string };

type Check = { state: 'idle' } | { state: 'running'; done: number; total: number } | { state: 'done'; analysis: CsvAnalysis; key: string } | { state: 'failed'; error: string };

interface Parsing {
  encoding: CsvEncoding;
  delimiter: string;
  qualifier: '"' | "'" | '';
  decimal: '.' | ',';
  header: boolean;
  skipEmpty: boolean;
}

/**
 * CSV / TXT point import wizard (knowledge/import-into-project-spec.md §8.1): file and format,
 * columns, coordinates and layer, then a full check on the server before anything is written.
 * The file uploads in the background from the moment it is chosen.
 */
export function CsvImportWizard(props: {
  api: Api;
  project: ProjectDetail;
  initialFile: File | null;
  onClose: () => void;
  onBack: () => void;
  onStarted: (importId: string) => void;
}) {
  const { api, project } = props;
  const [file, setFile] = useState<File | null>(null);
  const [sample, setSample] = useState<{ bytes: Uint8Array; whole: boolean } | null>(null);
  const [upload, setUpload] = useState<Upload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [parsing, setParsing] = useState<Parsing | null>(null);
  const [roles, setRoles] = useState<CsvRole[]>([]);
  const [crs, setCrs] = useState('');
  const [otherCrs, setOtherCrs] = useState('');
  const [dms, setDms] = useState(true);
  const [layers, setLayers] = useState<string[]>([]);
  const [layer, setLayer] = useState('');
  const [duplicates, setDuplicates] = useState<DuplicateMode>('keep-first');
  const [toleranceMm, setToleranceMm] = useState('1');
  const [invalidRows, setInvalidRows] = useState<'skip' | 'reject'>('skip');
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const [starting, setStarting] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const importIdRef = useRef<string | null>(null);
  const startedRef = useRef(false);
  const [, setTick] = useState(0);

  useEffect(() => {
    void api
      .layers(project.id)
      .then((l) => setLayers(l.map((x) => x.name)))
      .catch(() => undefined);
    if (props.initialFile) void choose(props.initialFile);
    return () => abort.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Elapsed time keeps moving while uploading.
  useEffect(() => {
    if (upload?.state !== 'uploading') return;
    const t = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [upload?.state]);

  const choose = async (f: File) => {
    const problem = fileProblem(f, MAX_BYTES, 'csv');
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    const bytes = new Uint8Array(await f.slice(0, SAMPLE_BYTES).arrayBuffer());
    const whole = f.size <= SAMPLE_BYTES;
    const encoding = detectEncoding(bytes);
    const lines = sampleLines(bytes, encoding, whole);
    const delimiter = /\.tsv$/i.test(f.name) ? '\t' : detectDelimiter(lines);
    const rows = lines.filter((l) => l.trim() !== '').slice(0, 50).map((l) => splitLine(l, delimiter, '"'));
    const decimal = detectDecimal(rows, delimiter);
    setFile(f);
    setSample({ bytes, whole });
    setParsing({ encoding, delimiter, qualifier: '"', decimal, header: detectHeader(rows, decimal), skipEmpty: true });
    setLayer(f.name.replace(/\.[^.]+$/, '').slice(0, 100) || 'Points');
    setStep(0);
    startUpload(f);
  };

  const startUpload = (f: File) => {
    abort.current?.abort();
    abort.current = new AbortController();
    const started = performance.now();
    setUpload({ state: 'uploading', progress: null, started });
    uploadForImport(api, project.id, f, {
      signal: abort.current.signal,
      onProgress: (p) => setUpload((u) => (u?.state === 'uploading' ? { ...u, progress: p } : u)),
    })
      .then((importId) => {
        importIdRef.current = importId;
        setUpload({ state: 'done', importId });
      })
      .catch((err: Error) => {
        if (err.name !== 'AbortError') setUpload({ state: 'failed', error: err instanceof ApiError ? err.message : err.message });
      });
  };

  const lines = useMemo(() => (sample && parsing ? sampleLines(sample.bytes, parsing.encoding, sample.whole) : []), [sample, parsing?.encoding]);

  // Roles are re-suggested whenever the way lines split changes; the user edits them after.
  const structure = parsing ? `${parsing.encoding}|${parsing.delimiter}|${parsing.qualifier}|${parsing.header}|${parsing.decimal}` : '';
  const base = useMemo(() => {
    if (!parsing) return null;
    const p = preview(lines, { ...parsing, dms: false, columns: [] }, false, 50);
    const names = columnNames(p.header, p.columnCount);
    return { names, rows: p.rows.map((r) => r.fields) };
  }, [structure, lines]); // eslint-disable-line react-hooks/exhaustive-deps
  const [geographicNames, setGeographicNames] = useState(false);
  useEffect(() => {
    if (!base || !parsing) return;
    const g = guessRoles(base.names, base.rows, parsing.decimal);
    setRoles(g.roles);
    setGeographicNames(g.geographic);
  }, [base]); // eslint-disable-line react-hooks/exhaustive-deps

  const candidates = useMemo(
    () => defaultRegistry.list().filter((d) => d.kind !== 'local').map((d) => ({ code: d.code, name: d.name, extent: d.extent as [number, number, number, number], kind: d.kind })),
    [],
  );
  const sourceCrs = crs === 'other' ? otherCrs.trim().toUpperCase() : crs;
  const crsDef = candidates.find((c) => c.code === sourceCrs);
  // A code outside the registry: the server knows; DMS stays possible.
  const geographic = crsDef ? crsDef.kind === 'geographic' : crs === 'other' && sourceCrs === 'EPSG:4326';
  const names = base?.names ?? [];
  const complete = roles.length === names.length && roles.filter((r) => r === 'x').length === 1 && roles.filter((r) => r === 'y').length === 1;

  const view = useMemo(
    () => (parsing ? preview(lines, { ...parsing, dms: dms && (geographic || crs === 'other'), columns: roles }, geographic || (crs === '' && geographicNames)) : null),
    [lines, parsing, roles, dms, geographic, crs, geographicNames],
  );
  const samplePoints = useMemo(() => (view ? view.rows.filter((r) => r.x !== null && r.y !== null).map((r) => [r.x!, r.y!] as const) : []), [view]);
  const suggestion = useMemo(() => {
    if (samplePoints.length === 0) return null;
    const xs = samplePoints.map((p) => p[0]);
    const ys = samplePoints.map((p) => p[1]);
    return suggestCrs([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], project.crs, candidates);
  }, [samplePoints, project.crs, candidates]);
  const swapHint = crsDef ? suggestSwap(samplePoints, crsDef.extent) : false;

  // Propose a CRS once columns are known; never on a guess when several fit (spec §8.1 step 3).
  useEffect(() => {
    if (crs !== '' || !suggestion) return;
    if (!suggestion.mustConfirm && suggestion.ranked[0]) setCrs(suggestion.ranked[0]);
  }, [suggestion]); // eslint-disable-line react-hooks/exhaustive-deps

  const options: CsvOptions | null =
    parsing && complete
      ? {
          ...parsing,
          columns: roles,
          names,
          // The worker applies DMS only to a geographic CRS, whatever this says.
          dms,
          layer: layer.trim(),
          duplicates,
          tolerance: Math.max(0.000001, Number(toleranceMm.replace(',', '.')) / 1000 || 0.001),
          invalidRows,
        }
      : null;
  const optionsKey = options ? JSON.stringify([sourceCrs, options]) : '';
  const importId = upload?.state === 'done' ? upload.importId : null;

  // Step 4: check the whole file on the server whenever the options differ from the last check.
  useEffect(() => {
    if (step !== 3 || !importId || !options || !/^EPSG:\d{4,6}$/.test(sourceCrs)) return;
    if (check.state === 'done' && check.key === optionsKey) return;
    if (check.state === 'running') return;
    let stop = false;
    setCheck({ state: 'running', done: 0, total: 0 });
    const poll = async () => {
      if (stop) return;
      try {
        const info = await api.importInfo(project.id, importId);
        if (stop) return;
        if (info.status === 'ready' && info.analysis) setCheck({ state: 'done', analysis: info.analysis as unknown as CsvAnalysis, key: optionsKey });
        else if (info.status === 'analysis_failed') setCheck({ state: 'failed', error: info.report?.error ?? 'The file could not be checked.' });
        else {
          setCheck({ state: 'running', done: info.progress.done, total: info.progress.total });
          window.setTimeout(() => void poll(), POLL_MS);
        }
      } catch (err) {
        if (!stop) window.setTimeout(() => void poll(), POLL_MS * 2);
        setError((err as Error).message);
      }
    };
    api
      .analyseImport(project.id, importId, sourceCrs, options)
      .then(() => window.setTimeout(() => void poll(), 500))
      .catch((err: Error) => setCheck({ state: 'failed', error: err.message }));
    return () => {
      stop = true;
    };
  }, [step, importId, optionsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => {
    if (upload?.state === 'uploading' && !window.confirm('Stop the upload? What was sent so far is discarded.')) return;
    abort.current?.abort();
    // Not started: nothing to keep — the uploaded file is deleted with the cancelled import.
    if (importIdRef.current && !startedRef.current) void api.cancelImport(project.id, importIdRef.current).catch(() => undefined);
    props.onClose();
  };

  const start = async () => {
    if (!importId || check.state !== 'done') return;
    setStarting(true);
    try {
      await api.startImport(project.id, importId, sourceCrs, true);
      startedRef.current = true;
      props.onStarted(importId);
      props.onClose();
    } catch (err) {
      setError((err as Error).message);
      setStarting(false);
    }
  };

  const canNext = [parsing !== null && (view?.columnCount ?? 0) >= 2, complete, /^EPSG:\d{4,6}$/.test(sourceCrs) && layer.trim() !== ''][step] ?? false;

  return (
    <div className="modal-backdrop">
      <section className="modal import-dialog csv-wizard" role="dialog" aria-modal="true" aria-labelledby="import-title">
        <header className="modal-header">
          <h2 id="import-title">Import points into “{project.name}”</h2>
          <button onClick={close} aria-label="Close">
            ×
          </button>
        </header>
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}

        {!file ? (
          <>
            <PickCsv onFile={(f) => void choose(f)} />
            <div className="import-actions">
              <button onClick={props.onBack}>← Other format</button>
            </div>
          </>
        ) : (
          <>
            <ol className="wizard-steps">
              {STEPS.map((s, i) => (
                <li key={s} className={i === step ? 'current' : i < step ? 'done' : ''}>
                  {i + 1}. {s}
                </li>
              ))}
            </ol>
            <div className="csv-file">
              <strong>{file.name}</strong> · {formatBytes(file.size)} ·{' '}
              {upload?.state === 'uploading'
                ? `uploading ${progressPercent(upload.progress?.sentBytes ?? 0, file.size) ?? 0} %`
                : upload?.state === 'done'
                  ? 'uploaded'
                  : upload?.state === 'failed'
                    ? 'upload failed'
                    : ''}
            </div>

            {step === 0 && parsing && view && (
              <FileStep parsing={parsing} onParsing={(p) => setParsing({ ...parsing, ...p })} view={view} names={names} roles={roles} />
            )}
            {step === 1 && view && (
              <ColumnsStep
                names={names}
                roles={roles}
                onRoles={setRoles}
                view={view}
                geographic={geographic}
                swapHint={swapHint}
                crs={sourceCrs}
              />
            )}
            {step === 2 && (
              <TargetStep
                project={project}
                candidates={candidates}
                ranked={suggestion?.ranked ?? []}
                mustConfirm={suggestion?.mustConfirm ?? true}
                crs={crs}
                onCrs={setCrs}
                otherCrs={otherCrs}
                onOtherCrs={setOtherCrs}
                geographic={geographic}
                dms={dms}
                onDms={setDms}
                layers={layers}
                layer={layer}
                onLayer={setLayer}
                duplicates={duplicates}
                onDuplicates={setDuplicates}
                toleranceMm={toleranceMm}
                onToleranceMm={setToleranceMm}
                invalidRows={invalidRows}
                onInvalidRows={setInvalidRows}
              />
            )}
            {step === 3 && (
              <CheckStep
                upload={upload}
                fileSize={file.size}
                check={check}
                invalidRows={invalidRows}
                duplicates={duplicates}
                onRetryUpload={() => startUpload(file)}
                onDownload={async () => {
                  if (!importId) return;
                  try {
                    const blob = await api.errorReport(project.id, importId);
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = `${file.name.replace(/\.[^.]+$/, '')}-errors.csv`;
                    a.click();
                    URL.revokeObjectURL(a.href);
                  } catch (err) {
                    setError((err as Error).message);
                  }
                }}
              />
            )}

            <div className="import-actions">
              <button onClick={close}>Cancel</button>
              {step === 0 ? <button onClick={() => (setFile(null), abort.current?.abort(), cancelUploaded())}>← Other file</button> : <button onClick={() => setStep(step - 1)}>← Back</button>}
              {step < 3 ? (
                <button className="primary" disabled={!canNext} onClick={() => setStep(step + 1)}>
                  Next →
                </button>
              ) : (
                <button
                  className="primary"
                  disabled={
                    starting ||
                    check.state !== 'done' ||
                    check.analysis.willImport === 0 ||
                    (invalidRows === 'reject' && check.analysis.invalid > 0)
                  }
                  onClick={() => void start()}
                >
                  {check.state === 'done' ? `Import ${check.analysis.willImport.toLocaleString('en')} points` : 'Import'}
                </button>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );

  function cancelUploaded() {
    if (importIdRef.current && !startedRef.current) void api.cancelImport(project.id, importIdRef.current).catch(() => undefined);
    importIdRef.current = null;
    setUpload(null);
    setCheck({ state: 'idle' });
  }
}

function PickCsv(props: { onFile: (f: File) => void }) {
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

function FileStep(props: {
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

function PreviewTable(props: { view: ReturnType<typeof preview>; names: readonly string[]; roles: readonly CsvRole[] }) {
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

function ColumnsStep(props: {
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

function TargetStep(props: {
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

function CheckStep(props: {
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
