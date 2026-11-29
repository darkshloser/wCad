// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import {
  type Change,
  type NewElement,
  ELEMENTS_MEDIA_TYPE,
  WORKING_SET_LIMIT,
  compactCurve,
  encodeElements,
  textProblem,
} from '@wcad/store-contract';
import { HttpError, bbox, idParam, obj, ok } from '../http.ts';
import { READ, type RouteContext } from './context.ts';

/**
 * CAD objects (performance-and-sync spec): queries, the working copy, exact geometry, snapping,
 * colleagues' changes, attributes and commits. Cells have their own module (cells.ts).
 */

const MAX_QUERY_LIMIT = 20_000;
const MAX_EXACT_IDS = 2_000;
const MAX_CHANGES = 5_000;

export function addObjectRoutes(ctx: RouteContext): void {
  const { router, authed, withStore } = ctx;

  router.add('POST', '/projects/:id/query', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const b = obj(req.body);
    const box = bbox(b['bbox']);
    const limit = Math.min(Number(b['limit'] ?? 5_000) || 5_000, MAX_QUERY_LIMIT);
    const elements = await withStore(auth, id, 'view_geometry', (store) => store.queryBBox(id, box, { limit }), READ);
    return ok({ elements });
  }));

  // The working copy (performance spec H, P, I, G): bounded, optionally excluding an area the
  // client already holds, and in the binary wire format when the client asks for it.
  router.add('POST', '/projects/:id/working-set', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const b = obj(req.body);
    const box = bbox(b['bbox']);
    const exclude = b['exclude'] === undefined || b['exclude'] === null ? undefined : bbox(b['exclude']);
    const limit = Math.min(Math.max(1, Number(b['limit'] ?? WORKING_SET_LIMIT) || WORKING_SET_LIMIT), WORKING_SET_LIMIT);
    const result = await withStore(
      auth,
      id,
      'view_geometry',
      (store) => store.workingSet(id, box, { limit, ...(exclude ? { exclude } : {}) }),
      READ,
    );
    const elements = result.elements.map(compactCurve);
    if ((req.headers['accept'] ?? '').includes(ELEMENTS_MEDIA_TYPE)) {
      return { status: 200, body: encodeElements({ truncated: result.truncated, elements }), contentType: ELEMENTS_MEDIA_TYPE };
    }
    return ok({ truncated: result.truncated, elements });
  }));

  router.add('POST', '/projects/:id/exact', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const raw = obj(req.body)['ids'];
    if (!Array.isArray(raw) || raw.length > MAX_EXACT_IDS) throw new HttpError(400, 'bad_request', `ids must be an array of at most ${MAX_EXACT_IDS}.`);
    const ids = raw.map((v) => idParam(String(v), 'element id'));
    const elements = await withStore(auth, id, 'view_geometry', async (store) => (await store.getExact(ids)).filter((e) => e.projectId === id), READ);
    return ok({ elements });
  }));

  router.add('POST', '/projects/:id/snap', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const b = obj(req.body);
    const box = bbox(b['bbox']);
    const limit = Math.min(Number(b['limit'] ?? 500) || 500, 2_000);
    return ok({ candidates: await withStore(auth, id, 'view_geometry', (store) => store.snapCandidates(id, box, limit), READ) });
  }));

  router.add('GET', '/projects/:id/count', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    return ok({ count: await withStore(auth, id, 'view_geometry', (store) => store.count(id), READ) });
  }));

  // Colleagues' edits since the client's last look (performance spec O).
  router.add('GET', '/projects/:id/changes', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const since = req.query.get('since') ?? '0';
    if (!/^\d{1,18}$/.test(since)) throw new HttpError(400, 'bad_request', 'since must be a change number.');
    const area = req.query.get('bbox');
    const box = area ? bbox(area.split(',').map(Number)) : undefined;
    const result = await withStore(auth, id, 'view_geometry', (store) => store.changesSince(id, since, box ? { bbox: box } : {}), READ);
    return ok(result);
  }));

  router.add('GET', '/projects/:id/elements/:eid/metadata', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const eid = idParam(req.params['eid'], 'element id');
    // Not read-only: element_metadata() writes the audit entry for the read.
    return ok({ metadata: (await withStore(auth, id, 'view_attributes', (store) => store.getMetadata(eid))) ?? null });
  }));

  router.add('POST', '/projects/:id/commit', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const raw = obj(req.body)['changes'];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CHANGES) {
      throw new HttpError(400, 'bad_request', `changes must be a non-empty array of at most ${MAX_CHANGES}.`);
    }
    // One transaction for the check, the write, the change log and the audit entry (spec B).
    const result = await withStore(auth, id, 'edit', async (store, c) => {
      const defaultLayer = String(
        (await c.query("SELECT id FROM layers WHERE project_id = $1 ORDER BY (name = 'default') DESC, id LIMIT 1", [id])).rows[0]?.id ?? '',
      );
      const changes = raw.map((ch) => normalizeChange(ch, id, defaultLayer));
      // Updates and deletes may only touch this project's objects.
      const touched = changes.filter((ch) => ch.op !== 'create').map((ch) => (ch as { id: string }).id);
      if (touched.length > 0) {
        const found = (await c.query('SELECT id::text FROM elements WHERE project_id = $1 AND id = ANY ($2::bigint[])', [id, touched])).rows;
        if (found.length !== new Set(touched).size) throw new HttpError(404, 'not_found', 'Some objects are not in this project.');
      }
      const r = await store.commit(id, changes);
      const attributeChanges = changes.filter((ch) => ch.op !== 'delete' && ch.element.metadata !== undefined);
      if (r.ok && attributeChanges.length > 0) {
        await c.query("SELECT app_audit($1, 'attributes.changed', NULL, $2)", [id, { count: attributeChanges.length, ids: r.ids }]);
      }
      return r;
    });
    return ok(result);
  }));
}

/** Validates one change from the client and pins it to this project and a real layer id. */
function normalizeChange(raw: unknown, projectId: string, defaultLayer: string): Change {
  const ch = obj(raw);
  const op = ch['op'];
  const version = (v: unknown) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'bad_request', 'baseVersion must be a positive integer.');
    return n;
  };
  if (op === 'delete') {
    return { op: 'delete', id: idParam(String(ch['id']), 'element id'), baseVersion: version(ch['baseVersion']) };
  }
  const el = obj(ch['element']);
  // 'default' (what the client uses before it knows layer ids) means the project's default layer.
  const resolveLayer = (v: unknown) => (v === undefined || v === 'default' ? defaultLayer : idParam(String(v), 'layer id'));
  // Texts (text spec §1, §5): 1–100 characters and valid parameters; other kinds carry no text.
  const checkText = (kind: unknown) => {
    if (kind === 'text' || el['text'] !== undefined) {
      const problem = textProblem(el['text'], el['params'] as Record<string, number> | undefined);
      if (problem) throw new HttpError(400, 'bad_request', problem);
    }
  };
  if (op === 'create') {
    const layerId = resolveLayer(el['layerId']);
    if (!layerId) throw new HttpError(400, 'bad_request', 'The project has no layer.');
    if (el['kind'] !== 'text') delete el['text'];
    checkText(el['kind']);
    return { op: 'create', element: { ...(el as unknown as NewElement), projectId, layerId } };
  }
  if (op === 'update') {
    // A new content comes with the text's parameters, so both are checked together.
    checkText(el['kind']);
    // An update moves an object to another layer only when it says so.
    const element: Partial<NewElement> = { ...(el as Partial<NewElement>), projectId };
    if (el['layerId'] !== undefined) (element as { layerId?: string }).layerId = resolveLayer(el['layerId']);
    return { op: 'update', id: idParam(String(ch['id']), 'element id'), baseVersion: version(ch['baseVersion']), element };
  }
  throw new HttpError(400, 'bad_request', 'op must be create, update or delete.');
}
