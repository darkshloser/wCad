// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { decodeEwkb, fromHex } from '@wcad/store-postgis';
import { HttpError, idParam, obj, ok } from '../http.ts';
import { READ, type RouteContext } from './context.ts';

/** Block definitions and references (knowledge/block-management-spec.md). */
export function addBlockRoutes(ctx: RouteContext): void {
  const { router, authed, inProject } = ctx;

  // The project's block definitions with their reference counts (spec §6): everyone who sees the
  // drawing. Attribute tags only; prompts and defaults are for Owners.
  router.add('GET', '/projects/:id/blocks', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const rows = await inProject(
      auth,
      id,
      'view_geometry',
      async (c) =>
        (
          await c.query(
            // References counted in ONE pass over the project's block references, not one count
            // per definition: with hundreds of definitions the per-row count (and its row-level
            // security check) took longer than the panel may wait.
            `WITH refs AS (
               SELECT e.block_id, count(*)::int AS n
                 FROM elements e
                WHERE e.project_id = $1 AND e.block_id IS NOT NULL AND e.deleted_at IS NULL
                GROUP BY e.block_id
             )
             SELECT b.id::text AS id, b.name, b.entity_count,
                    coalesce((b.definition->>'incomplete')::boolean, true) AS incomplete,
                    coalesce((SELECT array_agg(a->>'tag') FROM jsonb_array_elements(b.definition->'attributeDefinitions') a), '{}') AS tags,
                    coalesce(r.n, 0) AS refs
               FROM block_definitions b
               LEFT JOIN refs r ON r.block_id = b.id
              WHERE b.project_id = $1
              ORDER BY lower(b.name)`,
            [id],
          )
        ).rows,
      READ,
    );
    return ok({
      blocks: rows.map((r) => ({
        id: r.id,
        name: r.name,
        references: Number(r.refs),
        entityCount: Number(r.entity_count),
        incomplete: r.incomplete === true,
        attributeTags: r.tags ?? [],
      })),
    });
  }));

  // Exact definitions for drawing references (spec §2.1, §4). Definitions from before this change
  // are "incomplete": their stored outline is sent as plain lines and points instead.
  router.add('POST', '/projects/:id/block-definitions', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const raw = obj(req.body)['ids'];
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) throw new HttpError(400, 'bad_request', 'ids must list 1–500 block ids.');
    const ids = raw.map((v) => idParam(String(v), 'block id'));
    const rows = await inProject(
      auth,
      id,
      'view_geometry',
      async (c) =>
        (
          await c.query(
            `SELECT b.id::text AS id, b.name, b.definition,
                    CASE WHEN coalesce((b.definition->>'incomplete')::boolean, true) AND b.geometry IS NOT NULL
                         THEN (SELECT array_agg(encode(ST_AsEWKB(d.geom), 'hex')) FROM ST_Dump(b.geometry) d) END AS outline
               FROM block_definitions b
              WHERE b.project_id = $1 AND b.id = ANY($2::bigint[])`,
            [id, ids],
          )
        ).rows,
      READ,
    );
    return ok({
      definitions: rows.map((r) => {
        const def = (r.definition ?? {}) as Record<string, unknown>;
        const outline = ((r.outline as string[] | null) ?? []).map((hex) => {
          const g = decodeEwkb(fromHex(hex));
          const kind = g.type === 'Point' ? 'point' : g.type === 'Polygon' ? 'polygon' : 'polyline';
          return { kind, coords: g.coordinates.map((c) => [c[0], c[1], 0]) };
        });
        return {
          id: r.id,
          name: r.name,
          incomplete: def['incomplete'] !== false,
          basePoint: def['basePoint'] ?? [0, 0, 0],
          entities: def['incomplete'] === false ? (def['entities'] ?? []) : outline,
          attributeDefinitions: def['attributeDefinitions'] ?? [],
        };
      }),
    });
  }));

  // A block reference's ATTRIB values (spec §5): Owners only; the database checks and audits.
  router.add('GET', '/projects/:id/elements/:eid/block-attributes', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const eid = idParam(req.params['eid'], 'element id');
    const value = await inProject(auth, id, 'delete', async (c) =>
      (await c.query('SELECT app_block_attributes($1, $2) AS a', [id, eid])).rows[0]?.a ?? null,
    );
    return ok({ attributes: value ?? [] });
  }));
}
