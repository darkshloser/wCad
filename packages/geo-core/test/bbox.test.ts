// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { bboxesIntersect } from '../src/bbox.ts';

describe('bboxesIntersect', () => {
  it('overlapping and touching boxes intersect; separate ones do not', () => {
    expect(bboxesIntersect([0, 0, 2, 2], [1, 1, 3, 3])).toBe(true);
    expect(bboxesIntersect([0, 0, 1, 1], [1, 1, 2, 2])).toBe(true); // corner
    expect(bboxesIntersect([0, 0, 1, 1], [1.01, 0, 2, 1])).toBe(false);
    expect(bboxesIntersect([0, 0, 1, 1], [0, 1.01, 1, 2])).toBe(false);
    expect(bboxesIntersect([0, 0, 10, 10], [4, 4, 5, 5])).toBe(true); // inside
  });
});
