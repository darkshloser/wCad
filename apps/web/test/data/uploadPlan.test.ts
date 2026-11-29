// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { MIN_PART_BYTES, PartScheduler, SpeedMeter, START_PART_BYTES, missingRanges, secondsLeft } from '../../src/data/uploadPlan.ts';

const MB = 1024 * 1024;

describe('adaptive upload parts (import spec §5.2)', () => {
  it('finds the gaps between received parts, overlaps included', () => {
    expect(missingRanges([], 10)).toEqual([{ offset: 0, length: 10 }]);
    expect(missingRanges([[0, 4], [6, 2]], 10)).toEqual([
      { offset: 4, length: 2 },
      { offset: 8, length: 2 },
    ]);
    expect(missingRanges([[0, 8], [2, 2], [8, 2]], 10)).toEqual([]);
  });

  it('starts at 1 MB and grows while parts arrive quickly, up to the server limit', () => {
    const s = new PartScheduler([{ offset: 0, length: 100 * MB }], { max: 8 * MB });
    const a = s.next()!;
    expect(a).toEqual({ offset: 0, length: START_PART_BYTES });
    s.succeeded(a, 300);
    expect(s.next()!.length).toBe(2 * MB);
    s.succeeded({ offset: 0, length: 2 * MB }, 300);
    s.succeeded({ offset: 0, length: 4 * MB }, 300);
    s.succeeded({ offset: 0, length: 8 * MB }, 300);
    expect(s.partSize).toBe(8 * MB);
  });

  it('a slow part does not grow the size', () => {
    const s = new PartScheduler([{ offset: 0, length: 10 * MB }], { max: 8 * MB });
    s.succeeded(s.next()!, 5000);
    expect(s.partSize).toBe(START_PART_BYTES);
  });

  it('a stalled part goes first again, in smaller pieces, down to the minimum', () => {
    const s = new PartScheduler([{ offset: 0, length: 3 * MB }], { max: 8 * MB });
    const first = s.next()!;
    s.giveBack(first);
    expect(s.stalled()).toBe(true);
    expect(s.next()).toEqual({ offset: 0, length: MB / 2 });
    expect(s.next()).toEqual({ offset: MB / 2, length: MB / 2 });
    while (s.stalled());
    expect(s.partSize).toBe(MIN_PART_BYTES);
    expect(s.stalled()).toBe(false);
  });

  it('covers every byte exactly once when nothing fails', () => {
    const s = new PartScheduler([{ offset: 0, length: 5 * MB + 123 }], { max: 8 * MB });
    let pos = 0;
    for (let p = s.next(); p; p = s.next()) {
      expect(p.offset).toBe(pos);
      pos += p.length;
      s.succeeded(p, 100);
    }
    expect(pos).toBe(5 * MB + 123);
  });

  it('speed is unknown for the first second, then averaged over recent samples', () => {
    const m = new SpeedMeter(5000);
    m.add(0, 0);
    m.add(500, 1 * MB);
    expect(m.bytesPerSecond()).toBeNull();
    m.add(2000, 4 * MB);
    expect(m.bytesPerSecond()).toBe(2 * MB);
    expect(secondsLeft(10 * MB, 2 * MB)).toBe(5);
    expect(secondsLeft(10 * MB, null)).toBeNull();
  });
});
