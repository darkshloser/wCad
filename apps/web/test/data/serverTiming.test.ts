// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { parseServerTiming } from '../../src/data/elementFetch.ts';

describe('Server-Timing parsing (performance spec §1)', () => {
  it('reads db and total durations', () => {
    expect(parseServerTiming('db;dur=12.5;desc="4 queries", total;dur=20.1')).toEqual({ db: 12.5, total: 20.1 });
  });
  it('ignores entries without a duration and a missing header', () => {
    expect(parseServerTiming('cache;desc=hit, total;dur=3')).toEqual({ total: 3 });
    expect(parseServerTiming(null)).toEqual({});
  });
});
