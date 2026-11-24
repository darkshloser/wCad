// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { ELEMENTS_MEDIA_TYPE, type ElementRecord, decodeElements } from '@wcad/store-contract';

/**
 * Fetching and decoding the working copy (knowledge/performance-and-sync-spec.md, item I). The
 * same function runs inside a Web Worker (elementWorker.ts) and, where workers are unavailable
 * (unit tests), on the calling thread.
 */

export interface ElementFetchRequest {
  readonly url: string;
  readonly token: string | null;
  readonly body: unknown;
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
}

export type ElementFetchResult =
  | { readonly ok: true; readonly truncated: boolean; readonly elements: ElementRecord[]; readonly stats: ElementFetchStats }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

export async function fetchElements(req: ElementFetchRequest): Promise<ElementFetchResult> {
  const t0 = performance.now();
  let res: Response;
  try {
    res = await fetch(req.url, {
      method: 'POST',
      headers: {
        accept: ELEMENTS_MEDIA_TYPE,
        'content-type': 'application/json',
        ...(req.token ? { authorization: `Bearer ${req.token}` } : {}),
      },
      body: JSON.stringify(req.body),
    });
  } catch {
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
  const buffer = await res.arrayBuffer();
  const d0 = performance.now();
  const batch = decodeElements(buffer);
  const t1 = performance.now();
  const timing = parseServerTiming(res.headers.get('server-timing'));
  return {
    ok: true,
    truncated: batch.truncated,
    elements: batch.elements as ElementRecord[],
    stats: {
      totalMs: t1 - t0,
      serverMs: timing['total'] ?? null,
      dbMs: timing['db'] ?? null,
      decodeMs: t1 - d0,
      bytes: buffer.byteLength,
      objects: batch.elements.length,
    },
  };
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
      this.#worker.onmessage = (e: MessageEvent<{ id: number; result: ElementFetchResult }>) => {
        const done = this.#pending.get(e.data.id);
        this.#pending.delete(e.data.id);
        done?.(e.data.result);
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

  fetch(req: ElementFetchRequest): Promise<ElementFetchResult> {
    if (!this.#worker) return fetchElements(req);
    const id = ++this.#seq;
    return new Promise((resolve) => {
      this.#pending.set(id, resolve);
      // Relative URLs resolve against the page, not the worker script.
      this.#worker!.postMessage({ id, req: { ...req, url: new URL(req.url, location.href).href } });
    });
  }

  dispose(): void {
    this.#worker?.terminate();
    this.#worker = null;
  }
}
