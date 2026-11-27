// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { Pool } from 'pg';
import { type BBox, defaultRegistry } from '@wcad/geo-core';
import { type TileScheme, createTileScheme } from '@wcad/tiling';

/**
 * Project registry.
 *
 * The tile scheme is derived from the project's stored extent rather than from environment
 * variables. That matters: client and server must agree on origin, resolutions and tile size
 * exactly, and a scheme configured in two places will eventually be configured differently. The
 * database row is the single source of truth, and `GET /projects` publishes it so the client
 * builds an identical grid instead of guessing.
 */

export interface ProjectInfo {
  readonly id: string;
  readonly name: string;
  readonly crs: string;
  readonly srid: number;
  readonly extent: BBox;
  /** Planner estimate of live objects (cheap); exact counts on 10M rows take seconds. */
  readonly elementCount: number;
  /** Tile cache epoch: bumped by every bulk change, part of the tile cache key (migration 008). */
  readonly tileEpoch: string;
  /** The project's edit counter when this was read: the tile route re-reads when a client is ahead. */
  readonly editSeq: string;
}

const SCHEME_TTL_MS = 60_000;

/** The subset of a pg Pool the registry needs; a user-scoped pool from @wcad/access fits. */
export interface RegistryDb {
  query: Pool['query'];
}

/** Extent for projects without geometry yet; the API and the tile service must agree on it. */
export const DEFAULT_FALLBACK_EXTENT: BBox = [490_000, 4_640_000, 510_000, 4_660_000];

export function fallbackExtentFromEnv(env: Record<string, string | undefined>): BBox {
  return [
    Number(env['PROJECT_MIN_X'] ?? DEFAULT_FALLBACK_EXTENT[0]),
    Number(env['PROJECT_MIN_Y'] ?? DEFAULT_FALLBACK_EXTENT[1]),
    Number(env['PROJECT_MAX_X'] ?? DEFAULT_FALLBACK_EXTENT[2]),
    Number(env['PROJECT_MAX_Y'] ?? DEFAULT_FALLBACK_EXTENT[3]),
  ];
}

/**
 * Lookups take the database handle per call so they run as the requesting user under row-level
 * security (access-control spec §4). The cache holds only the derived tile scheme; callers check
 * the user's permission themselves before relying on a cached entry.
 */
export class ProjectRegistry {
  readonly #cache = new Map<string, { info: ProjectInfo; scheme: TileScheme; at: number }>();

  // Explicit fields, not constructor parameter properties: this service runs under
  // `node --experimental-strip-types`, which erases types without generating code, and a
  // parameter property requires a generated assignment.
  readonly #pool: Pool;
  readonly #fallbackExtent: BBox;
  readonly #maxZoom: number;

  constructor(pool: Pool, fallbackExtent: BBox, maxZoom = 24) {
    this.#pool = pool;
    this.#fallbackExtent = fallbackExtent;
    this.#maxZoom = maxZoom;
  }

  async list(db: RegistryDb = this.#pool): Promise<ProjectInfo[]> {
    const { rows } = await db.query(
      `SELECT p.id::text            AS id,
              p.name                AS name,
              p.crs_code            AS crs,
              Box2D(p.extent::geometry)::text AS extent_text,
              GREATEST(COALESCE((SELECT c.reltuples FROM pg_class c WHERE c.relname = 'elements_p' || p.id), 0), 0)::bigint AS element_count,
              p.tile_epoch::text    AS tile_epoch,
              p.edit_seq::text      AS edit_seq
         FROM projects p
        ORDER BY p.id DESC`,
    );
    return rows.map((r) => this.#toInfo(r));
  }

  async get(projectId: string, db: RegistryDb = this.#pool): Promise<{ info: ProjectInfo; scheme: TileScheme } | null> {
    const cached = this.#cache.get(projectId);
    if (cached && Date.now() - cached.at < SCHEME_TTL_MS) return cached;

    // No COUNT(*) here: this runs whenever a project is opened or its cache entry expires, and
    // counting a 10M-object partition takes seconds. The planner's estimate is enough for display.
    const { rows } = await db.query(
      `SELECT p.id::text            AS id,
              p.name                AS name,
              p.crs_code            AS crs,
              Box2D(p.extent::geometry)::text AS extent_text,
              GREATEST(COALESCE((SELECT c.reltuples FROM pg_class c WHERE c.relname = 'elements_p' || p.id), 0), 0)::bigint AS element_count,
              p.tile_epoch::text    AS tile_epoch,
              p.edit_seq::text      AS edit_seq
         FROM projects p
        WHERE p.id = $1::bigint`,
      [projectId],
    );
    if (rows.length === 0) return null;

    const info = this.#toInfo(rows[0] as Record<string, unknown>);
    const scheme = createTileScheme(info.crs, info.extent, { maxZoom: this.#maxZoom });
    const entry = { info, scheme, at: Date.now() };
    this.#cache.set(projectId, entry);
    return entry;
  }

  /** Dropped after a bulk load so a freshly seeded extent is picked up immediately. */
  invalidate(projectId?: string): void {
    if (projectId) this.#cache.delete(projectId);
    else this.#cache.clear();
  }

  #toInfo(row: Record<string, unknown>): ProjectInfo {
    const crs = (row['crs'] as string) ?? 'EPSG:32635';
    // A project with no geometry yet has a NULL extent; fall back so the pyramid is still valid
    // and the map still renders rather than failing on an empty project.
    // Before anything is imported, fall back to the CRS's own area of use, so a project in, say,
    // BGS2005 gets a pyramid where its coordinates actually are — not the configured default.
    const extent = parseBox2d(row['extent_text'] as string | null) ?? crsExtent(crs) ?? this.#fallbackExtent;
    return {
      id: row['id'] as string,
      name: row['name'] as string,
      crs,
      srid: sridFromCrs(crs),
      extent,
      elementCount: Number(row['element_count'] ?? 0),
      tileEpoch: String(row['tile_epoch'] ?? '0'),
      editSeq: String(row['edit_seq'] ?? '0'),
    };
  }
}

export function sridFromCrs(crs: string): number {
  const m = /^EPSG:(\d+)$/i.exec(crs.trim());
  if (!m) throw new Error(`Cannot derive an SRID from CRS code "${crs}"`);
  return Number(m[1]);
}

export function parseBox2d(text: string | null): BBox | null {
  if (!text) return null;
  const m = /BOX\(([-\d.eE+]+) ([-\d.eE+]+),([-\d.eE+]+) ([-\d.eE+]+)\)/.exec(text);
  if (!m) return null;
  const bbox: BBox = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  // A single-point project has a zero-area extent, which cannot anchor a tile pyramid.
  if (bbox[2] - bbox[0] <= 0 || bbox[3] - bbox[1] <= 0) {
    const pad = 1;
    return [bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad];
  }
  return bbox;
}

/** Area of use of a CRS known to geo-core, or null. */
export function crsExtent(crs: string): BBox | null {
  try {
    const e = defaultRegistry.get(crs).extent;
    return e[2] > e[0] && e[3] > e[1] ? [e[0], e[1], e[2], e[3]] : null;
  } catch {
    return null;
  }
}
