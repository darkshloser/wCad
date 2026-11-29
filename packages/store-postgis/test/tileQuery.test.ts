// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { LOD_COLUMNS, MVT_EXTENT, minFeatureSize } from '@wcad/tiling';
import { buildTileQuery, concatMvtLayers } from '../src/tileQuery.ts';

const base = {
  projectId: '1',
  layerId: '7',
  layerName: 'PARCELS',
  tileBBox: [500_000, 4_650_000, 500_100, 4_650_100] as const,
  srid: 32635,
  lod: 1 as const,
  resolution: 0.25,
  elementCap: 20_000,
};

describe('tile query construction', () => {
  it('selects the geometry column matching the requested LOD', () => {
    for (const lod of [0, 1, 2, 3] as const) {
      const { sql } = buildTileQuery({ ...base, lod });
      expect(sql).toContain(`e.${LOD_COLUMNS[lod]}`);
    }
  });

  it('parameterizes every value, interpolating only the column name', () => {
    const { sql, params } = buildTileQuery(base);
    expect(sql).not.toContain('500000');
    expect(sql).not.toContain('PARCELS');
    expect(params[0]).toBe(500_000);
    expect(params[11]).toBe('PARCELS');
  });

  it('draws points at every zoom: own branch, no size cull, one per 2 px, even thinning (spec W)', () => {
    const { sql, params } = buildTileQuery(base);
    expect(params[12]).toBe(base.resolution * 2);
    const points = sql.slice(sql.indexOf('points AS ('), sql.indexOf('combined AS ('));
    expect(points).toContain('e.kind = 1');
    expect(points).toContain('e.bbox_diag < $10');
    expect(points).toContain('DISTINCT ON (e.kind, floor(ST_X(e.geom) / $13), floor(ST_Y(e.geom) / $13))');
    expect(points).toContain('ORDER BY d.h');
    expect(points).toContain('LIMIT $11');
    expect(sql).toMatch(/UNION ALL\s+SELECT \* FROM points/);
  });

  it('never puts texts into tiles (text spec §1)', () => {
    const { sql } = buildTileQuery(base);
    const picked = sql.slice(sql.indexOf('picked AS ('), sql.indexOf('points AS ('));
    expect(picked).toContain('e.kind <> 7');
  });

  it('passes the tile envelope and SRID in the expected order', () => {
    const { params } = buildTileQuery(base);
    expect(params.slice(0, 5)).toEqual([500_000, 4_650_000, 500_100, 4_650_100, 32635]);
  });

  it('derives the small-feature cull threshold from resolution', () => {
    const { params } = buildTileQuery(base);
    expect(params[9]).toBe(minFeatureSize(0.25));
    const coarse = buildTileQuery({ ...base, resolution: 100 });
    expect(coarse.params[9] as number).toBeGreaterThan(params[9] as number);
  });

  it('applies the element cap as a LIMIT', () => {
    const { sql, params } = buildTileQuery({ ...base, elementCap: 500 });
    expect(sql).toContain('LIMIT $11');
    expect(params[10]).toBe(500);
  });

  it('orders deterministically so cached tiles are byte-stable', () => {
    const { sql } = buildTileQuery(base);
    expect(sql).toContain('ORDER BY e.bbox_diag DESC, e.id ASC');
  });

  it('clips to tile geometry only after the cap is applied', () => {
    const { sql } = buildTileQuery(base);
    // ST_AsMVTGeom must run on the picked rows, not on every candidate: at low zoom the
    // difference is hundreds of thousands of discarded tile-geometry transforms per tile.
    const limitAt = sql.lastIndexOf('LIMIT $11');
    const clipAt = sql.indexOf('ST_AsMVTGeom');
    expect(limitAt).toBeGreaterThan(-1);
    expect(clipAt).toBeGreaterThan(limitAt);
  });

  it('draws block references as one marker, never their shape (block-management spec §4)', () => {
    const { sql } = buildTileQuery(base);
    // No per-reference geometry work in the database: the editable copy draws the block's shape.
    expect(sql).not.toContain('ST_Affine');
    expect(sql).not.toContain('block_definitions');
    const points = sql.slice(sql.indexOf('points AS ('), sql.indexOf('combined AS ('));
    expect(points).toContain('e.kind = 8');
    expect(points).toContain('DISTINCT ON (e.kind,');
  });

  it('a block reference is in exactly one branch', () => {
    const { sql } = buildTileQuery(base);
    const picked = sql.slice(sql.indexOf('picked AS ('), sql.indexOf('points AS ('));
    expect(picked).toContain('e.kind <> 8');
  });

  it('uses the precomputed bbox_diag rather than a per-row function call', () => {
    const { sql } = buildTileQuery(base);
    expect(sql).toContain('e.bbox_diag');
    expect(sql).not.toContain('ST_BoundingDiagonal');
    expect(sql).not.toContain('ST_Area');
  });

  it('excludes soft-deleted rows', () => {
    expect(buildTileQuery(base).sql).toContain('e.deleted_at IS NULL');
  });

  it('scopes to one project and one layer', () => {
    const { sql, params } = buildTileQuery(base);
    expect(sql).toContain('e.project_id = $8');
    expect(sql).toContain('e.layer_id = $9');
    expect(params[7]).toBe('1');
    expect(params[8]).toBe('7');
  });

  it('defaults to the standard MVT extent and a clipping buffer', () => {
    const { params } = buildTileQuery(base);
    expect(params[5]).toBe(MVT_EXTENT);
    expect(params[6]).toBe(64);
  });

  it('produces identical SQL and params for identical input', () => {
    expect(buildTileQuery(base)).toEqual(buildTileQuery(base));
  });
});

describe('MVT layer concatenation', () => {
  it('returns an empty buffer when every layer is empty', () => {
    expect(concatMvtLayers([])).toHaveLength(0);
    expect(concatMvtLayers([new Uint8Array(0), new Uint8Array(0)])).toHaveLength(0);
  });

  it('returns the single buffer unchanged', () => {
    const one = new Uint8Array([1, 2, 3]);
    expect(concatMvtLayers([one])).toBe(one);
  });

  it('concatenates in order and drops empties', () => {
    const out = concatMvtLayers([new Uint8Array([1, 2]), new Uint8Array(0), new Uint8Array([3])]);
    expect([...out]).toEqual([1, 2, 3]);
  });

  it('preserves total byte length', () => {
    const parts = [new Uint8Array(10).fill(7), new Uint8Array(5).fill(9)];
    expect(concatMvtLayers(parts)).toHaveLength(15);
  });
});
