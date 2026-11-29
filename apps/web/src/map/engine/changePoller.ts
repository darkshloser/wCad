// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type BBox, bboxesIntersect } from '@wcad/geo-core';
import type { ElementRecord, GeometryStore } from '@wcad/store-contract';
import { isWorkingSetSource } from '../rules/workingSetPlan.ts';
import type { WorkingCopy } from './workingCopy.ts';

/**
 * Colleagues' edits (performance spec O): every 30 s while the tab is visible, the changes since
 * our edit counter inside the loaded area. Nothing changed = one small request returning nothing.
 */

export const CHANGE_POLL_MS = 30_000;

export interface ChangePollerDeps {
  readonly store: GeometryStore;
  readonly working: WorkingCopy;
  /** The edit counter this client has applied (spec O); null = unknown. */
  editSeq(): string | null;
  setEditSeq(seq: string): void;
  /** The loaded area, or null when nothing (or too much) is loaded. */
  loadedArea(): BBox | null;
  /** Forgets the editable copy and loads the view again. */
  reload(): Promise<void>;
  /** The editable copy changed. */
  afterChange(): void;
  /** An import or undo changed the project wholesale: the shell re-reads it. */
  onRemoteReload(): void;
}

export class ChangePoller {
  #timer: number | null = null;
  #polling = false;
  readonly #deps: ChangePollerDeps;

  constructor(deps: ChangePollerDeps) {
    this.#deps = deps;
  }

  start(): void {
    if (!isWorkingSetSource(this.#deps.store) || this.#deps.editSeq() === null) return;
    this.#timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.poll();
    }, CHANGE_POLL_MS);
  }

  stop(): void {
    if (this.#timer !== null) window.clearInterval(this.#timer);
    this.#timer = null;
  }

  async poll(): Promise<void> {
    const d = this.#deps;
    const store = d.store;
    const since = d.editSeq();
    if (!isWorkingSetSource(store) || since === null || this.#polling) return;
    this.#polling = true;
    try {
      const area = d.loadedArea();
      const r = await store.changesSince(since, area);
      if (r.reload) {
        d.setEditSeq(r.seq);
        await d.reload();
        d.onRemoteReload();
        return;
      }
      if (r.changes.length === 0) {
        d.setEditSeq(r.seq);
        return;
      }
      const deleted = r.changes.filter((c) => c.op === 'delete').map((c) => c.id);
      const changed = r.changes.filter((c) => c.op !== 'delete').map((c) => c.id);
      const fresh: ElementRecord[] = [];
      for (let i = 0; i < changed.length; i += 2000) fresh.push(...(await store.getExact(changed.slice(i, i + 2000))));
      d.working.remove(deleted);
      // Objects moved out of the loaded area are dropped; the rest replace their old versions.
      const inside = area ? fresh.filter((rec) => bboxesIntersect(rec.bbox, area)) : [];
      d.working.remove(fresh.filter((rec) => !inside.includes(rec)).map((rec) => rec.id));
      d.working.add(inside);
      d.setEditSeq(r.seq);
      d.afterChange();
    } catch {
      // Offline or server busy: the next poll tries again.
    } finally {
      this.#polling = false;
    }
  }
}
