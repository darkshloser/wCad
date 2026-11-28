// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { PostgresStore, fallbackExtentFromEnv } from '@wcad/store-postgis';
import { type UserContext, createTokenVerifier, tilePrepPool, userScopedPool } from '@wcad/access';
import {
  gridTag,
  gridTileKey,
  isInPyramid,
  isPrepared,
  preparedLevels,
  stripGridTag,
} from '@wcad/tiling';
import { TileCache } from './cache.ts';
import { ProjectRegistry } from './projects.ts';
import { TileAccess, TileAccessError } from './access.ts';
import { FilesystemTier, ValkeyTier } from './tiers.ts';

/**
 * Tile service (architecture doc section 5).
 *
 * Deployed separately from the API so heavy read traffic cannot starve edit traffic, and reads
 * from a PostgreSQL replica when one is configured. Stateless, so it scales by replica count.
 *
 * The tile scheme for each project is derived from that project's stored extent, not from
 * configuration — see `projects.ts` for why.
 *
 * Access (knowledge/access-control-spec.md §4): every tile request needs a valid Keycloak token
 * and "See geometry" in the project. The service connects as the restricted wcad_app role and
 * generates tiles AS the requesting user, so row-level security applies to tile queries too.
 * Tiles carry geometry and style ids only — never attributes.
 */

const PORT = Number(process.env['PORT'] ?? 3001);
const DATABASE_URL = process.env['DATABASE_URL_REPLICA'] ?? process.env['DATABASE_URL'] ?? '';
const VALKEY_URL = process.env['VALKEY_URL'] ?? 'redis://valkey:6379';
const TILE_CACHE_PATH = process.env['TILE_CACHE_PATH'] ?? '/var/lib/wcad/objects/tiles';

/** Only used for projects that contain no geometry yet; shared with the API (same scheme). */
const FALLBACK_EXTENT = fallbackExtentFromEnv(process.env);
const WEB_ORIGIN = process.env['WEB_ORIGIN'] ?? process.env['CORS_ORIGIN'] ?? 'http://localhost:5173';

const pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
const access = new TileAccess(
  pool,
  createTokenVerifier({
    issuer: process.env['OIDC_ISSUER'] ?? '',
    jwksUrl: process.env['OIDC_JWKS_URL'] ?? '',
    audience: process.env['OIDC_AUDIENCE'] ?? 'wcad-api',
  }),
);

/** The user a tile is being generated for; read by the cache's generate() below. */
const requestUser = new AsyncLocalStorage<UserContext>();
const db = () => {
  const ctx = requestUser.getStore();
  if (!ctx) throw new Error('Tile generation outside a request');
  return userScopedPool(pool, ctx);
};
const valkey = new Redis(VALKEY_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
const registry = new ProjectRegistry(pool, FALLBACK_EXTENT);
/** Builds tiles for background refresh and preparation (performance spec L) — never for a user. */
const prepDb = tilePrepPool(pool);
/** Protects /admin/prepare; unset = the endpoint is disabled. */
const ADMIN_SECRET = process.env['TILES_ADMIN_SECRET'] ?? '';

async function renderKey(key: string, scoped: ReturnType<typeof db>): Promise<Uint8Array> {
  const parsed = parseKey(key);
  if (!parsed) return new Uint8Array(0);
  const project = await registry.get(parsed.projectId, scoped);
  if (!project) return new Uint8Array(0);
  const store = new PostgresStore(scoped, project.scheme, project.info.srid);
  return store.renderTile(parsed.projectId, parsed.tile, parsed.layerIds ? { layerIds: parsed.layerIds } : {});
}

/**
 * Tiles are stored compressed (performance spec X): built and compressed once, then sent as they
 * are to every browser. An empty tile stays empty.
 */
async function renderStored(key: string, scoped: ReturnType<typeof db>): Promise<Uint8Array> {
  const raw = await renderKey(key, scoped);
  return raw.length === 0 ? raw : new Uint8Array(await gzip(raw, { level: 6 }));
}

const gzip = promisify(gzipCb) as (data: Uint8Array, opts?: { level?: number }) => Promise<Buffer>;
const gunzip = promisify(gunzipCb) as (data: Uint8Array) => Promise<Buffer>;
const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

const cache = new TileCache(new ValkeyTier(valkey), new FilesystemTier(TILE_CACHE_PATH), {
  generate: (key) => renderStored(key, db()),
});

/**
 * Background rebuilds, one at a time so preparation never competes with viewers for the
 * database. Keys already queued are not queued twice.
 */
const backgroundQueue = new Set<string>();
let backgroundRunning = false;
function refreshInBackground(keys: readonly string[]): void {
  for (const k of keys) backgroundQueue.add(k);
  if (backgroundRunning) return;
  backgroundRunning = true;
  void (async () => {
    while (backgroundQueue.size > 0) {
      const key = backgroundQueue.values().next().value as string;
      backgroundQueue.delete(key);
      try {
        await cache.refresh(key, (k) => renderStored(k, prepDb));
      } catch (err) {
        console.warn(`[tiles] background rebuild of ${key} failed: ${(err as Error).message}`);
        await cache.invalidate(key); // fall back to rebuilding on the next request
      }
    }
    backgroundRunning = false;
  })();
}

/** Cache key of a tile of `project`: grid and tile epoch included (migration 008). */
type Project = NonNullable<Awaited<ReturnType<typeof registry.get>>>;
const keyOf = (project: Project, projectId: string, tile: { z: number; x: number; y: number }, layerIds?: readonly string[]) =>
  gridTileKey(project.scheme, projectId, tile, layerIds, project.info.tileEpoch);

/** Queues every prepared-level tile of a project (after an import, or on demand). */
async function prepareProject(projectId: string): Promise<number> {
  registry.invalidate(projectId);
  const project = await registry.get(projectId, prepDb);
  if (!project) return 0;
  const levels = preparedLevels(project.scheme, project.info.extent);
  refreshInBackground(levels.tiles.map((t) => keyOf(project, projectId, t)));
  return levels.tiles.length;
}

/**
 * After an import, its undo or a cancel (import spec §4). Such a bulk change bumps the project's
 * tile epoch (migration 008), so re-reading the project gives new cache keys for EVERY tile: none
 * cached before the change can be served again, however many there were. Evicting tiles one by one
 * did not scale — a whole-project change touches millions of detailed tiles, eviction stopped at a
 * cap, and removed objects stayed visible. The zoomed-out levels are then prepared afresh; detailed
 * tiles are built on request.
 */
async function afterChange(projectId: string): Promise<{ gridChanged: boolean; epoch: string; preparing: number }> {
  const before = await registry.get(projectId, prepDb);
  const preparing = await prepareProject(projectId); // re-reads the project (new extent, new epoch)
  const project = await registry.get(projectId, prepDb);
  if (!project) return { gridChanged: false, epoch: '0', preparing: 0 };
  return { gridChanged: !before || gridTag(before.scheme) !== gridTag(project.scheme), epoch: project.info.tileEpoch, preparing };
}

const TILE_ROUTE = /^\/tiles\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.mvt$/;

const server = createServer(async (req, res) => {
  const started = performance.now();
  const url = new URL(req.url ?? '/', 'http://localhost');

  // CORS: only the wCAD web app, which sends the user's token in the Authorization header.
  res.setHeader('access-control-allow-origin', WEB_ORIGIN);
  res.setHeader('access-control-expose-headers', 'server-timing');
  res.setHeader('vary', 'origin');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-methods': 'GET, OPTIONS',
      'access-control-allow-headers': 'authorization',
      'access-control-max-age': '600',
    });
    return res.end();
  }

  try {
    if (url.pathname === '/health') {
      await pool.query('SELECT 1');
      return json(res, 200, { status: 'ok', service: 'tiles' });
    }

    if (url.pathname === '/metrics') {
      return json(res, 200, {
        ...cache.stats,
        hitRate: Number(cache.hitRate.toFixed(4)),
      });
    }

    // Project discovery moved to the API (GET /projects, GET /projects/:id), which lists only
    // the projects the signed-in user may see.

    if (url.pathname === '/admin/refresh') {
      registry.invalidate();
      return json(res, 200, { status: 'project cache cleared' });
    }

    // Prepares a project's zoomed-out tiles in the background (performance spec L). Called by the
    // workers after an import; protected by a shared secret because it is expensive.
    if (url.pathname === '/admin/prepare') {
      if (!ADMIN_SECRET || req.headers['x-wcad-admin'] !== ADMIN_SECRET) return json(res, 404, { error: 'Not found' });
      const projectId = url.searchParams.get('project') ?? '';
      if (!/^\d{1,18}$/.test(projectId)) return json(res, 400, { error: 'project must be a project id' });
      const queued = await prepareProject(projectId);
      return json(res, 202, { status: 'preparing', project: projectId, tiles: queued });
    }

    if (url.pathname === '/admin/after-change') {
      if (!ADMIN_SECRET || req.headers['x-wcad-admin'] !== ADMIN_SECRET) return json(res, 404, { error: 'Not found' });
      const projectId = url.searchParams.get('project') ?? '';
      if (!/^\d{1,18}$/.test(projectId)) return json(res, 400, { error: 'project must be a project id' });
      return json(res, 200, { project: projectId, ...(await afterChange(projectId)) });
    }

    const match = TILE_ROUTE.exec(url.pathname);
    if (!match) return json(res, 404, { error: 'Not found' });

    const projectId = match[1]!;
    const tile = { z: Number(match[2]), x: Number(match[3]), y: Number(match[4]) };
    const layerIds = url.searchParams.get('layers')?.split(',').filter(Boolean);

    if (!/^\d{1,18}$/.test(projectId)) return json(res, 404, { error: 'Project not found.' });
    const user = await access.authenticate(req.headers['authorization']);
    await access.requireGeometry(user, projectId);

    return await requestUser.run(user, async () => {
    // `?v=` is the project's edit counter as the client knows it. A client ahead of the cached
    // project (it saw an import or undo finish before this process re-read the project) forces a
    // re-read, so the tile is never cut — and cached "forever" — under the previous tile epoch.
    const v = url.searchParams.get('v') ?? '';
    const hasVersion = /^\d{1,18}$/.test(v);
    let project = await registry.get(projectId, db());
    if (project && hasVersion && BigInt(v) > BigInt(project.info.editSeq)) {
      registry.invalidate(projectId);
      project = await registry.get(projectId, db());
    }
    if (!project) return json(res, 404, { error: 'Project not found.' });

    // A tile outside the pyramid does not exist; asking for one is a client mistake, not a
    // server failure. Answer 404 with a reason instead of letting tileBBox throw into a 500 and a
    // stack trace per request.
    if (!isInPyramid(project.scheme, tile)) {
      return json(res, 404, {
        error: 'Tile outside the pyramid',
        detail: `${tile.z}/${tile.x}/${tile.y} — zoom ${tile.z} has tiles 0..${2 ** tile.z - 1} in x and y`,
      });
    }

    // Act on anything the write path marked dirty before serving, so an edit is never served
    // stale: detailed tiles are evicted (rebuilt lazily), prepared zoomed-out tiles are rebuilt in
    // the background while the old copy is still served (performance spec L).
    const t0 = performance.now();
    await drainDirty(projectId, project);
    const t1 = performance.now();

    const key = keyOf(project, projectId, tile, layerIds);
    const before = cache.stats.hotHits + cache.stats.coldHits;
    const stored = await cache.get(key);
    const wasHit = cache.stats.hotHits + cache.stats.coldHits > before;
    const t2 = performance.now();
    // Stored compressed (spec X); unpacked only for a client that does not accept gzip. Entries
    // cached before compression are sent as they are.
    const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
    const gz = isGzip(stored);
    const body = gz && !acceptsGzip ? new Uint8Array(await gunzip(stored)) : stored;
    const encoded = gz && acceptsGzip;
    const elapsed = performance.now() - started;

    // Private: a tile is only for users with access to the project. Never cache in shared proxies.
    // With a version (`?v=` = the project's edit counter when it was opened, performance spec M)
    // the address changes whenever the project does, so the browser may keep the tile forever and
    // reopening an unchanged project costs no tile requests. Without one: revalidate every time
    // (ETag, 304), so a reload never shows an edited or deleted object's old shape.
    // Never "forever" while this tile waits for a background rebuild: the bytes are the old ones,
    // and a browser would keep them under the new address for good.
    // Nor when the client claims a version this process has not seen committed.
    const versioned = hasVersion && BigInt(v) <= BigInt(project.info.editSeq) && !backgroundQueue.has(key);
    const etag = `"${createHash('sha1').update(stored).digest('base64url')}${encoded ? '-gz' : ''}"`;
    // Server-Timing (spec Q): checking edits, cache lookup or build (database), the rest.
    const cacheHeaders = {
      'cache-control': versioned ? 'private, max-age=31536000, immutable' : 'private, no-cache',
      etag,
      vary: 'origin, accept-encoding',
      'server-timing':
        `dirty;dur=${(t1 - t0).toFixed(1)}, cache;desc=${wasHit ? 'hit' : 'miss'};dur=${(t2 - t1).toFixed(1)}, ` +
        `total;dur=${elapsed.toFixed(1)}`,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, cacheHeaders);
      return res.end();
    }
    res.writeHead(200, {
      'content-type': 'application/vnd.mapbox-vector-tile',
      'content-length': String(body.length),
      ...(encoded ? { 'content-encoding': 'gzip' } : {}),
      ...cacheHeaders,
      // Read by the benchmark harness so cache behaviour is measurable from outside.
      'x-tile-ms': elapsed.toFixed(2),
      'x-tile-cache': wasHit ? 'hit' : 'miss',
      'x-tile-bytes': String(body.length),
    });
    res.end(Buffer.from(body));
    });
  } catch (err) {
    if (err instanceof TileAccessError) return json(res, err.status, { error: err.message });
    console.error('[tiles] request failed', err);
    json(res, 500, { error: 'Tile generation failed', detail: (err as Error).message });
  }
});

const dirtyDrainedAt = new Map<string, number>();

/** Throttled: draining on every tile request would hammer the write table during a pan. */
async function drainDirty(projectId: string, project: Project): Promise<void> {
  const { scheme } = project;
  const last = dirtyDrainedAt.get(projectId) ?? 0;
  if (Date.now() - last < 250) return;
  dirtyDrainedAt.set(projectId, Date.now());

  const store = new PostgresStore(db(), scheme, project.info.srid);
  const tiles = await store.takeDirtyTiles(projectId, 2000);
  if (tiles.length === 0) return;
  const levels = preparedLevels(scheme, project.info.extent);
  const prepared = tiles.filter((t) => isPrepared(levels, t));
  const detailed = tiles.filter((t) => !isPrepared(levels, t));
  await cache.invalidateMany(detailed.map((t) => keyOf(project, projectId, t)));
  refreshInBackground(prepared.map((t) => keyOf(project, projectId, t)));
}

export function parseKey(
  key: string,
): { projectId: string; tile: { z: number; x: number; y: number }; layerIds?: string[] } | null {
  const [path, query] = stripGridTag(key).split('?');
  const parts = path!.split('/');
  if (parts.length !== 4) return null;
  const layers = query?.startsWith('l=') ? query.slice(2).split(',') : undefined;
  return {
    projectId: parts[0]!,
    tile: { z: Number(parts[1]), x: Number(parts[2]), y: Number(parts[3]) },
    ...(layers ? { layerIds: layers } : {}),
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
  });
  res.end(text);
}

server.listen(PORT, () => {
  console.log(`[tiles] listening on :${PORT} (cache ${TILE_CACHE_PATH})`);
});
