// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
// EXPERIMENT (2026-12-01): the draw-once sequence (src/map/engine/drawOnce.ts).
import { describe, expect, it } from 'vitest';
import type { Map as OlMap } from 'ol';
import type BaseLayer from 'ol/layer/Base';
import { DrawOnce, type DrawingState } from '../../src/map/engine/drawOnce.ts';

function setup() {
  const states: Array<DrawingState | null> = [];
  const visible = [false, false];
  let complete: (() => void) | null = null;
  const map = { once: (_: string, f: () => void) => (complete = f), render: () => undefined } as unknown as OlMap;
  const layers = visible.map((_, i) => ({ setVisible: (v: boolean) => (visible[i] = v) }) as unknown as BaseLayer);
  const d = new DrawOnce({ map: () => map, layers: () => layers, objects: () => 3, onState: (s) => states.push(s) });
  return { d, states, visible, complete: () => complete?.() };
}

describe('draw once (experiment)', () => {
  it('loads hidden, shows the layers once, and closes on the first complete frame', () => {
    const t = setup();
    t.d.start();
    t.d.progress(1, 4);
    expect(t.d.hidden && t.d.busy).toBe(true);
    t.d.loadEnded();
    expect(t.visible).toEqual([true, true]);
    expect(t.d.hidden).toBe(false);
    expect(t.d.busy).toBe(true);
    t.d.progress(2, 4); // later loads report nothing
    t.complete();
    expect(t.d.busy).toBe(false);
    t.d.loadEnded(); // only once
    expect(t.states).toEqual([{ phase: 'loading', done: 0, total: 0 }, { phase: 'loading', done: 1, total: 4 }, { phase: 'drawing' }, null]);
  });

  it('closes the dialog when the map goes away first', () => {
    const t = setup();
    t.d.start();
    t.d.dispose();
    expect(t.states.at(-1)).toBeNull();
    expect(t.d.busy).toBe(false);
  });
});
