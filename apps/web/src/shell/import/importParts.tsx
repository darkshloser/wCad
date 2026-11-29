// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { UploadProgress } from '../../data/upload.ts';
import { formatBytes, formatDuration } from '../../import/importRules.ts';

/** Pieces shared by the import dialogs of every format (DXF, CSV/TXT). */

/** "41 MB of 1.09 GB · 20.9 MB/s · 52 s left · 2 s elapsed" — speed and time only once measured. */
export function uploadDetail(p: UploadProgress | null, total: number, started: number): string {
  const elapsed = formatDuration((performance.now() - started) / 1000);
  if (!p) return `Starting… · ${elapsed} elapsed`;
  const speed = p.bytesPerSecond === null ? 'measuring speed…' : `${formatBytes(p.bytesPerSecond)}/s`;
  const left = p.secondsLeft === null ? '' : ` · ${formatDuration(p.secondsLeft)} left`;
  return `${formatBytes(p.sentBytes)} of ${formatBytes(total)} · ${speed}${left} · ${elapsed} elapsed`;
}

export function Progress(props: { done: number; total: number; detail: string }) {
  const pct = props.total > 0 ? Math.min(100, (props.done / props.total) * 100) : null;
  return (
    <div className="import-progress">
      <div className={`import-bar ${pct === null ? 'indeterminate' : ''}`} role="progressbar" aria-valuenow={pct ?? undefined} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: pct === null ? '30%' : `${pct}%` }} />
      </div>
      <div className="muted-note">{props.detail}</div>
    </div>
  );
}
