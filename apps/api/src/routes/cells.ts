// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { ELEMENTS_MEDIA_TYPE, ElementEncoder, WORKING_SET_LIMIT, compactCurve } from '@wcad/store-contract';
import { PostgresStore } from '@wcad/store-postgis';
import { cellLod, isInPyramid, tileBBox } from '@wcad/tiling';
import { gzipChunks } from '@wcad/tiling/compress';
import { transactionPool } from '@wcad/access';
import { HttpError, idParam } from '../http.ts';
import { ReplicaBehind, cellKey } from '../cells.ts';
import { READ, type RouteContext } from './context.ts';

/**
 * EXPERIMENT (2026-11-29, to be reverted): cells carry every object, with no 20,000 limit, so the
 * browser can draw the whole project without tiles. Matches apps/web/src/experiment.ts.
 */
const EXPERIMENT_NO_LIMIT = true;
const CELL_LIMIT = EXPERIMENT_NO_LIMIT ? 50_000_000 : WORKING_SET_LIMIT;

/**
 * Cells being built, by cache key: a second request for the same cell (a retry, another user)
 * waits for that build instead of starting its own. Only reached after the request's own rights
 * check, inside its transaction.
 */
const building = new Map<string, Promise<Uint8Array>>();
/** At most this many cells are built at once; more wait their turn (each holds its cell in memory). */
const MAX_BUILDS = 2;
let builds = 0;
const buildQueue: Array<() => void> = [];

async function oneBuildAtATime<T>(fn: () => Promise<T>): Promise<T> {
  if (builds >= MAX_BUILDS) await new Promise<void>((resolve) => buildQueue.push(resolve));
  builds++;
  try {
    return await fn();
  } finally {
    builds--;
    buildQueue.shift()?.();
  }
}

export function addCellRoutes(ctx: RouteContext): void {
  const { router, authed, inProject, registry, cellCache } = ctx;

  // One cell of the editable copy (performance spec S, U, X): a tile of the project's pyramid,
  // built once per project version, kept compressed in the shared cache and in the browser.
  router.add('GET', '/projects/:id/cells/:z/:x/:y', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const [z, x, y] = (['z', 'x', 'y'] as const).map((k) => Number(req.params[k]));
    const v = req.query.get('v') ?? '';
    const e = req.query.get('e') ?? '';
    if (![z, x, y].every((n) => Number.isSafeInteger(n) && n! >= 0) || !/^\d{1,18}$/.test(v) || !/^\d{1,18}$/.test(e)) {
      throw new HttpError(400, 'bad_request', 'A cell is /cells/z/x/y?v=<edit counter>&e=<tile epoch>.');
    }
    const tile = { z: z!, x: x!, y: y! };
    const build = (readOnly: boolean) =>
      inProject(
        auth,
        id,
        'view_geometry',
        async (c) => {
          const db = transactionPool(c);
          let project = await registry.get(id, db);
          // The registry keeps projects a minute; a client that saw a newer import re-reads it.
          if (project && BigInt(e) > BigInt(project.info.tileEpoch)) {
            registry.invalidate(id);
            project = await registry.get(id, db);
          }
          if (!project) throw new HttpError(404, 'not_found', 'Project not found.');
          if (e !== project.info.tileEpoch) {
            throw new HttpError(409, 'stale_epoch', 'The project changed (an import or undo); reload it.');
          }
          if (!isInPyramid(project.scheme, tile)) throw new HttpError(404, 'not_found', 'Cell outside the project.');
          const lod = cellLod(project.scheme, tile.z);
          const key = cellKey(id, e, tile.z, tile.x, tile.y, lod, v) + (EXPERIMENT_NO_LIMIT ? ':all' : '');
          const cached = await cellCache.get(key);
          if (cached) return { bytes: cached, hit: true };
          // The answer must be at least as new as `v`: a read copy that is behind cannot build it.
          const seq = (await c.query('SELECT edit_seq::text AS s FROM projects WHERE id = $1', [id])).rows[0]?.s as string | undefined;
          if (seq !== undefined && BigInt(seq) < BigInt(v)) {
            if (readOnly) throw new ReplicaBehind();
            throw new HttpError(409, 'stale_version', 'That version of the project does not exist yet.');
          }
          const pending = building.get(key);
          if (pending) return { bytes: await pending, hit: true };
          const store = new PostgresStore(db, project.scheme, project.info.srid, { attributesViaFunction: true });
          // Streamed (performance spec S): rows in batches into the encoder, never all as records.
          const make = oneBuildAtATime(async () => {
            const t0 = Date.now();
            const enc = new ElementEncoder();
            const r = await store.cellStream(id, tileBBox(project.scheme, tile), { limit: CELL_LIMIT, lod }, (batch) => {
              for (const rec of batch) enc.add(compactCurve(rec));
            });
            const bytes = new Uint8Array(await gzipChunks(enc.finish(r.truncated), { level: 6 }));
            if (r.count > 50_000) console.log(`[api] cell ${id} ${tile.z}/${tile.x}/${tile.y}: ${r.count} objects, ${(bytes.length / 1048576).toFixed(1)} MB in ${Date.now() - t0} ms`);
            await cellCache.set(key, bytes);
            return bytes;
          });
          building.set(key, make);
          try {
            return { bytes: await make, hit: false };
          } finally {
            building.delete(key);
          }
        },
        readOnly ? READ : {},
      );
    let result: { bytes: Uint8Array; hit: boolean };
    try {
      result = await build(true);
    } catch (err) {
      if (!(err instanceof ReplicaBehind)) throw err;
      result = await build(false);
    }
    return {
      status: 200,
      body: result.bytes,
      contentType: ELEMENTS_MEDIA_TYPE,
      gzipped: true,
      // The address carries the version: the browser may keep it (performance spec S).
      headers: { 'cache-control': 'private, max-age=31536000, immutable', 'x-wcad-cache': result.hit ? 'hit' : 'miss' },
    };
  }));
}
