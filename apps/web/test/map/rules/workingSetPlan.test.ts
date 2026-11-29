// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { contains, nextLoad, ringAround } from '../../../src/map/rules/workingSetPlan.ts';

describe('working copy planning (performance spec H, P)', () => {
  const view = [0, 0, 100, 50] as const;

  it('loads the view plus half a view on every side', () => {
    expect(ringAround(view)).toEqual([-50, -25, 150, 75]);
    expect(nextLoad({ kind: 'none' }, view)).toEqual({ kind: 'load', area: [-50, -25, 150, 75], exclude: null, fallback: view });
  });

  it('costs nothing to pan or zoom in inside the loaded area', () => {
    const loaded = { kind: 'loaded', area: ringAround(view) } as const;
    expect(nextLoad(loaded, [40, 10, 140, 60])).toEqual({ kind: 'none' });
    expect(nextLoad(loaded, [40, 20, 60, 30])).toEqual({ kind: 'none' });
  });

  it('asks only for new objects when the view leaves the loaded area', () => {
    const area = ringAround(view);
    const step = nextLoad({ kind: 'loaded', area }, [120, 0, 220, 50]);
    expect(step).toMatchObject({ kind: 'load', area: [70, -25, 270, 75], exclude: area });
  });

  it('starts afresh when the new area does not overlap the old one', () => {
    const step = nextLoad({ kind: 'loaded', area: ringAround(view) }, [1000, 1000, 1100, 1050]);
    expect(step).toMatchObject({ kind: 'load', exclude: null });
  });

  it('does not re-ask for the same too-dense view, but tries again after zooming in', () => {
    expect(nextLoad({ kind: 'too-many', area: view }, view)).toEqual({ kind: 'none' });
    expect(nextLoad({ kind: 'too-many', area: view }, [10, 10, 20, 15])).toMatchObject({ kind: 'load' });
  });

  it('contains is inclusive', () => {
    expect(contains(view, view)).toBe(true);
    expect(contains(view, [0, 0, 100.0001, 50])).toBe(false);
  });
});
