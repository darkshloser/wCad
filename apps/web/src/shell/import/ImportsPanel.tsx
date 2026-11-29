// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useCallback, useEffect, useState } from 'react';
import type { BBox } from '@wcad/geo-core';
import type { Api, ImportInfo, ProjectSummary } from '../../data/api.ts';
import { STATUS_LABEL, canCancel, canUndo, formatBytes, isActive, progressPercent } from '../../import/importRules.ts';

/**
 * Project ▸ Imports (knowledge/import-into-project-spec.md §1.2, §1.3): every import with who,
 * when and what happened, its report, Cancel while it runs and Undo afterwards. Undo is offered to
 * everyone with edit permission; it needs no file — imported objects carry their import's id.
 */
export function ImportsPanel(props: {
  api: Api;
  project: ProjectSummary;
  canEdit: boolean;
  onClose: () => void;
  onChanged: () => void;
  /** Fit the view to an import's objects (selection spec §4.3). */
  onZoomTo: (extent: BBox) => void;
}) {
  const { api, project } = props;
  const [imports, setImports] = useState<ImportInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [undo, setUndo] = useState<{ imp: ImportInfo; objects: number; edited: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      setImports(await api.imports(project.id));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [api, project.id]);

  useEffect(() => {
    void reload();
  }, [reload]);
  // Live while something runs.
  useEffect(() => {
    if (!imports?.some((i) => isActive(i.status))) return;
    const t = setTimeout(() => void reload(), 2000);
    return () => clearTimeout(t);
  }, [imports, reload]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
      props.onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const askUndo = (imp: ImportInfo) =>
    void act(async () => {
      const p = await api.undoPreview(project.id, imp.id);
      setUndo({ imp, ...p });
    });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <section className="modal imports" role="dialog" aria-modal="true" aria-labelledby="imports-title">
        <header className="modal-header">
          <h2 id="imports-title">Imports — {project.name}</h2>
          <button onClick={props.onClose} aria-label="Close">
            ×
          </button>
        </header>
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        {imports === null ? (
          <p className="muted-note">Loading…</p>
        ) : imports.length === 0 ? (
          <p className="muted-note">No imports in this project yet.</p>
        ) : (
          <table className="members-table imports-table">
            <tbody>
              {imports.map((imp) => {
                const pct = progressPercent(imp.progress.done, imp.progress.total);
                return (
                  <tr key={imp.id}>
                    <td>
                      <button className="link" onClick={() => setOpen(open === imp.id ? null : imp.id)} aria-expanded={open === imp.id}>
                        {imp.fileName}
                      </button>
                      <div className="member-email">
                        {formatBytes(imp.fileBytes)} · {imp.createdByName ?? 'someone'} · {new Date(imp.createdAt).toLocaleString()}
                      </div>
                      {open === imp.id && <Report imp={imp} />}
                    </td>
                    <td className={`import-status s-${imp.status}`}>
                      {STATUS_LABEL[imp.status]}
                      {imp.status === 'running' && pct !== null ? ` ${pct} %` : ''}
                      {imp.cancelRequested && imp.status === 'running' ? ' (cancelling)' : ''}
                      {imp.status === 'succeeded' && imp.report?.imported !== undefined && (
                        <div className="member-email">{imp.report.imported.toLocaleString('en')} objects</div>
                      )}
                    </td>
                    <td>
                      {imp.status === 'succeeded' && imp.report?.extent && (
                        <button className="link" onClick={() => props.onZoomTo(imp.report!.extent!)}>
                          Zoom to
                        </button>
                      )}
                      {props.canEdit && canCancel(imp.status) && !imp.cancelRequested && (
                        <button className="link-danger" disabled={busy} onClick={() => void act(() => api.cancelImport(project.id, imp.id))}>
                          Cancel
                        </button>
                      )}
                      {props.canEdit && canUndo(imp.status) && (
                        <button className="link-danger" disabled={busy} onClick={() => askUndo(imp)}>
                          Undo import
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {undo && (
          <div className="import-confirm" role="alertdialog" aria-labelledby="undo-title">
            <h3 id="undo-title">Undo “{undo.imp.fileName}”?</h3>
            {undo.objects === 0 ? (
              <p>None of this import’s objects are left in the project.</p>
            ) : (
              <p>
                This removes {undo.objects.toLocaleString('en')} objects from the project for everyone.
                {undo.edited > 0 && ` ${undo.edited.toLocaleString('en')} of them have been edited since the import.`}
              </p>
            )}
            <div className="import-actions">
              <button onClick={() => setUndo(null)}>Keep everything</button>
              {undo.edited > 0 && undo.objects > undo.edited && (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() => void act(async () => (await api.undoImport(project.id, undo.imp.id, true), setUndo(null)))}
                >
                  Remove only unedited, keep the {undo.edited.toLocaleString('en')} edited
                </button>
              )}
              <button
                className="danger"
                disabled={busy}
                onClick={() => void act(async () => (await api.undoImport(project.id, undo.imp.id, false), setUndo(null)))}
              >
                Remove all {undo.objects.toLocaleString('en')}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function Report(props: { imp: ImportInfo }) {
  const r = props.imp.report;
  const a = props.imp.analysis;
  if (!r) return a ? <p className="muted-note">{a.objects.toLocaleString('en')} objects in the file.</p> : null;
  const skipped = Object.entries(r.unsupported ?? {});
  const failed = Object.entries(r.failed ?? {});
  return (
    <div className="import-report">
      {r.error && <p className="modal-error">{r.error}</p>}
      {r.cancelled && <p>Cancelled; {(r.removed ?? 0).toLocaleString('en')} objects already written were removed.</p>}
      {r.format === 'csv' && r.imported !== undefined && (
        <p>
          Imported {r.imported.toLocaleString('en')} points of {(r.records ?? r.imported).toLocaleString('en')} records into layer “{r.layer}”
          {r.durationSeconds !== undefined ? ` in ${Math.round(r.durationSeconds)} s` : ''}.
          {r.invalid ? ` ${r.invalid.toLocaleString('en')} invalid rows skipped.` : ''}
          {r.duplicates ? ` ${r.duplicates.toLocaleString('en')} duplicates (${r.duplicateMode === 'keep-all' ? 'kept' : 'skipped'}).` : ''}
        </p>
      )}
      {r.format !== 'csv' && r.imported !== undefined && (
        <p>
          Imported {r.imported.toLocaleString('en')} of {(r.seen ?? r.imported).toLocaleString('en')} objects
          {r.durationSeconds !== undefined ? ` in ${Math.round(r.durationSeconds)} s` : ''}.
          {r.withAttributes ? ` ${r.withAttributes.toLocaleString('en')} with attributes${r.attributesImported === false ? ' (not imported)' : ''}.` : ''}
        </p>
      )}
      {r.transformation && (
        <p>
          Transformed {r.transformation.from} → {r.transformation.to}
          {r.curvesAsPolylines ? `; ${r.curvesAsPolylines.toLocaleString('en')} curves stored as polylines` : ''}.
        </p>
      )}
      {r.layersCreated && r.layersCreated.length > 0 && <p>New layers: {r.layersCreated.join(', ')}.</p>}
      {(r.nestedBlocks?.references ?? 0) > 0 && (
        <p className="import-note">
          Blocks inside blocks are not supported: {r.nestedBlocks!.references.toLocaleString('en')} inner blocks in {r.nestedBlocks!.definitions.toLocaleString('en')}{' '}
          block definitions were not imported.
        </p>
      )}
      {(r.minserts ?? 0) > 0 && (
        <p>
          {r.minserts!.toLocaleString('en')} grid insertions (MINSERT) expanded into {(r.minsertCopies ?? 0).toLocaleString('en')} block references.
        </p>
      )}
      {(r.unreadableTexts ?? 0) > 0 && (
        <p className="import-note">
          {r.unreadableTexts!.toLocaleString('en')} objects had characters that could not be read; they were imported with "�" in their place.
        </p>
      )}
      {(r.withBlockAttributes ?? 0) > 0 && <p>{r.withBlockAttributes!.toLocaleString('en')} block references with attribute values.</p>}
      {skipped.length > 0 && <p>Not imported (type not supported yet): {skipped.map(([t, n]) => `${t} ${n}`).join(', ')}.</p>}
      {failed.length > 0 && <p>Failed: {failed.map(([t, n]) => `${t} ${n}`).join(', ')}.</p>}
      {r.errors && r.errors.length > 0 && (
        <details>
          <summary>First {r.errors.length} reasons</summary>
          <ul>
            {r.errors.map((e, i) => (
              <li key={i}>
                {e.type} {e.handle ? `#${e.handle}` : ''}: {e.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(r.degraded ?? 0) > 0 && <p>{r.degraded} self-crossing closed polylines were stored as lines.</p>}
      {r.suggestOptimize && <p className="muted-note">This import grew the project noticeably; an administrator can run “wcad.ps1 optimize” for faster area queries.</p>}
      {r.undo && (
        <p>
          Undone by {props.imp.undoneByName ?? 'someone'}: {r.undo.removed.toLocaleString('en')} removed
          {r.undo.kept ? `, ${r.undo.kept.toLocaleString('en')} edited objects kept` : ''}.
        </p>
      )}
      <p className="muted-note">
        {props.imp.fileKept
          ? props.imp.status === 'failed'
            ? 'The uploaded file is kept for a few days so the import can be retried.'
            : 'The uploaded file is kept until the import finishes.'
          : 'The uploaded file was deleted after the import (undo does not need it).'}
      </p>
    </div>
  );
}
