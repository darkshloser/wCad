// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { HttpError, idParam, obj, ok, str } from '../http.ts';
import type { RouteContext } from './context.ts';

/** A project's audit log, and searching and erasing personal data (access-control spec, GDPR). */
export function addGdprRoutes(ctx: RouteContext): void {
  const { router, authed, inProject } = ctx;

  router.add('GET', '/projects/:id/audit', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const limit = Number(req.query.get('limit') ?? 200) || 200;
    const rows = await inProject(auth, id, 'gdpr', async (c) => (await c.query('SELECT * FROM app_audit_entries($1, $2)', [id, limit])).rows);
    return ok({ entries: rows });
  }));

  router.add('POST', '/projects/:id/gdpr/search', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const term = str(obj(req.body)['term'], 'Search term', { min: 3, max: 200 });
    const rows = await inProject(auth, id, 'gdpr', async (c) =>
      (await c.query('SELECT element_id::text, kind, metadata FROM app_gdpr_search($1, $2)', [id, term])).rows,
    );
    return ok({ results: rows });
  }));

  router.add('POST', '/projects/:id/gdpr/erase', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const raw = obj(req.body)['elementIds'];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5_000) throw new HttpError(400, 'bad_request', 'elementIds must be a non-empty array.');
    const ids = raw.map((v) => idParam(String(v), 'element id'));
    const n = await inProject(auth, id, 'gdpr', async (c) =>
      (await c.query('SELECT app_gdpr_erase($1, $2::bigint[]) AS n', [id, ids])).rows[0].n as number,
    );
    return ok({ erased: n });
  }));
}
