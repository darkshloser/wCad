// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox, Coord2 } from '@wcad/geo-core';

/**
 * DOM-free rules of "Import into the current project" (knowledge/import-into-project-spec.md).
 */

export type ImportStatus =
  | 'analysing'
  | 'analysis_failed'
  | 'ready'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'undoing'
  | 'undone';

/** Still doing something: the top-bar chip shows these, and the client keeps polling. */
export function isActive(status: ImportStatus): boolean {
  return status === 'analysing' || status === 'queued' || status === 'running' || status === 'undoing';
}

export function canCancel(status: ImportStatus): boolean {
  return status === 'analysing' || status === 'ready' || status === 'queued' || status === 'running';
}

/** Undo is offered for finished imports that wrote objects (spec §1.3). */
export function canUndo(status: ImportStatus): boolean {
  return status === 'succeeded' || status === 'failed';
}

export const STATUS_LABEL: Readonly<Record<ImportStatus, string>> = {
  analysing: 'Checking the file',
  analysis_failed: 'File could not be read',
  ready: 'Waiting for your options',
  queued: 'Waiting to start',
  running: 'Importing',
  succeeded: 'Imported',
  failed: 'Failed',
  cancelled: 'Cancelled',
  undoing: 'Undoing',
  undone: 'Undone',
};

export interface CrsCandidate {
  readonly code: string;
  readonly name: string;
  /** The CRS's valid area, in its own units. */
  readonly extent: BBox;
}

export interface CrsSuggestion {
  /** Systems whose area contains the file's extent, best first. */
  readonly ranked: readonly string[];
  /** True when the user must choose: several fit, or none does. Never import on a guess. */
  readonly mustConfirm: boolean;
}

/**
 * Which coordinate systems the file could be in (spec §1.1 step 3). DXF records none, so the
 * candidates are the systems whose valid area contains the file's extent. The project's own CRS
 * comes first when it fits (the common case: no transformation); then the most specific (smallest
 * area) first.
 */
export function suggestCrs(fileExtent: BBox | null, projectCrs: string, candidates: readonly CrsCandidate[]): CrsSuggestion {
  if (!fileExtent) return { ranked: [projectCrs], mustConfirm: true };
  const fits = candidates.filter((c) => contains(c.extent, fileExtent));
  if (fits.length === 0) return { ranked: [projectCrs], mustConfirm: true };
  const area = (b: BBox) => (b[2] - b[0]) * (b[3] - b[1]);
  const ranked = [...fits].sort((a, b) => {
    if (a.code === projectCrs) return -1;
    if (b.code === projectCrs) return 1;
    return area(a.extent) - area(b.extent);
  });
  return { ranked: ranked.map((c) => c.code), mustConfirm: ranked.length > 1 };
}

function contains(outer: BBox, inner: BBox): boolean {
  return inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
}

/**
 * How much a circle near `center` changes shape when transformed (spec §1.1 step 3, §3): the
 * largest gap, in target units, between the truly transformed circle and the circle the importer
 * keeps (centre transformed, radius scaled, angles rotated). Same method as the importer.
 */
export function curveDistortion(transform: (p: Coord2) => Coord2, center: Coord2, radius: number): number {
  const c = transform(center);
  const ex = transform([center[0] + radius, center[1]]);
  const ey = transform([center[0], center[1] + radius]);
  const ux = (ex[0] - c[0]) / radius;
  const uy = (ex[1] - c[1]) / radius;
  const scale = (Math.hypot(ux, uy) + Math.hypot((ey[0] - c[0]) / radius, (ey[1] - c[1]) / radius)) / 2;
  const rot = Math.atan2(uy, ux);
  let worst = 0;
  for (let i = 0; i < 8; i++) {
    const t = (2 * Math.PI * i) / 8;
    const truth = transform([center[0] + radius * Math.cos(t), center[1] + radius * Math.sin(t)]);
    const kept: Coord2 = [c[0] + radius * scale * Math.cos(t + rot), c[1] + radius * scale * Math.sin(t + rot)];
    worst = Math.max(worst, Math.hypot(truth[0] - kept[0], truth[1] - kept[1]));
  }
  return worst;
}

export function formatBytes(bytes: number): string {
  if (!(bytes > 0)) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** "45 s", "3 min", "1.2 h". */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

/** Percent of work done, or null when the total is not known yet. */
export function progressPercent(done: number, total: number): number | null {
  if (!(total > 0)) return null;
  return Math.max(0, Math.min(100, Math.floor((done / total) * 100)));
}

/** "3 min left" from progress over elapsed time; null until there is enough to estimate. */
export function timeLeft(done: number, total: number, elapsedMs: number): string | null {
  if (!(total > 0) || done <= 0 || elapsedMs < 2000) return null;
  const ms = (elapsedMs / done) * (total - done);
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s left`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min left`;
  return `${(ms / 3_600_000).toFixed(1)} h left`;
}

/** The file fits the chosen import format (spec §8: DXF, or CSV/TXT/TSV points), up to the server's limit. */
export function fileProblem(file: { name: string; size: number }, maxBytes: number, format: 'dxf' | 'csv' = 'dxf'): string | null {
  if (format === 'dxf' && !/\.dxf$/i.test(file.name)) return 'Only DXF files can be imported here. For points, choose Import ▸ CSV / TXT points.';
  if (format === 'csv' && !/\.(csv|txt|tsv)$/i.test(file.name)) return 'Only CSV, TXT or TSV files can be imported as points.';
  if (file.size <= 0) return 'The file is empty.';
  if (file.size > maxBytes) return `The file is larger than ${formatBytes(maxBytes)}. Split it into smaller files.`;
  return null;
}
