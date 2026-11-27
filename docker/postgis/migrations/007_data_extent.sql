-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Zoom to data (knowledge/selection-spec.md §4.3): the bounding box of all of a project's objects.
--
-- Separate from projects.extent ON PURPOSE: projects.extent anchors the tile grid, and moving it
-- re-cuts every tile of the project. data_extent may grow with every saved object without
-- touching the grid. It grows with saves (app_log_changes) and imports, and is recomputed exactly
-- after an import and after an undo; plain deletes do not shrink it.

ALTER TABLE projects ADD COLUMN IF NOT EXISTS data_extent box2d;

-- Backfill: the import extent where there is one; otherwise (drawn projects) from the objects.
UPDATE projects SET data_extent = extent WHERE data_extent IS NULL AND extent IS NOT NULL;
UPDATE projects p
   SET data_extent = (SELECT ST_Extent(e.geom) FROM elements e WHERE e.project_id = p.id AND e.deleted_at IS NULL)
 WHERE p.data_extent IS NULL;

-- app_log_changes (migration 004) now also grows data_extent by every created or updated object.
CREATE OR REPLACE FUNCTION app_log_changes(p_project bigint, p_ids bigint[], p_ops smallint[], p_boxes float8[])
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  n integer := coalesce(array_length(p_ids, 1), 0);
  last_seq bigint;
  grown box2d;
BEGIN
  IF app_user_id() IS NOT NULL AND NOT app_has(p_project, 'edit') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;

  SELECT ST_Extent(ST_MakeEnvelope(p_boxes[4*i-3], p_boxes[4*i-2], p_boxes[4*i-1], p_boxes[4*i]))
    INTO grown
    FROM generate_series(1, n) AS i
   WHERE p_ops[i] <> 3 AND p_boxes[4*i-3] <> 'NaN'::float8 AND p_boxes[4*i-3] IS NOT NULL;

  UPDATE projects
     SET edit_seq = edit_seq + greatest(n, 1),
         data_extent = CASE
           WHEN grown IS NULL THEN data_extent
           WHEN data_extent IS NULL THEN grown
           ELSE Box2D(ST_Collect(data_extent::geometry, grown::geometry)) END
   WHERE id = p_project
   RETURNING edit_seq INTO last_seq;
  IF last_seq IS NULL THEN
    RAISE EXCEPTION 'project % not found', p_project USING ERRCODE = '22023';
  END IF;
  INSERT INTO element_changes (project_id, seq, element_id, op, bbox)
  SELECT p_project, last_seq - n + i, p_ids[i], p_ops[i],
         CASE WHEN p_boxes[4*i-3] = 'NaN'::float8 OR p_boxes[4*i-3] IS NULL THEN NULL
              ELSE ST_MakeBox2D(ST_Point(p_boxes[4*i-3], p_boxes[4*i-2]), ST_Point(p_boxes[4*i-1], p_boxes[4*i])) END
    FROM generate_series(1, n) AS i;
  RETURN last_seq;
END
$$;

-- Exact recomputation, for the workers after an import or an undo (owner only).
CREATE OR REPLACE FUNCTION wcad_refresh_data_extent(p_project bigint) RETURNS box2d
LANGUAGE sql AS $$
  UPDATE projects p
     SET data_extent = (SELECT ST_Extent(e.geom) FROM elements e WHERE e.project_id = p_project AND e.deleted_at IS NULL)
   WHERE p.id = p_project
  RETURNING data_extent
$$;
REVOKE ALL ON FUNCTION wcad_refresh_data_extent(bigint) FROM PUBLIC;
