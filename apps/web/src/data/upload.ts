// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type Api, ApiError } from './api.ts';
import { PartScheduler, type Range, SpeedMeter, missingRanges, secondsLeft } from './uploadPlan.ts';

/**
 * Resumable, adaptive upload of an import file (knowledge/import-into-project-spec.md §5.2).
 *
 * - Parts are addressed by byte offset, start at 1 MB, grow towards the server's limit while they
 *   arrive quickly and shrink when one stalls (see uploadPlan.ts for why).
 * - Each part carries its SHA-256, which the server checks.
 * - Sent with XMLHttpRequest, not fetch, because only XHR reports upload progress: the bar moves
 *   while a part is on its way, and a part with no progress for STALL_MS is cancelled and sent
 *   again in smaller pieces instead of waiting forever.
 */

export interface UploadProgress {
  /** Bytes the server has, plus what is on its way right now. */
  readonly sentBytes: number;
  readonly totalBytes: number;
  /** Over the last few seconds; null until known. */
  readonly bytesPerSecond: number | null;
  readonly secondsLeft: number | null;
  /** Size of the parts being sent now. */
  readonly partBytes: number;
  /** Parts that stalled or failed and were sent again. */
  readonly retries: number;
}

export interface UploadOptions {
  readonly onProgress?: (p: UploadProgress) => void;
  readonly signal?: AbortSignal;
  /** Parallel parts. */
  readonly concurrency?: number;
  /** A part with no progress for this long is cancelled and sent again, smaller. */
  readonly stallMs?: number;
  /** Failures in a row, at the smallest part size, before giving up. */
  readonly maxFailures?: number;
}

export const STALL_MS = 60_000;

class StallError extends Error {
  constructor() {
    super('No progress');
    this.name = 'StallError';
  }
}

async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(new DOMException('Aborted', 'AbortError'))), { once: true });
  });

/** One PUT with live progress, a stall timeout and cancellation. Resolves with status and body. */
function putPart(
  url: string,
  token: string | null,
  data: ArrayBuffer,
  hash: string,
  onLoaded: (bytes: number) => void,
  stallMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; body: { error?: string; message?: string } }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let last = performance.now();
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      xhr.abort();
      finish(() => reject(new DOMException('Aborted', 'AbortError')));
    };
    // No upload progress (or no answer after it) for stallMs: give up on this part.
    const watchdog = setInterval(() => {
      if (performance.now() - last > stallMs) {
        xhr.abort();
        finish(() => reject(new StallError()));
      }
    }, 1000);
    xhr.open('PUT', url);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-chunk-sha256', hash);
    if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      last = performance.now();
      onLoaded(e.loaded);
    };
    xhr.upload.onload = () => {
      last = performance.now(); // all sent; now the server stores it
      onLoaded(data.byteLength);
    };
    xhr.onload = () =>
      finish(() => {
        let body = {};
        try {
          body = JSON.parse(xhr.responseText || '{}');
        } catch {
          // not JSON: keep the status
        }
        resolve({ status: xhr.status, body });
      });
    xhr.onerror = () => finish(() => reject(new TypeError('Network error')));
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.send(data);
  });
}

/** Uploads `file` into `projectId`; returns the import id the server created for it. */
export async function uploadForImport(api: Api, projectId: string, file: File, opts: UploadOptions = {}): Promise<string> {
  const started = await api.post<{ id: string; maxPartBytes: number }>(`/projects/${projectId}/uploads`, {
    name: file.name,
    size: file.size,
  });
  const base = `/projects/${projectId}/uploads/${started.id}`;
  const stallMs = opts.stallMs ?? STALL_MS;
  const maxFailures = opts.maxFailures ?? 6;

  // Resume-safe: only what the server does not have yet (everything, for a new upload).
  const status = await api.get<{ parts?: Array<[number, number]> }>(base);
  if (!Array.isArray(status.parts) || !(started.maxPartBytes > 0)) {
    throw new ApiError(
      0,
      'server_outdated',
      'The wCAD server is running an older version of the upload. Restart it (docker compose restart api) and try again.',
    );
  }
  const scheduler = new PartScheduler(missingRanges(status.parts, file.size), { max: started.maxPartBytes });
  let confirmed = file.size - scheduler.remainingBytes;
  const inFlight = new Map<number, number>(); // part offset -> bytes of it sent so far
  const meter = new SpeedMeter();
  let retries = 0;
  let failuresInARow = 0;

  const report = () => {
    const now = performance.now();
    const sent = confirmed + [...inFlight.values()].reduce((n, v) => n + v, 0);
    meter.add(now, sent);
    const speed = meter.bytesPerSecond();
    opts.onProgress?.({
      sentBytes: sent,
      totalBytes: file.size,
      bytesPerSecond: speed,
      secondsLeft: secondsLeft(file.size - sent, speed),
      partBytes: scheduler.partSize,
      retries,
    });
  };
  report();

  const sendPart = async (part: Range): Promise<void> => {
    const data = await file.slice(part.offset, part.offset + part.length).arrayBuffer();
    const hash = await sha256Hex(data);
    const t0 = performance.now();
    inFlight.set(part.offset, 0);
    try {
      const token = await api.token();
      const res = await putPart(
        api.url(`${base}/parts?offset=${part.offset}`),
        token,
        data,
        hash,
        (bytes) => {
          inFlight.set(part.offset, bytes);
          report();
        },
        stallMs,
        opts.signal,
      );
      if (res.status >= 200 && res.status < 300) {
        inFlight.delete(part.offset);
        confirmed += part.length;
        failuresInARow = 0;
        scheduler.succeeded(part, performance.now() - t0);
        report();
        return;
      }
      // Damaged on the way (422) or the server is busy (5xx): send again. Anything else is a refusal.
      if (res.status !== 422 && res.status < 500) {
        throw new ApiError(res.status, res.body.error ?? 'error', res.body.message ?? `Upload refused (${res.status})`);
      }
      throw new TypeError(res.body.message ?? `Server error ${res.status}`);
    } catch (err) {
      inFlight.delete(part.offset);
      if ((err as Error).name === 'AbortError' || err instanceof ApiError) throw err;
      // Stalled or failed: smaller parts, this range first, and a short pause.
      retries++;
      scheduler.giveBack(part);
      const shrank = scheduler.stalled();
      if (!shrank && ++failuresInARow >= maxFailures) {
        throw new ApiError(
          0,
          'stalled',
          'Your browser is not sending the file data to the server. Try turning off the browser’s shields or ad blocker for this site, opening http://127.0.0.1:5173 instead of localhost, or another browser.',
        );
      }
      report();
      await sleep(Math.min(10_000, 500 * 2 ** Math.min(failuresInARow, 5)), opts.signal);
    }
  };

  const worker = async () => {
    for (let part = scheduler.next(); part; part = scheduler.next()) await sendPart(part);
  };
  // A worker stops when the queue is momentarily empty, so a part given back after a stall is
  // picked up by the next round.
  while (scheduler.remainingBytes > 0) {
    await Promise.all(Array.from({ length: opts.concurrency ?? 3 }, worker));
  }

  const done = await api.post<{ importId: string }>(`${base}/complete`, {});
  return done.importId;
}
