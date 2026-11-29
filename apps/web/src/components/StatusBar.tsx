// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { PerfSnapshot } from '../map/rules/instrumentation.ts';
import type { LoadStats } from '../map/rules/workingSetPlan.ts';

/** Network and loading figures (knowledge/performance-and-sync-spec.md §1). */
export interface NetSnapshot {
  readonly lastLoad: LoadStats | null;
  readonly apiP95Ms: number;
  readonly apiCalls: number;
  readonly tooMany: boolean;
}

function kb(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The performance readout is deliberately always visible rather than hidden behind a debug flag.
 * The budgets in the architecture document are only meaningful if a regression is obvious while
 * someone is working, not just when a nightly job fails.
 */
export function StatusBar(props: {
  message: string;
  coordinate: string;
  crs: string;
  elementCount: number;
  selectedCount?: number;
  /** `SNAP`, `SNAP OFF` or `SNAP · endpoint` / `SNAP · centre` (snapping spec §3, §5). */
  snapLabel?: string;
  perf?: PerfSnapshot | null;
  net?: NetSnapshot | null;
}) {
  const perf = props.perf;
  const net = props.net;
  const load = net?.lastLoad ?? null;
  const fpsClass = !perf ? '' : perf.fps >= 55 ? 'good' : perf.fps >= 30 ? 'warn' : 'bad';

  return (
    <footer className="status-bar">
      <span className="message" title={props.message}>{props.message}</span>
      <span className="spacer" />
      {perf && (
        <>
          <span
            className={`perf ${fpsClass}`}
            title={
              `Budget: 60 fps sustained, never below 30. Slowest 5 % of frames: ${perf.frameP95Ms.toFixed(0)} ms.\n` +
              requestLine('Tiles', perf.requests.tile) +
              '\n' +
              requestLine('Editable cells', perf.requests.cell)
            }
          >
            {perf.fps.toFixed(0)} fps · frame p95 {perf.frameP95Ms.toFixed(0)} ms
          </span>
          {perf.tileLoadCount > 0 && (
            <span className="perf" title="Budget: under 300 ms on a cache miss">
              tile p95 {perf.tileLoadP95Ms.toFixed(0)} ms
            </span>
          )}
          {perf.tileErrorCount > 0 && (
            <span
              className="perf bad"
              title={`Last error: ${perf.lastTileError ?? 'unknown'}\nAll errors are logged in the browser console (F12).`}
            >
              {perf.tileErrorCount} tile errors
            </span>
          )}
          {perf.heapMb !== null && (
            <span className="perf" title="Budget: under 1.5 GB at 10M objects">
              {perf.heapMb.toFixed(0)} MB
            </span>
          )}
        </>
      )}
      {load && (
        <span
          className="perf load"
          title={
            `Last working-copy load: ${load.objects} objects, ${kb(load.bytes)}\n` +
            `Total ${load.totalMs.toFixed(0)} ms — server ${load.serverMs?.toFixed(0) ?? '?'} ms ` +
            `(database ${load.dbMs?.toFixed(0) ?? '?'} ms), decoding ${load.decodeMs.toFixed(0)} ms`
          }
        >
          load {load.objects} · {kb(load.bytes)} · {load.totalMs.toFixed(0)} ms
          {load.serverMs !== null ? ` (srv ${load.serverMs.toFixed(0)})` : ''}
        </span>
      )}
      {net && net.apiCalls > 0 && (
        <span className="perf" title={`95th percentile of the last ${Math.min(200, net.apiCalls)} API calls`}>
          api p95 {net.apiP95Ms.toFixed(0)} ms
        </span>
      )}
      {net?.tooMany && (
        <span className="perf warn" title="More objects in view than the working copy may hold: tiles only. Zoom in to select, snap or edit.">
          tiles only
        </span>
      )}
      <span className="coordinate">{props.coordinate}</span>
      <span className="crs">{props.crs}</span>
      {props.snapLabel && (
        <span
          className={`snap ${props.snapLabel === 'SNAP OFF' ? 'off' : props.snapLabel.includes('·') ? 'active' : ''}`}
          title="F3 toggles snapping; hold Alt to suspend it"
        >
          {props.snapLabel}
        </span>
      )}
      {(props.selectedCount ?? 0) > 0 && <span className="selection">{props.selectedCount} selected</span>}
      <span className="count">{props.elementCount} elements</span>
    </footer>
  );
}

function requestLine(label: string, c: { started: number; cancelled: number; cached: number; skipped: number }): string {
  return `${label}: ${c.started} requested, ${c.cancelled} cancelled, ${c.cached} from a local cache, ${c.skipped} not needed`;
}
