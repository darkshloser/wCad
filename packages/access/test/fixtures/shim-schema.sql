-- Test-only stand-in for docker/postgis/init.sql on a PostgreSQL WITHOUT PostGIS.
--
-- Same tables and columns that the access-control migration touches, with plain types in place of
-- geometry. It lets the REAL migration (002_access_control.sql) and its row-level security be
-- tested where PostGIS cannot be installed. The full check against real PostGIS is
-- rls.integration.test.ts with Testcontainers.

CREATE TABLE schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE projects (id bigserial PRIMARY KEY, name text NOT NULL, crs_code text NOT NULL,
  render_origin double precision[2], extent text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE layers (id bigserial PRIMARY KEY, project_id bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL, priority integer NOT NULL DEFAULT 100, visible boolean NOT NULL DEFAULT true,
  style_defaults jsonb, metadata_schema jsonb, UNIQUE (project_id, name));
CREATE TABLE styles (id serial PRIMARY KEY, project_id bigint REFERENCES projects(id) ON DELETE CASCADE, definition jsonb NOT NULL);
CREATE TABLE block_definitions (id bigserial PRIMARY KEY, project_id bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL, geometry bytea, bbox text, entity_count integer NOT NULL DEFAULT 0, UNIQUE (project_id, name));
CREATE TABLE elements (id bigserial, project_id bigint NOT NULL, layer_id bigint NOT NULL, kind smallint NOT NULL,
  srid integer NOT NULL, geom bytea NOT NULL, z_values double precision[], params jsonb, geom_lod1 bytea, geom_lod2 bytea,
  geom_lod3 bytea, bbox text NOT NULL, bbox_diag double precision NOT NULL DEFAULT 0, block_id bigint,
  transform double precision[6], style_id integer, metadata jsonb, version integer NOT NULL DEFAULT 1,
  created_by bigint, created_at timestamptz NOT NULL DEFAULT now(), updated_by bigint,
  updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
  PRIMARY KEY (project_id, id)) PARTITION BY LIST (project_id);
CREATE TABLE element_history (id bigserial NOT NULL, project_id bigint NOT NULL, element_id bigint NOT NULL,
  version integer NOT NULL, op text NOT NULL, payload jsonb, actor bigint, at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, at)) PARTITION BY RANGE (at);
CREATE TABLE element_history_default PARTITION OF element_history DEFAULT;
CREATE TABLE dirty_tiles (project_id bigint NOT NULL, z smallint NOT NULL, x integer NOT NULL, y integer NOT NULL,
  marked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (project_id, z, x, y));

CREATE FUNCTION create_project(p_name text, p_crs text) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE new_id bigint;
BEGIN
  INSERT INTO projects (name, crs_code) VALUES (p_name, p_crs) RETURNING id INTO new_id;
  EXECUTE format('CREATE TABLE elements_p%s PARTITION OF elements FOR VALUES IN (%s)', new_id, new_id);
  RETURN new_id;
END $$;
