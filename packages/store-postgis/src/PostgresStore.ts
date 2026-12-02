// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { Pool, PoolClient } from 'pg';
import type { BBox, ElementKind } from '@wcad/geo-core';
import {
  type Change,
  type CommitResult,
  type Conflict,
  type ElementRecord,
  type GeometryStore,
  type NewElement,
  type QueryOptions,
  type SnapVertex,
  codeToKind,
  kindToCode,
  textBBox,
  textParams,
} from '@wcad/store-contract';
import {
  DEFAULT_TILE_ELEMENT_CAP,
  LOD_COLUMNS,
  type LodLevel,
  type TileCoord,
  type TileScheme,
  dirtyTilesForEdit,
  resolution,
  selectLodForZoom,
  tileBBox,
} from '@wcad/tiling';
import { bboxDiagonal, buildLodGeometries, computeBBox, displayCoords, toWkbGeometry } from './geometryMapping.ts';
import { buildTileQuery, concatMvtLayers } from './tileQuery.ts';
import { decodeEwkb, encodeEwkb, fromHex, toHex } from './wkb.ts';

/**
 * PostGIS-backed GeometryStore (architecture doc section 4).
 *
 * Passes the same conformance suite as the in-memory reference store and the future
 * SQLite-WASM store (guardrail G3) — that equivalence is what makes local and server projects
 * one feature rather than two products.
 *
 * All geometry crosses the wire as EWKB hex rather than WKT, so float64 coordinates round-trip
 * bit-exactly (guardrail G2). See `wkb.ts` for why text encoding was rejected.
 */
export interface PostgresStoreOptions {
  /**
   * Read attributes through the element_metadata() database function instead of the column.
   * Required when connected as the restricted wcad_app role (migration 002), which cannot select
   * the attribute column at all.
   */
  readonly attributesViaFunction?: boolean;
}

export class PostgresStore implements GeometryStore {
  readonly name = 'postgis';

  readonly #pool: Pool;
  readonly #scheme: TileScheme;
  readonly #srid: number;
  readonly #attributesViaFunction: boolean;

  constructor(pool: Pool, scheme: TileScheme, srid: number, opts: PostgresStoreOptions = {}) {
    this.#pool = pool;
    this.#scheme = scheme;
    this.#srid = srid;
    this.#attributesViaFunction = opts.attributesViaFunction ?? false;
  }

  async getExact(ids: readonly string[]): Promise<ElementRecord[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.#pool.query(
      `SELECT id::text, project_id::text, layer_id::text, kind, srid, params, text, block_id::text AS block_id, transform, block_ref, version,
              encode(ST_AsEWKB(geom), 'hex') AS geom_hex,
              z_values,
              (CASE WHEN kind = 7 THEN bbox ELSE Box2D(geom) END)::text AS bbox_text
         FROM elements
        WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`,
      [ids],
    );
    return rows.map(rowToRecord);
  }

  async queryBBox(projectId: string, bbox: BBox, opts: QueryOptions = {}): Promise<ElementRecord[]> {
    const params: unknown[] = [projectId, bbox[0], bbox[1], bbox[2], bbox[3], this.#srid];
    let sql = `
      SELECT id::text, project_id::text, layer_id::text, kind, srid, params, text, block_id::text AS block_id, transform, block_ref, version,
             encode(ST_AsEWKB(geom), 'hex') AS geom_hex,
             z_values,
             (CASE WHEN kind = 7 THEN bbox ELSE Box2D(geom) END)::text AS bbox_text
        FROM elements
       WHERE project_id = $1
         AND deleted_at IS NULL
         AND geom && ST_MakeEnvelope($2, $3, $4, $5, $6)`;

    if (opts.layerIds && opts.layerIds.length > 0) {
      params.push(opts.layerIds);
      sql += ` AND layer_id = ANY($${params.length}::bigint[])`;
    }
    // Deterministic ordering so repeated queries return identical results.
    sql += ' ORDER BY id ASC';
    if (opts.limit !== undefined) {
      params.push(opts.limit);
      sql += ` LIMIT $${params.length}`;
    }

    const { rows } = await this.#pool.query(sql, params);
    return rows.map(rowToRecord);
  }

  /**
   * The working copy for an area (knowledge/performance-and-sync-spec.md, H and P).
   *
   * Bounded first: a count that stops at `limit + 1` decides whether the area is small enough,
   * so the cost never grows with project size, and a zoomed-out view returns `truncated` instead
   * of an arbitrary subset. `exclude` is an area the client already holds: objects touching it
   * were loaded with it and are skipped. No ORDER BY — the client does not need one, and sorting
   * would force reading every matching row before the first is returned.
   */
  /**
   * One cell of the working copy (performance spec S, U): every live object touching `bbox`, at
   * level of detail `lod` (0 = exact). Arcs and circles always come exact (the client draws them
   * from their definition), and an object without a simplified form at that level comes exact.
   * Simplified forms drop Z: they are for display only, and exact geometry is fetched before use.
   * Truncated — nothing returned — when more than `limit` objects touch the cell.
   */
  async cell(
    projectId: string,
    bbox: BBox,
    opts: { limit: number; lod: LodLevel },
  ): Promise<{ truncated: boolean; elements: ElementRecord[] }> {
    const elements: ElementRecord[] = [];
    const r = await this.cellStream(projectId, bbox, opts, (batch) => void elements.push(...batch));
    return { truncated: r.truncated, elements: r.truncated ? [] : elements };
  }

  /**
   * A cell's objects in batches of `batchSize`, through a cursor, so a cell of a million objects
   * never sits in memory as records all at once. Must run inside a transaction (the API's
   * per-request transaction). `onBatch` may be async; the next batch is read after it finished.
   */
  async cellStream(
    projectId: string,
    bbox: BBox,
    opts: { limit: number; lod: LodLevel; batchSize?: number },
    onBatch: (elements: ElementRecord[]) => void | Promise<void>,
  ): Promise<{ truncated: boolean; count: number }> {
    const params: unknown[] = [projectId, bbox[0], bbox[1], bbox[2], bbox[3], this.#srid];
    const where = 'project_id = $1 AND deleted_at IS NULL AND geom && ST_MakeEnvelope($2, $3, $4, $5, $6)';
    const limit = Math.max(0, Math.floor(opts.limit));
    const counted = await this.#pool.query(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM elements WHERE ${where} LIMIT ${limit + 1}) s`,
      params,
    );
    if ((counted.rows[0]?.n ?? 0) > limit) return { truncated: true, count: 0 };
    const column = LOD_COLUMNS[opts.lod];
    // Interpolated identifier from a fixed internal map, never user input.
    if (!/^geom(_lod[123])?$/.test(column)) throw new Error(`Unknown LOD column ${column}`);
    const exact = `kind IN (${kindToCode('arc')}, ${kindToCode('circle')}) OR ${column} IS NULL`;
    const geom = opts.lod === 0 ? 'geom' : `CASE WHEN ${exact} THEN geom ELSE ${column} END`;
    const z = opts.lod === 0 ? 'z_values' : `CASE WHEN ${exact} THEN z_values ELSE NULL END`;
    const batchSize = Math.max(1, Math.floor(opts.batchSize ?? 20_000));
    const cursor = `wcad_cell_${++cursorSeq}`;
    // A cursor lives in one transaction on one connection: inside the API's request transaction
    // this is a savepoint on the same connection; on a plain pool, a transaction of its own.
    const client = await this.#pool.connect();
    await client.query('BEGIN');
    let ok = false;
    try {
      await client.query(
        `DECLARE ${cursor} NO SCROLL CURSOR FOR
         SELECT id::text, project_id::text, layer_id::text, kind, srid, params, text, block_id::text AS block_id, transform, block_ref, version,
                encode(ST_AsEWKB(${geom}), 'hex') AS geom_hex, ${z} AS z_values, (CASE WHEN kind = 7 THEN bbox ELSE Box2D(geom) END)::text AS bbox_text
           FROM elements WHERE ${where}`,
        params,
      );
      let count = 0;
      for (;;) {
        const { rows } = await client.query(`FETCH FORWARD ${batchSize} FROM ${cursor}`);
        if (rows.length === 0) break;
        count += rows.length;
        await onBatch(rows.map(rowToRecord));
        if (rows.length < batchSize) break;
      }
      await client.query(`CLOSE ${cursor}`);
      await client.query('COMMIT');
      ok = true;
      return { truncated: false, count };
    } finally {
      if (!ok) await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  async workingSet(
    projectId: string,
    bbox: BBox,
    opts: { limit: number; exclude?: BBox },
  ): Promise<{ truncated: boolean; elements: ElementRecord[] }> {
    const params: unknown[] = [projectId, bbox[0], bbox[1], bbox[2], bbox[3], this.#srid];
    let where = 'project_id = $1 AND deleted_at IS NULL AND geom && ST_MakeEnvelope($2, $3, $4, $5, $6)';
    if (opts.exclude) {
      params.push(opts.exclude[0], opts.exclude[1], opts.exclude[2], opts.exclude[3]);
      where += ' AND NOT (geom && ST_MakeEnvelope($7, $8, $9, $10, $6))';
    }
    const limit = Math.max(0, Math.floor(opts.limit));
    const counted = await this.#pool.query(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM elements WHERE ${where} LIMIT ${limit + 1}) s`,
      params,
    );
    if ((counted.rows[0]?.n ?? 0) > limit) return { truncated: true, elements: [] };
    const { rows } = await this.#pool.query(
      `SELECT id::text, project_id::text, layer_id::text, kind, srid, params, text, block_id::text AS block_id, transform, block_ref, version,
              encode(ST_AsEWKB(geom), 'hex') AS geom_hex, z_values, (CASE WHEN kind = 7 THEN bbox ELSE Box2D(geom) END)::text AS bbox_text
         FROM elements WHERE ${where}`,
      params,
    );
    return { truncated: false, elements: rows.map(rowToRecord) };
  }

  /**
   * Changes after `since` (performance spec O). `reload` when the client is too far behind (the
   * log was compacted past it), an import happened, or there are too many to apply one by one.
   */
  async changesSince(
    projectId: string,
    since: string,
    opts: { bbox?: BBox; max?: number } = {},
  ): Promise<{ seq: string; reload: boolean; changes: Array<{ id: string; op: 'create' | 'update' | 'delete' }> }> {
    const head = await this.#pool.query('SELECT edit_seq::text AS seq, changes_floor::text AS floor FROM projects WHERE id = $1', [projectId]);
    const seq = (head.rows[0]?.seq as string | undefined) ?? '0';
    if (BigInt(since) < BigInt((head.rows[0]?.floor as string | undefined) ?? '0')) return { seq, reload: true, changes: [] };
    if (BigInt(since) >= BigInt(seq)) return { seq, reload: false, changes: [] };
    const max = opts.max ?? 5_000;
    const params: unknown[] = [projectId, since, max + 1];
    let area = '';
    if (opts.bbox) {
      params.push(opts.bbox[0], opts.bbox[1], opts.bbox[2], opts.bbox[3]);
      area = ' AND (element_id IS NULL OR bbox IS NULL OR bbox && ST_MakeBox2D(ST_Point($4, $5), ST_Point($6, $7)))';
    }
    const { rows } = await this.#pool.query(
      `SELECT element_id::text AS id, op FROM element_changes
        WHERE project_id = $1 AND seq > $2 AND seq <= ${BigInt(seq)}${area}
        ORDER BY seq LIMIT $3`,
      params,
    );
    if (rows.length > max || rows.some((r) => r.id === null)) return { seq, reload: true, changes: [] };
    // Last operation per element wins (create then delete = delete).
    const last = new Map<string, 'create' | 'update' | 'delete'>();
    for (const r of rows) {
      const op = r.op === 1 ? 'create' : r.op === 3 ? 'delete' : 'update';
      const prev = last.get(r.id as string);
      last.set(r.id as string, prev === 'create' && op === 'update' ? 'create' : op);
    }
    return { seq, reload: false, changes: [...last].map(([id, op]) => ({ id, op })) };
  }

  /**
   * Bounded, proximity-ordered exact vertices (architecture doc section 6.2).
   *
   * ST_DumpPoints returns authoritative float64 vertices, never generalized or quantized
   * geometry — snapping to a tile coordinate would violate principle P1 and silently corrupt
   * drawings. The LIMIT is what keeps this bounded on a dense drawing.
   */
  async snapCandidates(projectId: string, bbox: BBox, limit: number): Promise<SnapVertex[]> {
    const cx = (bbox[0] + bbox[2]) / 2;
    const cy = (bbox[1] + bbox[3]) / 2;
    const { rows } = await this.#pool.query(
      `WITH bounds AS (SELECT ST_MakeEnvelope($2, $3, $4, $5, $6) AS g),
            candidates AS (
              SELECT e.id::text AS element_id, dp.path[1] AS idx,
                     ST_NPoints(e.geom) AS n, dp.geom AS pt
                FROM elements e
                CROSS JOIN bounds b
                CROSS JOIN LATERAL ST_DumpPoints(e.geom) dp
               WHERE e.project_id = $1
                 AND e.deleted_at IS NULL
                 AND e.geom && b.g
                 AND ST_Intersects(dp.geom, b.g)
            )
       SELECT element_id, idx, n,
              ST_X(pt) AS x, ST_Y(pt) AS y, ST_Z(pt) AS z
         FROM candidates
        ORDER BY ((ST_X(pt) - $7) ^ 2 + (ST_Y(pt) - $8) ^ 2) ASC, element_id ASC, idx ASC
        LIMIT $9`,
      [projectId, bbox[0], bbox[1], bbox[2], bbox[3], this.#srid, cx, cy, limit],
    );

    return rows.map((r): SnapVertex => ({
      elementId: r.element_id as string,
      x: Number(r.x),
      y: Number(r.y),
      z: r.z === null ? undefined : Number(r.z),
      role: r.idx === 1 || r.idx === r.n ? 'endpoint' : 'vertex',
    }));
  }

  async getMetadata(id: string): Promise<Readonly<Record<string, unknown>> | undefined> {
    // Under the restricted role, attributes are readable only through element_metadata(), which
    // checks "See attributes" and audits the read (access-control spec §4). Trusted connections
    // (owner role: workers, conformance tests) read the column directly.
    const { rows } = await this.#pool.query(
      this.#attributesViaFunction
        ? 'SELECT element_metadata(project_id, id) AS metadata FROM elements WHERE id = $1::bigint AND deleted_at IS NULL'
        : 'SELECT metadata FROM elements WHERE id = $1::bigint AND deleted_at IS NULL',
      [id],
    );
    return (rows[0]?.metadata as Record<string, unknown> | null) ?? undefined;
  }

  /**
   * Atomic optimistic-concurrency commit.
   *
   * Every version is checked before anything is written, inside one transaction. A single stale
   * element rolls the whole batch back — a user action is all-or-nothing, so a move that touches
   * twenty elements can never half-apply.
   */
  async commit(projectId: string, changes: readonly Change[]): Promise<CommitResult> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');

      const conflicts = await this.#checkVersions(client, changes);
      if (conflicts.length > 0) {
        await client.query('ROLLBACK');
        return { ok: false, conflicts };
      }

      const ids: string[] = [];
      const versions: number[] = [];
      const dirty: TileCoord[] = [];
      const ops: number[] = [];
      const boxes: number[] = [];

      for (const change of changes) {
        const result = await this.#applyChange(client, projectId, change);
        ids.push(result.id);
        versions.push(result.version);
        dirty.push(...result.dirtyTiles);
        ops.push(change.op === 'create' ? 1 : change.op === 'delete' ? 3 : 2);
        boxes.push(...(result.box ?? [Number.NaN, Number.NaN, Number.NaN, Number.NaN]));
      }

      await this.#markDirty(client, projectId, dirty);
      // Change log and edit counter (performance spec O, M), in the same transaction.
      const logged = await client.query('SELECT app_log_changes($1, $2::bigint[], $3::smallint[], $4::float8[])::text AS seq', [
        projectId,
        ids,
        ops,
        boxes,
      ]);
      await client.query('COMMIT');
      return { ok: true, ids, versions, seq: logged.rows[0]?.seq as string };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async count(projectId: string): Promise<number> {
    const { rows } = await this.#pool.query(
      'SELECT count(*)::int AS n FROM elements WHERE project_id = $1 AND deleted_at IS NULL',
      [projectId],
    );
    return rows[0]?.n ?? 0;
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  /** Renders one MVT tile, one protobuf layer per CAD layer. */
  async renderTile(
    projectId: string,
    tile: TileCoord,
    opts: { layerIds?: readonly string[]; elementCap?: number } = {},
  ): Promise<Uint8Array> {
    const bounds = tileBBox(this.#scheme, tile);
    const lod = selectLodForZoom(this.#scheme, tile.z);
    const res = resolution(this.#scheme, tile.z);
    const cap = opts.elementCap ?? DEFAULT_TILE_ELEMENT_CAP;

    const layers = await this.#layers(projectId, opts.layerIds);
    const buffers: Uint8Array[] = [];

    // The cap is a budget for the WHOLE tile, so it is shared across layers rather than applied
    // to each one. Applying it per layer multiplies it by the layer count: on a five-layer
    // drawing a "20,000 element" tile actually carried 100,000, which at low zoom produced
    // multi-megabyte tiles that were slow to build and slow to serve even from cache.
    //
    // An equal split is deliberately simple. It can waste budget when one layer is empty and
    // another is dense; a proportional allocation would need a counting pass per layer, which
    // costs more than it saves at this scale.
    const perLayerCap = Math.max(1, Math.floor(cap / Math.max(1, layers.length)));

    for (const layer of layers) {
      const { sql, params } = buildTileQuery({
        projectId,
        layerId: layer.id,
        layerName: layer.name,
        tileBBox: bounds,
        srid: this.#srid,
        lod,
        resolution: res,
        elementCap: perLayerCap,
      });
      const { rows } = await this.#pool.query(sql, [...params]);
      const raw = (rows[0] as { tile?: Buffer } | undefined)?.tile ?? null;
      if (raw && raw.length > 0) buffers.push(new Uint8Array(raw));
    }

    return concatMvtLayers(buffers);
  }

  /** Tiles awaiting rebuild. The tile service evicts these lazily rather than eagerly. */
  async takeDirtyTiles(projectId: string, limit = 1000): Promise<TileCoord[]> {
    const { rows } = await this.#pool.query(
      `DELETE FROM dirty_tiles
        WHERE ctid IN (
          SELECT ctid FROM dirty_tiles WHERE project_id = $1 ORDER BY marked_at ASC LIMIT $2
        )
        RETURNING z, x, y`,
      [projectId, limit],
    );
    return rows.map((r) => ({ z: r.z as number, x: r.x as number, y: r.y as number }));
  }

  async #layers(projectId: string, layerIds?: readonly string[]): Promise<Array<{ id: string; name: string }>> {
    const params: unknown[] = [projectId];
    let sql = 'SELECT id::text, name FROM layers WHERE project_id = $1 AND visible';
    if (layerIds && layerIds.length > 0) {
      params.push(layerIds);
      sql += ` AND id = ANY($${params.length}::bigint[])`;
    }
    sql += ' ORDER BY priority ASC, id ASC';
    const { rows } = await this.#pool.query(sql, params);
    return rows.map((r) => ({ id: r.id as string, name: r.name as string }));
  }

  async #checkVersions(client: PoolClient, changes: readonly Change[]): Promise<Conflict[]> {
    const conflicts: Conflict[] = [];
    for (const change of changes) {
      if (change.op === 'create') continue;
      // FOR UPDATE so a concurrent committer cannot slip in between the check and the write.
      const { rows } = await client.query(
        'SELECT version FROM elements WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE',
        [change.id],
      );
      const actual = rows[0]?.version as number | undefined;
      if (actual === undefined) {
        conflicts.push({ id: change.id, expectedVersion: change.baseVersion, actualVersion: 0 });
      } else if (actual !== change.baseVersion) {
        conflicts.push({ id: change.id, expectedVersion: change.baseVersion, actualVersion: actual });
      }
    }
    return conflicts;
  }

  async #applyChange(
    client: PoolClient,
    projectId: string,
    change: Change,
  ): Promise<{ id: string; version: number; dirtyTiles: TileCoord[]; box: BBox | null }> {
    if (change.op === 'delete') {
      const { rows } = await client.query(
        `UPDATE elements SET deleted_at = now(), version = version + 1
          WHERE id = $1::bigint RETURNING (CASE WHEN kind = 7 THEN bbox ELSE Box2D(geom) END)::text AS bbox_text`,
        [change.id],
      );
      const before = rows[0] ? parseBox2d(rows[0].bbox_text as string) : null;
      return {
        id: change.id,
        version: 0,
        dirtyTiles: [...dirtyTilesForEdit(this.#scheme, before, null).tiles],
        box: before,
      };
    }

    if (change.op === 'create') {
      const el = change.element;
      const encoded = this.#encode(el);
      const { rows } = await client.query(
        `INSERT INTO elements
           (project_id, layer_id, kind, srid, geom, z_values, params,
            geom_lod1, geom_lod2, geom_lod3, bbox, bbox_diag, metadata, version, text)
         VALUES ($1, $2, $3, $4,
                 ST_GeomFromEWKB(decode($5, 'hex')),
                 $6, $7,
                 ${lodExpr(8)}, ${lodExpr(9)}, ${lodExpr(10)},
                 ${bboxExpr('$5', 14)}, $11, $12, 1, $13)
         RETURNING id::text`,
        [
          projectId,
          el.layerId,
          kindToCode(el.kind),
          this.#srid,
          encoded.geomHex,
          encoded.zValues,
          el.params ?? null,
          encoded.lod1Hex,
          encoded.lod2Hex,
          encoded.lod3Hex,
          encoded.bboxDiag,
          el.metadata ?? null,
          el.kind === 'text' ? (el.text ?? '') : null,
          ...textBoxParams(el.kind, encoded.bbox),
        ],
      );
      return {
        id: rows[0]!.id as string,
        version: 1,
        dirtyTiles: [...dirtyTilesForEdit(this.#scheme, null, encoded.bbox).tiles],
        box: encoded.bbox,
      };
    }

    // Update: read the previous footprint first so the old tiles are invalidated too, otherwise
    // a moved element leaves a ghost behind in the cache.
    const { rows: prevRows } = await client.query(
      `SELECT layer_id::text, kind, params, text, bbox::text AS bbox_text,
              encode(ST_AsEWKB(geom), 'hex') AS geom_hex, z_values
         FROM elements WHERE id = $1::bigint`,
      [change.id],
    );
    const prev = prevRows[0];
    if (!prev) throw new Error(`Element ${change.id} vanished mid-commit`);
    const before = parseBox2d(prev.bbox_text as string);

    const merged: NewElement = {
      projectId,
      layerId: change.element.layerId ?? (prev.layer_id as string),
      kind: change.element.kind ?? codeToKind(prev.kind as number),
      crs: change.element.crs ?? String(this.#srid),
      coords: change.element.coords ?? decodeCoords(prev.geom_hex as string, prev.z_values as number[] | null),
      params: change.element.params ?? (prev.params as Record<string, number> | null) ?? undefined,
      text: change.element.text ?? (prev.text as string | null) ?? undefined,
    };
    const encoded = this.#encode(merged);

    // Attributes are written only when the change carries them, and never read here: under the
    // restricted wcad_app role the attribute column is not even selectable (access-control spec
    // §4), and an UPDATE that mentions a column in an expression needs SELECT on it.
    const setsMetadata = change.element.metadata !== undefined;

    const { rows } = await client.query(
      `UPDATE elements SET
          layer_id = $2, kind = $3,
          geom = ST_GeomFromEWKB(decode($4, 'hex')),
          z_values = $5, params = $6,
          geom_lod1 = ${lodExpr(7)}, geom_lod2 = ${lodExpr(8)}, geom_lod3 = ${lodExpr(9)},
          bbox = ${bboxExpr('$4', 12)}, bbox_diag = $10, text = $11,
          ${setsMetadata ? 'metadata = $16,' : ''} version = version + 1, updated_at = now()
        WHERE id = $1::bigint
        RETURNING version`,
      [
        change.id,
        merged.layerId,
        kindToCode(merged.kind),
        encoded.geomHex,
        encoded.zValues,
        merged.params ?? null,
        encoded.lod1Hex,
        encoded.lod2Hex,
        encoded.lod3Hex,
        encoded.bboxDiag,
        merged.kind === 'text' ? (merged.text ?? '') : null,
        ...textBoxParams(merged.kind, encoded.bbox),
        ...(setsMetadata ? [change.element.metadata ?? null] : []),
      ],
    );

    return {
      id: change.id,
      version: rows[0]!.version as number,
      dirtyTiles: [...dirtyTilesForEdit(this.#scheme, before, encoded.bbox).tiles],
      // Old and new footprint: a client looking at either place needs to hear about the change.
      box: before
        ? [
            Math.min(before[0], encoded.bbox[0]),
            Math.min(before[1], encoded.bbox[1]),
            Math.max(before[2], encoded.bbox[2]),
            Math.max(before[3], encoded.bbox[3]),
          ]
        : encoded.bbox,
    };
  }

  #encode(el: NewElement) {
    // Circles and arcs: the stored path is tessellated from params, not the clicked points.
    const path = displayCoords(el.kind, el.coords, el.params);
    const geom = toWkbGeometry(el.kind, path, this.#srid);
    const lods = buildLodGeometries(el.kind, path, this.#srid);
    // A text's footprint is its box, not its anchor (text spec §2): selection and loading find it
    // by the area it covers.
    const anchor = el.coords[0];
    const bbox =
      el.kind === 'text' && anchor
        ? textBBox([anchor[0]!, anchor[1]!], el.text ?? '', textParams(el.params))
        : computeBBox(path);
    const zValues = path.every((c) => c.length >= 3) ? path.map((c) => c[2]!) : null;

    return {
      geomHex: toHex(encodeEwkb(geom)),
      lod1Hex: lods.lod1 ? toHex(encodeEwkb(lods.lod1)) : null,
      lod2Hex: lods.lod2 ? toHex(encodeEwkb(lods.lod2)) : null,
      lod3Hex: lods.lod3 ? toHex(encodeEwkb(lods.lod3)) : null,
      zValues,
      bbox,
      bboxDiag: bboxDiagonal(bbox),
    };
  }

  async #markDirty(client: PoolClient, projectId: string, tiles: readonly TileCoord[]): Promise<void> {
    if (tiles.length === 0) return;
    // ON CONFLICT DO NOTHING: a tile already queued for rebuild does not need queuing twice.
    await client.query(
      `INSERT INTO dirty_tiles (project_id, z, x, y)
       SELECT $1, z, x, y FROM UNNEST($2::int[], $3::int[], $4::int[]) AS t(z, x, y)
       ON CONFLICT DO NOTHING`,
      [projectId, tiles.map((t) => t.z), tiles.map((t) => t.x), tiles.map((t) => t.y)],
    );
  }
}

/**
 * The stored footprint: the geometry's own box, or — for a text, whose geometry is its anchor — the
 * text box passed in parameters `$first`..`$first+3` (NULL for other kinds).
 */
function bboxExpr(geomParam: string, first: number): string {
  const p = (i: number) => `$${first + i}::float8`;
  return `CASE WHEN ${p(0)} IS NULL THEN Box2D(ST_GeomFromEWKB(decode(${geomParam}, 'hex')))
               ELSE ST_MakeBox2D(ST_Point(${p(0)}, ${p(1)}), ST_Point(${p(2)}, ${p(3)})) END`;
}

function textBoxParams(kind: ElementKind, bbox: BBox): Array<number | null> {
  return kind === 'text' ? [bbox[0], bbox[1], bbox[2], bbox[3]] : [null, null, null, null];
}

/** NULL rather than an empty geometry when a LOD level collapses — see buildLodGeometries. */
function lodExpr(index: number): string {
  return `CASE WHEN $${index}::text IS NULL THEN NULL ELSE ST_GeomFromEWKB(decode($${index}, 'hex')) END`;
}

function decodeCoords(geomHex: string, zValues: number[] | null): number[][] {
  const geom = decodeEwkb(fromHex(geomHex));
  return geom.coordinates.map((c, i) => {
    const xy = [c[0]!, c[1]!];
    if (c.length >= 3) return [...xy, c[2]!];
    if (zValues && zValues[i] !== undefined) return [...xy, zValues[i]!];
    return xy;
  });
}

function parseBox2d(text: string | null): BBox | null {
  if (!text) return null;
  const m = /BOX\(([-\d.eE+]+) ([-\d.eE+]+),([-\d.eE+]+) ([-\d.eE+]+)\)/.exec(text);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

/** Names cursors uniquely within a connection's transaction. */
let cursorSeq = 0;

function rowToRecord(row: Record<string, unknown>): ElementRecord {
  const coords = decodeCoords(row['geom_hex'] as string, (row['z_values'] as number[] | null) ?? null);
  const bbox = parseBox2d(row['bbox_text'] as string) ?? computeBBox(coords);
  return {
    id: row['id'] as string,
    projectId: row['project_id'] as string,
    layerId: row['layer_id'] as string,
    kind: codeToKind(row['kind'] as number) as ElementKind,
    crs: `EPSG:${row['srid']}`,
    coords,
    params: (row['params'] as Record<string, number> | null) ?? undefined,
    ...(typeof row['text'] === 'string' ? { text: row['text'] as string } : {}),
    ...(row['block_id'] != null && Array.isArray(row['transform']) && (row['transform'] as unknown[]).length === 6
      ? { blockId: String(row['block_id']), transform: (row['transform'] as unknown[]).map(Number) }
      : {}),
    ...(row['block_ref'] && typeof row['block_ref'] === 'object' ? { blockRef: row['block_ref'] as Record<string, unknown> } : {}),
    metadata: undefined, // fetched lazily; never on the render path
    version: row['version'] as number,
    bbox,
  };
}
