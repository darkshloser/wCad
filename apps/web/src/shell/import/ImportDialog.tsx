// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useEffect, useMemo, useRef, useState } from 'react';
import { defaultRegistry } from '@wcad/geo-core';
import { type Api, ApiError, type ImportInfo, type ProjectDetail } from '../../data/api.ts';
import { type UploadProgress, uploadForImport } from '../../data/upload.ts';
import { isCsvFile } from '../../import/csv.ts';
import { STATUS_LABEL, curveDistortion, fileProblem, formatBytes, suggestCrs } from '../../import/importRules.ts';
import { CsvImportWizard } from './CsvImportWizard.tsx';
import { Progress, uploadDetail } from './importParts.tsx';

/** Largest file offered for upload; the server enforces its own limit (IMPORT_MAX_BYTES). */
const MAX_BYTES = 4 * 1024 ** 3;
const POLL_MS = 2000;

type Step =
  | { kind: 'pick' }
  | { kind: 'uploading'; file: File; progress: UploadProgress | null; started: number }
  | { kind: 'analysing'; importId: string }
  | { kind: 'options'; info: ImportInfo }
  | { kind: 'starting' };

interface ImportDialogProps {
  api: Api;
  project: ProjectDetail;
  initialFile?: File | null;
  onClose: () => void;
  /** The import was started (or the dialog closed during analysis): the shell tracks it. */
  onStarted: (importId: string) => void;
}

type Format = 'dxf' | 'csv';

/** The formats offered by Import (spec §8): the available ones, then the ones still to come. */
const FORMATS: ReadonlyArray<{ id: Format | null; title: string; detail: string }> = [
  { id: 'dxf', title: 'DXF drawing', detail: 'Lines, arcs, circles, polylines, points, texts and blocks, with layers and WCAD attributes.' },
  { id: 'csv', title: 'CSV / TXT points', detail: 'Point lists from surveys and spreadsheets: any separator, column names and encoding; X/Y/Z, Easting/Northing or Lon/Lat.' },
  { id: null, title: 'LandXML', detail: 'Coming later.' },
  { id: null, title: 'GeoPackage, Shapefile, GeoJSON, KML', detail: 'Coming later.' },
];

/**
 * Import into this project (knowledge/import-into-project-spec.md): one entry point for every
 * format. The user picks the format (a dropped file picks it by its extension), then that
 * format's dialog runs: DXF (§1) or the CSV/TXT point wizard (§8).
 */
export function ImportDialog(props: ImportDialogProps) {
  const initial: Format | null = props.initialFile ? (isCsvFile(props.initialFile.name) ? 'csv' : 'dxf') : null;
  const [format, setFormat] = useState<Format | null>(initial);
  const back = () => setFormat(null);
  if (format === 'csv') return <CsvImportWizard {...props} initialFile={initial === 'csv' ? (props.initialFile ?? null) : null} onBack={back} />;
  if (format === 'dxf') return <DxfImportDialog {...props} initialFile={initial === 'dxf' ? (props.initialFile ?? null) : null} onBack={back} />;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <section className="modal import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-title">
        <header className="modal-header">
          <h2 id="import-title">Import into “{props.project.name}”</h2>
          <button onClick={props.onClose} aria-label="Close">
            ×
          </button>
        </header>
        <p>What do you want to import?</p>
        <div className="format-cards">
          {FORMATS.map((f) => (
            <button key={f.title} className="format-card" disabled={f.id === null} onClick={() => f.id && setFormat(f.id)}>
              <strong>{f.title}</strong>
              <span>{f.detail}</span>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

/** DXF: upload, quick check, options, start (spec §1.1). The import then runs in the background. */
function DxfImportDialog(props: ImportDialogProps & { onBack: () => void }) {
  const { api, project } = props;
  const [step, setStep] = useState<Step>({ kind: 'pick' });
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  // Re-render every second while uploading, so elapsed time moves even when no data does.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (step.kind !== 'uploading') return;
    const t = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [step.kind]);

  const begin = async (file: File) => {
    const problem = fileProblem(file, MAX_BYTES, 'dxf');
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    abort.current = new AbortController();
    setStep({ kind: 'uploading', file, progress: null, started: performance.now() });
    try {
      const importId = await uploadForImport(api, project.id, file, {
        signal: abort.current.signal,
        onProgress: (p) => setStep((s) => (s.kind === 'uploading' ? { ...s, progress: p } : s)),
      });
      setStep({ kind: 'analysing', importId });
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        setStep({ kind: 'pick' });
        return;
      }
      setError(err instanceof ApiError ? err.message : (err as Error).message);
      setStep({ kind: 'pick' });
    }
  };

  useEffect(() => {
    if (props.initialFile) void begin(props.initialFile);
    return () => abort.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Waiting for the quick check.
  useEffect(() => {
    if (step.kind !== 'analysing') return;
    let stop = false;
    const tick = async () => {
      try {
        const info = await api.importInfo(project.id, step.importId);
        if (stop) return;
        if (info.status === 'ready') setStep({ kind: 'options', info });
        else if (info.status === 'analysis_failed') {
          setError(`The file could not be read: ${info.report?.error ?? 'unknown error'}`);
          setStep({ kind: 'pick' });
        } else if (info.status === 'cancelled') setStep({ kind: 'pick' });
        else setTimeout(() => void tick(), POLL_MS);
      } catch (err) {
        if (!stop) setTimeout(() => void tick(), POLL_MS * 2);
        if (!stop) setError((err as Error).message);
      }
    };
    void tick();
    return () => {
      stop = true;
    };
  }, [step, api, project.id]);

  const close = () => {
    if (step.kind === 'uploading' && !window.confirm('Stop the upload? What was sent so far is discarded.')) return;
    abort.current?.abort();
    // An analysed-but-not-started import stays in the history; it can be cancelled there.
    if (step.kind === 'analysing') props.onStarted(step.importId);
    props.onClose();
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && step.kind === 'pick' && close()}>
      <section className="modal import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-title">
        <header className="modal-header">
          <h2 id="import-title">Import DXF into “{project.name}”</h2>
          <button onClick={close} aria-label="Close">
            ×
          </button>
        </header>
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}

        {step.kind === 'pick' && (
          <>
            <Pick onFile={(f) => void begin(f)} />
            <div className="import-actions">
              <button onClick={props.onBack}>← Other format</button>
            </div>
          </>
        )}

        {step.kind === 'uploading' && (
          <div className="import-step">
            <p>
              Uploading <strong>{step.file.name}</strong> ({formatBytes(step.file.size)})
            </p>
            <Progress done={step.progress?.sentBytes ?? 0} total={step.file.size} detail={uploadDetail(step.progress, step.file.size, step.started)} />
            {step.progress && step.progress.retries > 0 && (
              <p className="muted-note">
                The connection is slow or stalling: sending smaller pieces ({formatBytes(step.progress.partBytes)}).{' '}
                {step.progress.retries} {step.progress.retries === 1 ? 'piece was' : 'pieces were'} sent again.
              </p>
            )}
            <p className="muted-note">A dropped connection is retried automatically. You can keep working in the map.</p>
            <button onClick={close}>Cancel upload</button>
          </div>
        )}

        {step.kind === 'analysing' && (
          <div className="import-step">
            <p>{STATUS_LABEL.analysing}…</p>
            <Progress done={0} total={0} detail="Counting objects, layers and attributes." />
          </div>
        )}

        {step.kind === 'options' && (
          <Options
            info={step.info}
            project={project}
            onStart={async (crs, attributes) => {
              setStep({ kind: 'starting' });
              try {
                await api.startImport(project.id, step.info.id, crs, attributes);
                props.onStarted(step.info.id);
                props.onClose();
              } catch (err) {
                setError((err as Error).message);
                setStep({ kind: 'options', info: step.info });
              }
            }}
            onCancel={async () => {
              await api.cancelImport(project.id, step.info.id).catch(() => undefined);
              props.onClose();
            }}
          />
        )}

        {step.kind === 'starting' && <p>Starting the import…</p>}
      </section>
    </div>
  );
}

function Pick(props: { onFile: (f: File) => void }) {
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
      <p>Drop a DXF file here, or</p>
      <label className="primary-button">
        Choose a file…
        <input
          type="file"
          accept=".dxf"
          hidden
          aria-label="DXF file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) props.onFile(f);
          }}
        />
      </label>
      <p className="muted-note">DXF up to 4 GB. Objects keep their attributes (extended data “WCAD”).</p>
    </div>
  );
}

function Options(props: { info: ImportInfo; project: ProjectDetail; onStart: (crs: string, attributes: boolean) => void; onCancel: () => void }) {
  const a = props.info.analysis!;
  const candidates = useMemo(
    () => defaultRegistry.list().filter((d) => d.kind !== 'local').map((d) => ({ code: d.code, name: d.name, extent: d.extent as [number, number, number, number] })),
    [],
  );
  const suggestion = useMemo(() => suggestCrs(a.extent, props.project.crs, candidates), [a.extent, props.project.crs, candidates]);
  const [crs, setCrs] = useState<string>(suggestion.mustConfirm ? '' : suggestion.ranked[0]!);
  const [attributes, setAttributes] = useState(a.attributes.objects > 0);
  const transformed = crs !== '' && crs !== props.project.crs;

  const distortion = useMemo(() => {
    if (!transformed || !a.extent) return null;
    try {
      const center: [number, number] = [(a.extent[0] + a.extent[2]) / 2, (a.extent[1] + a.extent[3]) / 2];
      const radius = crs === 'EPSG:4326' ? 0.0005 : 50;
      return curveDistortion((p) => defaultRegistry.transform(crs, props.project.crs, p), center, radius);
    } catch {
      return null;
    }
  }, [transformed, a.extent, crs, props.project.crs]);

  const supported = Object.values(a.types).reduce((n, v) => n + v, 0);
  const unsupported = Object.entries(a.unsupported);
  const newLayers = a.layers.filter((l) => l.action === 'new').length;

  return (
    <div className="import-step">
      <p>
        <strong>{props.info.fileName}</strong> — {a.objects.toLocaleString('en')} objects, {formatBytes(props.info.fileBytes)}
      </p>

      <table className="import-table">
        <tbody>
          {Object.entries(a.types).map(([t, n]) => (
            <tr key={t}>
              <td>{t}</td>
              <td className="num">{n.toLocaleString('en')}</td>
            </tr>
          ))}
          {unsupported.map(([t, n]) => (
            <tr key={t} className="warn">
              <td>{t} — not imported yet</td>
              <td className="num">{n.toLocaleString('en')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted-note">
        {supported.toLocaleString('en')} will be imported
        {unsupported.length > 0 ? `; ${unsupported.reduce((n, [, v]) => n + v, 0).toLocaleString('en')} of unsupported types will be listed in the report` : ''}.
      </p>

      {a.blocks && (a.blocks.nestedDefinitions > 0 || a.blocks.minserts > 0 || a.blocks.attributeValues > 0) && (
        <div className="import-note">
          {a.blocks.nestedDefinitions > 0 && (
            <p>
              {a.blocks.nestedDefinitions.toLocaleString('en')} block definitions contain blocks inside blocks, which are not supported: those{' '}
              {a.blocks.nestedReferences.toLocaleString('en')} inner blocks will not be imported.
            </p>
          )}
          {a.blocks.minserts > 0 && (
            <p>
              {a.blocks.minserts.toLocaleString('en')} grid insertions (MINSERT) will be expanded into {a.blocks.minsertCopies.toLocaleString('en')} block references.
            </p>
          )}
          {a.blocks.attributeValues > 0 && (
            <p>{a.blocks.attributeValues.toLocaleString('en')} block attribute values will be kept with their references (visible to project owners only).</p>
          )}
        </div>
      )}

      <h3>Coordinate system of the file</h3>
      <select aria-label="Coordinate system of the file" value={crs} onChange={(e) => setCrs(e.target.value)}>
        <option value="">Choose…</option>
        {suggestion.ranked.map((code) => (
          <option key={code} value={code}>
            {code} — {defaultRegistry.get(code).name}
            {code === props.project.crs ? ' (the project’s)' : ''} · fits the file
          </option>
        ))}
        {candidates
          .filter((c) => !suggestion.ranked.includes(c.code))
          .map((c) => (
            <option key={c.code} value={c.code}>
              {c.code} — {c.name}
            </option>
          ))}
      </select>
      <p className="muted-note">
        DXF files do not record their coordinate system.{' '}
        {suggestion.mustConfirm ? 'Several fit the file’s position — please confirm which one it is.' : ''}
      </p>
      {transformed && (
        <p className="import-note">
          The data will be transformed from {crs} into the project’s {props.project.crs}.
          {distortion !== null &&
            ` A circle near the middle of the file changes shape by at most ${(distortion * 1000).toFixed(distortion < 0.001 ? 2 : 1)} mm; curves that would change by more than 1 mm are stored as polylines and counted in the report.`}
        </p>
      )}

      <h3>Attributes</h3>
      <label className="import-check">
        <input type="checkbox" checked={attributes} disabled={a.attributes.objects === 0} onChange={(e) => setAttributes(e.target.checked)} />
        {a.attributes.objects > 0
          ? `Import attributes (${a.attributes.objects.toLocaleString('en')} objects; fields: ${a.attributes.fields.slice(0, 8).join(', ')}${a.attributes.fields.length > 8 ? `, … ${a.attributes.fields.length} in all` : ''})`
          : 'The file has no attributes.'}
      </label>

      <h3>
        Layers — {a.layers.length - newLayers} merged, {newLayers} new
      </h3>
      <table className="import-table">
        <tbody>
          {a.layers.map((l) => (
            <tr key={l.name}>
              <td>{l.name}</td>
              <td className={l.action === 'new' ? 'new' : 'merge'}>{l.action === 'new' ? 'new layer' : `→ ${l.projectLayer}`}</td>
              <td className="num">{l.objects.toLocaleString('en')}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="import-actions">
        <button onClick={props.onCancel}>Cancel</button>
        <button className="primary" disabled={crs === ''} onClick={() => props.onStart(crs, attributes)}>
          Import {supported.toLocaleString('en')} objects
        </button>
      </div>
    </div>
  );
}
