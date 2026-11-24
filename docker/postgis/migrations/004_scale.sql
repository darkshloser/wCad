-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Performance at scale (knowledge/performance-and-sync-spec.md, items K, L, M, O).

-- ============================================================================ O + M: change log

-- Per-project edit counter. Tile addresses carry it (M); clients ask for changes after it (O).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS edit_seq bigint NOT NULL DEFAULT 0;
-- Changes at or below this number were compacted away; a client behind it must reload.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS changes_floor bigint NOT NULL DEFAULT 0;

-- One row per saved change. element_id NULL = bulk change (an import): clients reload.
-- op: 1 create, 2 update, 3 delete, 9 bulk. Partitioned by month so compaction is DROP TABLE.
CREATE TABLE IF NOT EXISTS element_changes (
  project_id bigint      NOT NULL,
  seq        bigint      NOT NULL,
  element_id bigint,
  op         smallint    NOT NULL,
  bbox       box2d,
  at         timestamptz NOT NULL DEFAULT now()
) PARTITION BY RANGE (at);

-- Safety net only: maintenance keeps monthly partitions a year ahead, so rows never land here.
CREATE TABLE IF NOT EXISTS element_changes_default PARTITION OF element_changes DEFAULT;
CREATE INDEX IF NOT EXISTS element_changes_project_seq ON element_changes (project_id, seq);

-- Creates monthly partitions from last month to `months_ahead` ahead and drops months entirely
-- older than `retention_days`, raising each affected project's changes_floor first.
-- SECURITY DEFINER with a fixed body: the API (wcad_app) runs it daily but cannot do DDL itself.
CREATE OR REPLACE FUNCTION app_maintain_changes(retention_days integer DEFAULT 30, months_ahead integer DEFAULT 12)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m date;
  part text;
  dropped integer := 0;
  cutoff date := date_trunc('month', now() - make_interval(days => retention_days))::date;
  r record;
BEGIN
  FOR i IN -1..months_ahead LOOP
    m := (date_trunc('month', now()) + make_interval(months => i))::date;
    part := format('element_changes_%s', to_char(m, 'YYYYMM'));
    IF to_regclass(part) IS NULL
       AND NOT EXISTS (SELECT 1 FROM element_changes_default WHERE at >= m AND at < m + interval '1 month') THEN
      EXECUTE format('CREATE TABLE %I PARTITION OF element_changes FOR VALUES FROM (%L) TO (%L)',
                     part, m, (m + interval '1 month')::date);
    END IF;
  END LOOP;

  FOR r IN
    SELECT c.relname
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'element_changes'::regclass
       AND c.relname ~ '^element_changes_[0-9]{6}$'
       AND to_date(right(c.relname, 6), 'YYYYMM') + interval '1 month' <= cutoff
  LOOP
    EXECUTE format(
      'UPDATE projects p SET changes_floor = greatest(p.changes_floor, s.m)
         FROM (SELECT project_id, max(seq) AS m FROM %I GROUP BY project_id) s
        WHERE p.id = s.project_id', r.relname);
    EXECUTE format('DROP TABLE %I', r.relname);
    dropped := dropped + 1;
  END LOOP;
  RETURN dropped;
END
$$;
REVOKE ALL ON FUNCTION app_maintain_changes(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_maintain_changes(integer, integer) TO wcad_app;
SELECT app_maintain_changes();

-- Records one saved batch: bumps the project's counter once per change and logs each one.
-- `boxes` is flat: xmin, ymin, xmax, ymax per change (NaN = unknown). Returns the new counter.
-- Definer, because editors may not UPDATE projects; it checks "edit" itself. Trusted owner
-- connections (workers, tests) have no user id and are allowed.
CREATE OR REPLACE FUNCTION app_log_changes(p_project bigint, p_ids bigint[], p_ops smallint[], p_boxes float8[])
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  n integer := coalesce(array_length(p_ids, 1), 0);
  last_seq bigint;
BEGIN
  IF app_user_id() IS NOT NULL AND NOT app_has(p_project, 'edit') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  UPDATE projects SET edit_seq = edit_seq + greatest(n, 1) WHERE id = p_project RETURNING edit_seq INTO last_seq;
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
REVOKE ALL ON FUNCTION app_log_changes(bigint, bigint[], smallint[], float8[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_log_changes(bigint, bigint[], smallint[], float8[]) TO wcad_app;

-- A bulk change (import): one entry that tells every client to reload. Owner only (workers).
CREATE OR REPLACE FUNCTION wcad_log_bulk_change(p_project bigint) RETURNS bigint
LANGUAGE sql AS $$
  WITH s AS (UPDATE projects SET edit_seq = edit_seq + 1 WHERE id = p_project RETURNING edit_seq)
  INSERT INTO element_changes (project_id, seq, element_id, op, bbox)
  SELECT p_project, edit_seq, NULL, 9, NULL FROM s
  RETURNING seq
$$;
REVOKE ALL ON FUNCTION wcad_log_bulk_change(bigint) FROM PUBLIC;

GRANT SELECT ON element_changes TO wcad_app;
GRANT SELECT (edit_seq, changes_floor) ON projects TO wcad_app;
ALTER TABLE element_changes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS app_select ON element_changes;
CREATE POLICY app_select ON element_changes FOR SELECT TO wcad_app
  USING (project_id = ANY ((SELECT app_projects('view_geometry'))::bigint[]));

-- ============================================================================ K: map order

-- Morton (Z-order) code of a bounding box's centre at 1 cm cells (±10,700 km around the origin):
-- objects close on the map get close keys, so ordering rows by it keeps neighbours on the same
-- disk pages. Pure bit arithmetic, IMMUTABLE, so it can drive a generated column.
-- Spreads the low 31 bits of v to the even bit positions (classic magic-number interleave;
-- masks 0x0000FFFF0000FFFF, 0x00FF00FF00FF00FF, 0x0F0F…, 0x3333…, 0x5555…).
CREATE OR REPLACE FUNCTION wcad_spread_bits(v bigint) RETURNS bigint
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT s5
    FROM (SELECT v & 2147483647 AS s0) a,
         LATERAL (SELECT (s0 | (s0 << 16)) & 281470681808895     AS s1) b,
         LATERAL (SELECT (s1 | (s1 << 8))  & 71777214294589695   AS s2) c,
         LATERAL (SELECT (s2 | (s2 << 4))  & 1085102592571150095 AS s3) d,
         LATERAL (SELECT (s3 | (s3 << 2))  & 3689348814741910323 AS s4) e,
         LATERAL (SELECT (s4 | (s4 << 1))  & 6148914691236517205 AS s5) f
$$;

CREATE OR REPLACE FUNCTION wcad_morton(x bigint, y bigint) RETURNS bigint
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT wcad_spread_bits(x) | (wcad_spread_bits(y) << 1)
$$;

CREATE OR REPLACE FUNCTION wcad_space_key(b box2d) RETURNS bigint
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT wcad_morton(
    least(greatest(floor((ST_XMin(b::box3d) + ST_XMax(b::box3d)) / 2 / 0.01) + 1073741824, 0), 2147483647)::bigint,
    least(greatest(floor((ST_YMin(b::box3d) + ST_YMax(b::box3d)) / 2 / 0.01) + 1073741824, 0), 2147483647)::bigint)
$$;

ALTER TABLE elements ADD COLUMN IF NOT EXISTS space_key bigint GENERATED ALWAYS AS (wcad_space_key(bbox)) STORED;
CREATE INDEX IF NOT EXISTS elements_space_key ON elements (space_key);
GRANT SELECT (space_key) ON elements TO wcad_app;

-- Rewrites one project's rows in map order and refreshes planner statistics. Locks that
-- project's objects while it runs: called after an import (the project is not in use yet) or
-- deliberately with `wcad.ps1 optimize`. Owner only.
CREATE OR REPLACE FUNCTION wcad_optimize_project(p_project bigint) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  part regclass := to_regclass(format('elements_p%s', p_project));
  idx text;
BEGIN
  IF part IS NULL THEN
    RAISE EXCEPTION 'project % has no partition', p_project;
  END IF;
  SELECT ic.relname INTO idx
    FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
   WHERE i.indrelid = part AND pg_get_indexdef(i.indexrelid) LIKE '%(space_key)%'
   LIMIT 1;
  IF idx IS NULL THEN
    RAISE EXCEPTION 'partition % has no space_key index', part;
  END IF;
  EXECUTE format('CLUSTER %s USING %I', part, idx);
  EXECUTE format('ANALYZE %s', part);
END
$$;
REVOKE ALL ON FUNCTION wcad_optimize_project(bigint) FROM PUBLIC;

-- ============================================================================ L: tile preparation

-- The tile service prepares zoomed-out tiles for every project under a service identity
-- (app.service = 'tile-prep'), which may read GEOMETRY of every project. Attributes stay
-- unreadable to wcad_app regardless (column privileges, spec §4). Like app.user_id, the setting
-- is trusted because only wCAD's own services connect as wcad_app.
CREATE OR REPLACE FUNCTION app_projects(p_perm text) RETURNS bigint[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  uid bigint := app_user_id();
BEGIN
  IF current_setting('app.service', true) = 'tile-prep' AND p_perm = 'view_geometry' THEN
    RETURN COALESCE((SELECT array_agg(id) FROM projects), '{}'::bigint[]);
  END IF;
  IF uid IS NULL THEN
    RETURN '{}'::bigint[];
  END IF;
  IF app_is_admin() AND p_perm IN ('view', 'manage') THEN
    RETURN COALESCE((SELECT array_agg(id) FROM projects), '{}'::bigint[]);
  END IF;
  RETURN COALESCE((
    SELECT array_agg(DISTINCT m.project_id)
      FROM project_members m
     WHERE ((m.principal_type = 'user' AND m.principal = uid::text)
         OR (m.principal_type = 'group' AND m.principal = ANY (app_user_groups())))
       AND role_allows(m.role, p_perm)
  ), '{}'::bigint[]);
END
$$;
