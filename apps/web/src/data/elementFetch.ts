// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { ELEMENTS_MEDIA_TYPE, type ElementRecord, decodeElements } from '@wcad/store-contract';
import type { PreparedCell } from './cellPrep/format.ts';
import { type PrepOptions, prepareCell } from './cellPrep/prepare.ts';

/**
 * Fetching and decoding the working copy (knowledge/performance-and-sync-spec.md, item I). The
 * same function runs inside a Web Worker (elementWorker.ts) and, where workers are unavailable
 * (unit tests), on the calling thread.
 */

export interface ElementFetchRequest {
  readonly url: string;
  readonly token: string | null;
  /** GET for cells (cacheable by address, performance spec S); POST with `body` otherwise. */
  readonly method?: 'GET' | 'POST';
  readonly body?: unknown;
  /** EXPERIMENT: prepare the cell for drawing here (cellPrep/) instead of decoding records. */
  readonly prepare?: PrepOptions;
}

export interface ElementFetchStats {
  /** Request start to decoded, in ms. */
  readonly totalMs: number;
  /** Time the server reported for itself (Server-Timing total), or null. */
  readonly serverMs: number | null;
  /** Of which in the database (Server-Timing db), or null. */
  readonly dbMs: number | null;
  readonly decodeMs: number;
  readonly bytes: number;
  readonly objects: number;
  /** Answered by the browser's own cache: no server work at all (spec Q). */
  readonly browserCache: boolean;
  /** The server's cell cache: hit, miss, or null when not a cell. */
  readonly serverCache: 'hit' | 'miss' | null;
  /** EXPERIMENT: from the worker posting the result to the main thread receiving it, in ms. */
  readonly transferMs?: number;
}

export type ElementFetchResult =
  | {
      readonly ok: true;
      readonly truncated: boolean;
      /** Empty when `prepared` is there. */
      readonly elements: ElementRecord[];
      readonly prepared?: PreparedCell;
      readonly stats: ElementFetchStats;
    }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

export const ABORTED: ElementFetchResult = { ok: false, status: 0, code: 'aborted', message: 'Cancelled: the view moved on.' };

export async function fetchElements(req: ElementFetchRequest, signal?: AbortSignal): Promise<ElementFetchResult> {
  const t0 = performance.now();
  const get = req.method === 'GET';
  let res: Response;
  try {
    res = await fetch(req.url, {
      method: get ? 'GET' : 'POST',
      headers: {
        accept: ELEMENTS_MEDIA_TYPE,
        ...(get ? {} : { 'content-type': 'application/json' }),
        ...(req.token ? { authorization: `Bearer ${req.token}` } : {}),
      },
      ...(get ? {} : { body: JSON.stringify(req.body) }),
      ...(signal ? { signal } : {}),
    });
  } catch {
    if (signal?.aborted) return ABORTED;
    return { ok: false, status: 0, code: 'unreachable', message: "Can't reach the wCAD server. Check your connection, or try again in a moment." };
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      ok: false,
      status: res.status,
      code: String(data['error'] ?? 'error'),
      message: String(data['message'] ?? `Request failed (${res.status})`),
    };
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await res.arrayBuffer();
  } catch {
    return signal?.aborted ? ABORTED : { ok: false, status: 0, code: 'unreachable', message: 'The download was interrupted.' };
  }
  const d0 = performance.now();
  const prepared = req.prepare ? await prepareCell(new Uint8Array(buffer), req.prepare) : null;
  const batch = prepared ? { truncated: prepared.truncated, elements: [] } : decodeElements(buffer);
  const t1 = performance.now();
  const timing = parseServerTiming(res.headers.get('server-timing'));
  return {
    ok: true,
    truncated: batch.truncated,
    elements: batch.elements as ElementRecord[],
    ...(prepared ? { prepared } : {}),
    stats: {
      totalMs: t1 - t0,
      serverMs: timing['total'] ?? null,
      dbMs: timing['db'] ?? null,
      decodeMs: t1 - d0,
      bytes: buffer.byteLength,
      objects: prepared ? prepared.count : batch.elements.length,
      browserCache: fromBrowserCache(res.url || req.url),
      serverCache: ((h) => (h === 'hit' || h === 'miss' ? h : null))(res.headers.get('x-wcad-cache')),
    },
  };
}

/**
 * Whether the last response for `url` came from the browser's cache: Resource Timing reports no
 * bytes transferred but a body (available in pages and workers).
 */
export function fromBrowserCache(url: string): boolean {
  try {
    const entries = performance.getEntriesByName(url) as PerformanceResourceTiming[];
    const e = entries[entries.length - 1];
    return e !== undefined && e.transferSize === 0 && e.decodedBodySize > 0;
  } catch {
    return false;
  }
}

/** `db;dur=12.3;desc="4 queries", total;dur=20.1` → { db: 12.3, total: 20.1 }. */
export function parseServerTiming(header: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  if (!header) return out;
  for (const part of header.split(',')) {
    const [name, ...attrs] = part.trim().split(';');
    const dur = attrs.map((a) => a.trim()).find((a) => a.startsWith('dur='));
    if (name && dur) {
      const v = Number(dur.slice(4));
      if (Number.isFinite(v)) out[name.trim()] = v;
    }
  }
  return out;
}

/**
 * Runs fetchElements in a Web Worker when available, so neither the download nor the decoding
 * touches the main thread; falls back to the calling thread otherwise.
 */
export class ElementFetcher {
  #worker: Worker | null = null;
  #seq = 0;
  readonly #pending = new Map<number, (r: ElementFetchResult) => void>();

  constructor() {
    if (typeof Worker === 'undefined') return;
    try {
      this.#worker = new Worker(new URL('./elementWorker.ts', import.meta.url), { type: 'module' });
      this.#worker.onmessage = (e: MessageEvent<{ id: number; result: ElementFetchResult; sentAt: number }>) => {
        const done = this.#pending.get(e.data.id);
        this.#pending.delete(e.data.id);
        const r = e.data.result;
        const transferMs = performance.timeOrigin + performance.now() - e.data.sentAt;
        done?.(r.ok ? { ...r, stats: { ...r.stats, transferMs } } : r);
      };
      this.#worker.onerror = () => {
        // A worker that failed to start: fail what is in flight, then work on this thread.
        for (const done of this.#pending.values()) done({ ok: false, status: 0, code: 'worker', message: 'Background loader failed.' });
        this.#pending.clear();
        this.#worker?.terminate();
        this.#worker = null;
      };
    } catch {
      this.#worker = null;
    }
  }

  /** `signal` cancels the download (spec R): the promise then resolves with code 'aborted'. */
  fetch(req: ElementFetchRequest, signal?: AbortSignal): Promise<ElementFetchResult> {
    if (signal?.aborted) return Promise.resolve(ABORTED);
    if (!this.#worker) return fetchElements(req, signal);
    const id = ++this.#seq;
    return new Promise((resolve) => {
      this.#pending.set(id, resolve);
      signal?.addEventListener(
        'abort',
        () => {
          this.#worker?.postMessage({ abort: id });
          this.#pending.delete(id);
          resolve(ABORTED);
        },
        { once: true },
      );
      // Relative URLs resolve against the page, not the worker script.
      this.#worker!.postMessage({ id, req: { ...req, url: new URL(req.url, location.href).href } });
    });
  }

  dispose(): void {
    this.#worker?.terminate();
    this.#worker = null;
  }
}
