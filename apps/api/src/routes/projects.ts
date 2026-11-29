// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import { transactionPool, withUser } from '@wcad/access';
import { HttpError, idParam, obj, ok, str } from '../http.ts';
import { removeProjectUploads } from './imports.ts';
import type { RouteContext } from './context.ts';

/** Projects: list, create, open, rename, delete (access-control spec). */
export function addProjectRoutes(ctx: RouteContext): void {
  const { router, authed, inProject, registry, forgetRights, deps } = ctx;
  const { pool } = deps;

  router.add('GET', '/projects', authed(async (_req, auth) => {
    const rows = await withUser(pool, auth.ctx, async (c) =>
      (
        await c.query(
          `SELECT p.id::text AS id, p.name, p.crs_code AS crs, p.created_at, app_permissions(p.id) AS permissions
             FROM projects p ORDER BY lower(p.name), p.id`,
        )
      ).rows,
    );
    return ok({ projects: rows });
  }));

  router.add('POST', '/projects', authed(async (req, auth) => {
    const b = obj(req.body);
    const name = str(b['name'], 'Name', { max: 120 });
    const crs = str(b['crs'], 'CRS', { max: 40 });
    if (!/^EPSG:\d{4,6}$/.test(crs)) throw new HttpError(400, 'bad_request', 'CRS must be an EPSG code such as EPSG:7801.');
    const id = await withUser(pool, auth.ctx, async (c) =>
      String((await c.query('SELECT app_create_project($1, $2) AS id', [name, crs])).rows[0].id),
    );
    return ok({ id, name, crs }, 201);
  }));

  router.add('GET', '/projects/:id', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    return ok(
      await inProject(auth, id, 'view', async (c) => {
        const row = (
          await c.query(
            `SELECT p.id::text AS id, p.name, p.crs_code AS crs, p.created_at, p.edit_seq::text AS "editSeq", p.tile_epoch::text AS "tileEpoch",
                    app_permissions(p.id) AS permissions,
                    CASE WHEN p.data_extent IS NULL THEN NULL
                         ELSE ARRAY[ST_XMin(p.data_extent::box3d), ST_YMin(p.data_extent::box3d),
                                    ST_XMax(p.data_extent::box3d), ST_YMax(p.data_extent::box3d)] END AS "dataExtent"
               FROM projects p WHERE p.id = $1`,
            [id],
          )
        ).rows[0];
        // Zoom to data (selection spec §4.3): all objects; null for an empty project.
        if (!(row.permissions as string[]).includes('view_geometry')) row.dataExtent = null;
        // Tile grid parameters, so the client builds the same grid as the tile service.
        let tiling: { srid: number; extent: BBox } | null = null;
        if ((row.permissions as string[]).includes('view_geometry')) {
          registry.invalidate(id);
          const p = await registry.get(id, transactionPool(c));
          if (p) tiling = { srid: p.info.srid, extent: p.info.extent };
        }
        return { ...row, tiling };
      }),
    );
  }));

  router.add('PATCH', '/projects/:id', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const name = str(obj(req.body)['name'], 'Name', { max: 120 });
    await inProject(auth, id, 'manage', async (c) => {
      await c.query('UPDATE projects SET name = $2 WHERE id = $1', [id, name]);
      await c.query("SELECT app_audit($1, 'project.renamed', NULL, $2)", [id, { name }]);
    });
    return ok({ id, name });
  }));

  router.add('DELETE', '/projects/:id', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    await inProject(auth, id, 'delete', async (c) => {
      await c.query("SELECT app_audit($1, 'project.deleted', NULL, NULL)", [id]);
      const r = await c.query('DELETE FROM projects WHERE id = $1', [id]);
      if (r.rowCount !== 1) throw new HttpError(403, 'forbidden', 'You do not have permission to do that.');
    });
    registry.invalidate(id);
    forgetRights(id);
    // Uploaded import files hold the customer's data too (import spec §2.7).
    if (deps.imports) await removeProjectUploads(deps.imports.objectStore, id);
    return ok({ status: 'deleted' });
  }));
}
