// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/// <reference lib="webworker" />
import { transferables } from './cellPrep/format.ts';
import { type ElementFetchRequest, type ElementFetchResult, fetchElements } from './elementFetch.ts';

/** Downloads and decodes working-copy batches off the main thread (performance spec I, R). */
const running = new Map<number, AbortController>();

self.onmessage = async (e: MessageEvent<{ id: number; req: ElementFetchRequest } | { abort: number }>) => {
  if ('abort' in e.data) {
    running.get(e.data.abort)?.abort();
    running.delete(e.data.abort);
    return;
  }
  const { id, req } = e.data;
  const ctl = new AbortController();
  running.set(id, ctl);
  let result: ElementFetchResult;
  try {
    result = await fetchElements(req, ctl.signal);
  } catch (err) {
    result = { ok: false, status: 0, code: 'bad_data', message: (err as Error).message };
  }
  running.delete(id);
  if (ctl.signal.aborted) return;
  // EXPERIMENT: a prepared cell's arrays move to the main thread without copying.
  const transfer = result.ok && result.prepared ? transferables(result.prepared) : [];
  (self as unknown as Worker).postMessage({ id, result, sentAt: performance.timeOrigin + performance.now() }, transfer);
};
