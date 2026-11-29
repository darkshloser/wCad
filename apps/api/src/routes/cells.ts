// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { ELEMENTS_MEDIA_TYPE, WORKING_SET_LIMIT, compactCurve, encodeElements } from '@wcad/store-contract';
import { PostgresStore } from '@wcad/store-postgis';
import { cellLod, isInPyramid, tileBBox } from '@wcad/tiling';
import { gzip } from '@wcad/tiling/compress';
import { transactionPool } from '@wcad/access';
import { HttpError, idParam } from '../http.ts';
import { ReplicaBehind, cellKey } from '../cells.ts';
import { READ, type RouteContext } from './context.ts';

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
          const key = cellKey(id, e, tile.z, tile.x, tile.y, lod, v);
          const cached = await cellCache.get(key);
          if (cached) return { bytes: cached, hit: true };
          // The answer must be at least as new as `v`: a read copy that is behind cannot build it.
          const seq = (await c.query('SELECT edit_seq::text AS s FROM projects WHERE id = $1', [id])).rows[0]?.s as string | undefined;
          if (seq !== undefined && BigInt(seq) < BigInt(v)) {
            if (readOnly) throw new ReplicaBehind();
            throw new HttpError(409, 'stale_version', 'That version of the project does not exist yet.');
          }
          const store = new PostgresStore(db, project.scheme, project.info.srid, { attributesViaFunction: true });
          const r = await store.cell(id, tileBBox(project.scheme, tile), { limit: WORKING_SET_LIMIT, lod });
          const bytes = new Uint8Array(await gzip(encodeElements({ truncated: r.truncated, elements: r.elements.map(compactCurve) }), { level: 6 }));
          await cellCache.set(key, bytes);
          return { bytes, hit: false };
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
