-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Tile cache epoch per project (fix of 2026-11-26: objects removed by an import undo stayed visible
-- in the tiles).
--
-- After a bulk change (an import, its undo or cancel) evicting the affected tiles one by one does
-- not scale: a whole-project change touches millions of detailed tiles, and eviction stopped at a
-- cap, leaving stale tiles behind. Instead every bulk change starts a new epoch; the tile service
-- puts the epoch into its cache keys, so every tile cached before the change is simply never
-- looked up again (old entries age out of the hot tier and are removed by `flush-tiles`).

ALTER TABLE projects ADD COLUMN IF NOT EXISTS tile_epoch bigint NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION wcad_log_bulk_change(p_project bigint) RETURNS bigint
LANGUAGE sql AS $$
  WITH s AS (
    UPDATE projects SET edit_seq = edit_seq + 1, tile_epoch = tile_epoch + 1
     WHERE id = p_project
    RETURNING edit_seq
  )
  INSERT INTO element_changes (project_id, seq, element_id, op, bbox)
  SELECT p_project, edit_seq, NULL, 9, NULL FROM s
  RETURNING seq
$$;
REVOKE ALL ON FUNCTION wcad_log_bulk_change(bigint) FROM PUBLIC;
