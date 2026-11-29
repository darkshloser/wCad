// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useEffect, useMemo, useRef, useState } from 'react';
import { defaultRegistry } from '@wcad/geo-core';
import { type Api, ApiError, type CsvAnalysis, type ProjectDetail } from '../../data/api.ts';
import { uploadForImport } from '../../data/upload.ts';
import {
  type CsvOptions,
  type CsvRole,
  type DuplicateMode,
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
} from '../../import/csv.ts';
import { fileProblem, formatBytes, progressPercent, suggestCrs } from '../../import/importRules.ts';
import { CheckStep } from './csv/CheckStep.tsx';
import { ColumnsStep } from './csv/ColumnsStep.tsx';
import { FileStep, PickCsv } from './csv/FileStep.tsx';
import { TargetStep } from './csv/TargetStep.tsx';
import type { Check, Parsing, Upload } from './csv/wizardState.ts';

const MAX_BYTES = 4 * 1024 ** 3;
/** The start of the file read in the browser for detection and the preview. */
const SAMPLE_BYTES = 512 * 1024;
const POLL_MS = 1500;
const STEPS = ['File and format', 'Columns', 'Coordinates and layer', 'Check and import'] as const;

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
