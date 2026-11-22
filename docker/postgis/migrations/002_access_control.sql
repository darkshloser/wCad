-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Users, project membership, row-level security, attribute protection and the audit log
-- (knowledge/access-control-spec.md).
--
-- Model
--   * The API and the tile service connect as `wcad_app`. Row-level security applies to it, so the
--     DATABASE decides which rows a user sees and may change — an application bug cannot leak
--     another project's data. Workers and migrations keep the owner role, which bypasses RLS.
--   * Every request runs in a transaction that first sets three settings with set_config(…, true):
--       app.user_id      wCAD user id (bigint)       from the verified Keycloak token
--       app.user_groups  JSON array of group names   from the token's "groups" claim
--       app.user_admin   'on' for the wcad-admin realm role
--     The functions below read them; nothing else trusts them.
--   * Attributes (elements.metadata) are hidden by COLUMN privileges: wcad_app cannot select the
--     column at all. They are read only through element_metadata(), which checks the
--     "view_attributes" permission and writes the access to the audit log. A geometry viewer can
--     therefore never receive attributes, whatever the application does.
--
-- Performance
--   Policies compare project_id with an ARRAY computed once per statement —
--   `project_id = ANY ((SELECT app_projects('…'))::bigint[])` becomes an InitPlan (the cast makes the
--   sub-select a single array value; without it ANY would read it as a set of rows) — instead of calling a
--   permission function per row, which on a 10M-row project would cost seconds per query.

-- ------------------------------------------------------------------------------- restricted role

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'wcad_app') THEN
    -- Development password; `python -m wcad_workers.migrate` replaces it from the
    -- WCAD_APP_DB_PASSWORD environment variable when that is set.
    CREATE ROLE wcad_app LOGIN PASSWORD 'wcad_app_dev_password';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO wcad_app;

-- ------------------------------------------------------------------------------- tables

CREATE TABLE IF NOT EXISTS users (
  id              bigserial PRIMARY KEY,
  -- Keycloak's stable user id ("sub" claim). Email and name are a display cache only.
  subject         text        NOT NULL UNIQUE,
  email           text,
  display_name    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  consent_version text,
  consent_at      timestamptz,
  -- Set by the user's own erasure request; the row stays so audit entries keep a stable,
  -- pseudonymous actor id.
  erased_at       timestamptz
);
CREATE INDEX IF NOT EXISTS users_email ON users (lower(email));

ALTER TABLE projects ADD COLUMN IF NOT EXISTS created_by bigint REFERENCES users(id);

CREATE TABLE IF NOT EXISTS project_members (
  project_id     bigint      NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  principal_type text        NOT NULL CHECK (principal_type IN ('user', 'group')),
  -- users.id as text for users; the Keycloak group name for groups.
  principal      text        NOT NULL,
  role           text        NOT NULL CHECK (role IN ('owner', 'editor', 'viewer', 'geometry_viewer')),
  added_by       bigint,
  added_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, principal_type, principal)
);
CREATE INDEX IF NOT EXISTS project_members_principal ON project_members (principal_type, principal);

CREATE TABLE IF NOT EXISTS audit_log (
  id         bigserial   PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  actor      bigint,
  project_id bigint,
  action     text        NOT NULL,
  element_id bigint,
  detail     jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_project ON audit_log (project_id, at DESC);
CREATE INDEX IF NOT EXISTS audit_log_actor ON audit_log (actor, at DESC);
CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log (at);

-- ------------------------------------------------------------------------------- identity

CREATE OR REPLACE FUNCTION app_user_id() RETURNS bigint
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::bigint
$$;

CREATE OR REPLACE FUNCTION app_user_groups() RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT array_agg(g) FROM jsonb_array_elements_text(
       COALESCE(NULLIF(current_setting('app.user_groups', true), ''), '[]')::jsonb) AS g),
    '{}'::text[])
$$;

CREATE OR REPLACE FUNCTION app_is_admin() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_user_id() IS NOT NULL AND COALESCE(current_setting('app.user_admin', true), '') = 'on'
$$;

-- ------------------------------------------------------------------------------- permissions

-- The permission table of access-control spec §3. packages/access/src/permissions.ts holds the
-- same table; a test compares the two.
CREATE OR REPLACE FUNCTION role_allows(p_role text, p_perm text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_role
    WHEN 'owner'           THEN p_perm IN ('view', 'view_geometry', 'view_attributes', 'edit', 'manage', 'delete', 'gdpr')
    WHEN 'editor'          THEN p_perm IN ('view', 'view_geometry', 'view_attributes', 'edit')
    WHEN 'viewer'          THEN p_perm IN ('view', 'view_geometry', 'view_attributes')
    WHEN 'geometry_viewer' THEN p_perm IN ('view', 'view_geometry')
    ELSE false
  END
$$;

-- Projects in which the current user holds a permission, through their own membership or any of
-- their groups. Administrators can see and manage every project (spec §2) but get no data rights.
CREATE OR REPLACE FUNCTION app_projects(p_perm text) RETURNS bigint[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  uid bigint := app_user_id();
BEGIN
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

CREATE OR REPLACE FUNCTION app_has(p_project bigint, p_perm text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p_project = ANY (app_projects(p_perm))
$$;

-- The permissions the current user has in one project, for the API and the screens.
CREATE OR REPLACE FUNCTION app_permissions(p_project bigint) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(array_agg(p ORDER BY p), '{}'::text[])
    FROM unnest(ARRAY['view', 'view_geometry', 'view_attributes', 'edit', 'manage', 'delete', 'gdpr']) AS p
   WHERE app_has(p_project, p)
$$;

-- ------------------------------------------------------------------------------- audit

CREATE OR REPLACE FUNCTION app_audit(p_project bigint, p_action text, p_element bigint, p_detail jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO audit_log (actor, project_id, action, element_id, detail)
  VALUES (app_user_id(), p_project, p_action, p_element, p_detail)
$$;

-- ------------------------------------------------------------------------------- users

-- Called on every authenticated request with the verified token's claims; returns the wCAD id.
CREATE OR REPLACE FUNCTION app_upsert_user(p_subject text, p_email text, p_name text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  uid bigint;
BEGIN
  INSERT INTO users (subject, email, display_name)
  VALUES (p_subject, p_email, p_name)
  ON CONFLICT (subject) DO UPDATE
    SET email = EXCLUDED.email,
        display_name = EXCLUDED.display_name,
        last_seen_at = now(),
        erased_at = NULL
  RETURNING id INTO uid;
  RETURN uid;
END
$$;

-- Registration: the account was just created in Keycloak; record it and the consent given.
CREATE OR REPLACE FUNCTION app_register_user(p_subject text, p_email text, p_name text, p_consent_version text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  uid bigint;
BEGIN
  uid := app_upsert_user(p_subject, p_email, p_name);
  UPDATE users SET consent_version = p_consent_version, consent_at = now() WHERE id = uid;
  INSERT INTO audit_log (actor, action, detail)
  VALUES (uid, 'user.registered', jsonb_build_object('consent_version', p_consent_version));
  RETURN uid;
END
$$;

CREATE OR REPLACE FUNCTION app_me() RETURNS TABLE (id bigint, email text, display_name text, consent_version text, consent_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.email, u.display_name, u.consent_version, u.consent_at FROM users u WHERE u.id = app_user_id()
$$;

-- Directory lookup for adding members: only owners/administrators may search, and only by a
-- complete email address (no listing of everyone).
CREATE OR REPLACE FUNCTION app_find_user(p_project bigint, p_email text)
RETURNS TABLE (id bigint, email text, display_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_has(p_project, 'manage') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT u.id, u.email, u.display_name FROM users u
                WHERE lower(u.email) = lower(p_email) AND u.erased_at IS NULL;
END
$$;

-- ------------------------------------------------------------------------------- projects

CREATE OR REPLACE FUNCTION app_create_project(p_name text, p_crs text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  uid bigint := app_user_id();
  pid bigint;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not signed in' USING ERRCODE = '42501';
  END IF;
  pid := create_project(p_name, p_crs);
  UPDATE projects SET created_by = uid WHERE id = pid;
  INSERT INTO layers (project_id, name) VALUES (pid, 'default');
  INSERT INTO project_members (project_id, principal_type, principal, role, added_by)
  VALUES (pid, 'user', uid::text, 'owner', uid);
  PERFORM app_audit(pid, 'project.created', NULL, jsonb_build_object('name', p_name, 'crs', p_crs));
  RETURN pid;
END
$$;

CREATE OR REPLACE FUNCTION app_project_members(p_project bigint)
RETURNS TABLE (principal_type text, principal text, role text, email text, display_name text, added_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_has(p_project, 'view') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.principal_type, m.principal, m.role, u.email, u.display_name, m.added_at
      FROM project_members m
      LEFT JOIN users u ON m.principal_type = 'user' AND u.id::text = m.principal
     WHERE m.project_id = p_project
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 WHEN 'viewer' THEN 2 ELSE 3 END,
              COALESCE(u.email, m.principal);
END
$$;

-- A project always keeps at least one Owner who is a user (spec §3).
CREATE OR REPLACE FUNCTION project_members_keep_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.principal_type <> 'user' OR OLD.role <> 'owner' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.role = 'owner' AND NEW.principal_type = 'user' THEN
    RETURN NEW;
  END IF;
  -- Deleting the whole project cascades here after the project row is gone: allow that.
  IF NOT EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM project_members
     WHERE project_id = OLD.project_id AND principal_type = 'user' AND role = 'owner'
       AND principal <> OLD.principal
  ) THEN
    RAISE EXCEPTION 'last_owner: a project must keep at least one owner'
      USING ERRCODE = 'P0001', HINT = 'Make another member an owner first.';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;

DROP TRIGGER IF EXISTS project_members_keep_owner ON project_members;
CREATE TRIGGER project_members_keep_owner
  BEFORE UPDATE OR DELETE ON project_members
  FOR EACH ROW EXECUTE FUNCTION project_members_keep_owner();

-- ------------------------------------------------------------------------------- attributes

-- The only way wcad_app can read attributes (spec §4). Checks the permission and audits the read.
CREATE OR REPLACE FUNCTION element_metadata(p_project bigint, p_element bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  result jsonb;
BEGIN
  IF NOT app_has(p_project, 'view_attributes') THEN
    RAISE EXCEPTION 'forbidden: no access to attributes' USING ERRCODE = '42501';
  END IF;
  SELECT e.metadata INTO result FROM elements e
   WHERE e.project_id = p_project AND e.id = p_element AND e.deleted_at IS NULL;
  PERFORM app_audit(p_project, 'attributes.read', p_element, NULL);
  RETURN result;
END
$$;

-- ------------------------------------------------------------------------------- GDPR tools

CREATE OR REPLACE FUNCTION app_audit_entries(p_project bigint, p_limit integer)
RETURNS TABLE (at timestamptz, actor bigint, actor_email text, action text, element_id bigint, detail jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_has(p_project, 'gdpr') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.at, a.actor, u.email, a.action, a.element_id, a.detail
      FROM audit_log a LEFT JOIN users u ON u.id = a.actor
     WHERE a.project_id = p_project
     ORDER BY a.at DESC, a.id DESC
     LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END
$$;

-- Find objects whose attributes mention a person or identifier (right of access / erasure).
CREATE OR REPLACE FUNCTION app_gdpr_search(p_project bigint, p_term text)
RETURNS TABLE (element_id bigint, kind smallint, metadata jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT app_has(p_project, 'gdpr') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF length(trim(p_term)) < 3 THEN
    RAISE EXCEPTION 'search term too short' USING ERRCODE = '22023';
  END IF;
  PERFORM app_audit(p_project, 'gdpr.search', NULL, jsonb_build_object('term_length', length(p_term)));
  RETURN QUERY
    SELECT e.id, e.kind, e.metadata FROM elements e
     WHERE e.project_id = p_project AND e.deleted_at IS NULL AND e.metadata IS NOT NULL
       AND e.metadata::text ILIKE '%' || replace(replace(p_term, '%', '\%'), '_', '\_') || '%'
     ORDER BY e.id
     LIMIT 500;
END
$$;

-- Erase the attributes of chosen objects, including the copies in the change history.
CREATE OR REPLACE FUNCTION app_gdpr_erase(p_project bigint, p_elements bigint[])
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  IF NOT app_has(p_project, 'gdpr') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  UPDATE elements SET metadata = NULL, version = version + 1, updated_at = now(), updated_by = app_user_id()
   WHERE project_id = p_project AND id = ANY (p_elements) AND metadata IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE element_history SET payload = payload - 'metadata'
   WHERE project_id = p_project AND element_id = ANY (p_elements) AND payload ? 'metadata';
  PERFORM app_audit(p_project, 'gdpr.erase', NULL, jsonb_build_object('elements', to_jsonb(p_elements), 'erased', n));
  RETURN n;
END
$$;

-- The current user's own data (right of access).
CREATE OR REPLACE FUNCTION app_my_export() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'user', (SELECT to_jsonb(u) - 'subject' FROM users u WHERE u.id = app_user_id()),
    'memberships', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('project_id', m.project_id, 'project', p.name, 'role', m.role, 'added_at', m.added_at))
        FROM project_members m JOIN projects p ON p.id = m.project_id
       WHERE m.principal_type = 'user' AND m.principal = app_user_id()::text), '[]'::jsonb),
    'activity', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('at', a.at, 'project_id', a.project_id, 'action', a.action, 'element_id', a.element_id)
                       ORDER BY a.at DESC)
        FROM audit_log a WHERE a.actor = app_user_id()), '[]'::jsonb)
  )
$$;

-- The current user's erasure request (spec §5). Refused while they are a project's last owner.
CREATE OR REPLACE FUNCTION app_erase_me() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  uid bigint := app_user_id();
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not signed in' USING ERRCODE = '42501';
  END IF;
  -- The keep-owner trigger refuses this if they are the last owner anywhere.
  DELETE FROM project_members WHERE principal_type = 'user' AND principal = uid::text;
  UPDATE users SET email = NULL, display_name = NULL, consent_version = NULL, erased_at = now() WHERE id = uid;
  INSERT INTO audit_log (actor, action) VALUES (uid, 'user.erased');
END
$$;

-- Retention (spec §5): called periodically by the API.
CREATE OR REPLACE FUNCTION app_purge_audit(p_days integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  DELETE FROM audit_log WHERE at < now() - make_interval(days => GREATEST(p_days, 1));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

-- ------------------------------------------------------------------------------- privileges

-- Functions are executable by PUBLIC by default; the privileged ones must not be.
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'app_projects(text)', 'app_audit(bigint, text, bigint, jsonb)',
    'app_upsert_user(text, text, text)', 'app_register_user(text, text, text, text)', 'app_me()',
    'app_find_user(bigint, text)', 'app_create_project(text, text)', 'app_project_members(bigint)',
    'element_metadata(bigint, bigint)', 'app_audit_entries(bigint, integer)',
    'app_gdpr_search(bigint, text)', 'app_gdpr_erase(bigint, bigint[])', 'app_my_export()',
    'app_erase_me()', 'app_purge_audit(integer)', 'project_members_keep_owner()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF f <> 'project_members_keep_owner()' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO wcad_app', f);
    END IF;
  END LOOP;
END
$$;
-- create_project() makes partitions; only the owner and app_create_project() may run it.
REVOKE ALL ON FUNCTION create_project(text, text) FROM PUBLIC;

GRANT SELECT, UPDATE, DELETE ON projects TO wcad_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON project_members TO wcad_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON layers TO wcad_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON styles TO wcad_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON block_definitions TO wcad_app;
GRANT SELECT, INSERT, DELETE ON dirty_tiles TO wcad_app;
GRANT INSERT, UPDATE, DELETE ON elements TO wcad_app;
-- users, audit_log, element_history: no direct access; only through the functions above.

-- elements: every column EXCEPT metadata is selectable (spec §4).
DO $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'elements' AND column_name <> 'metadata';
  EXECUTE format('GRANT SELECT (%s) ON elements TO wcad_app', cols);
END
$$;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO wcad_app;

-- ------------------------------------------------------------------------------- row-level security

ALTER TABLE projects        ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE layers          ENABLE ROW LEVEL SECURITY;
ALTER TABLE styles          ENABLE ROW LEVEL SECURITY;
ALTER TABLE block_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE elements        ENABLE ROW LEVEL SECURITY;
ALTER TABLE dirty_tiles     ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_select ON projects;
DROP POLICY IF EXISTS app_update ON projects;
DROP POLICY IF EXISTS app_delete ON projects;
CREATE POLICY app_select ON projects FOR SELECT TO wcad_app USING (id = ANY ((SELECT app_projects('view'))::bigint[]));
CREATE POLICY app_update ON projects FOR UPDATE TO wcad_app
  USING (id = ANY ((SELECT app_projects('manage'))::bigint[])) WITH CHECK (id = ANY ((SELECT app_projects('manage'))::bigint[]));
CREATE POLICY app_delete ON projects FOR DELETE TO wcad_app USING (id = ANY ((SELECT app_projects('delete'))::bigint[]));

DROP POLICY IF EXISTS app_select ON project_members;
DROP POLICY IF EXISTS app_write ON project_members;
CREATE POLICY app_select ON project_members FOR SELECT TO wcad_app
  USING (project_id = ANY ((SELECT app_projects('view'))::bigint[]));
CREATE POLICY app_write ON project_members FOR ALL TO wcad_app
  USING (project_id = ANY ((SELECT app_projects('manage'))::bigint[]))
  WITH CHECK (project_id = ANY ((SELECT app_projects('manage'))::bigint[]));

-- Geometry-carrying tables: read with view_geometry, write with edit.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['layers', 'block_definitions', 'elements', 'dirty_tiles'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS app_select ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS app_insert ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS app_update ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS app_delete ON %I', t);
    EXECUTE format($p$CREATE POLICY app_select ON %I FOR SELECT TO wcad_app
                      USING (project_id = ANY ((SELECT app_projects('view_geometry'))::bigint[]))$p$, t);
    EXECUTE format($p$CREATE POLICY app_insert ON %I FOR INSERT TO wcad_app
                      WITH CHECK (project_id = ANY ((SELECT app_projects('edit'))::bigint[]))$p$, t);
    EXECUTE format($p$CREATE POLICY app_update ON %I FOR UPDATE TO wcad_app
                      USING (project_id = ANY ((SELECT app_projects('edit'))::bigint[]))
                      WITH CHECK (project_id = ANY ((SELECT app_projects('edit'))::bigint[]))$p$, t);
    EXECUTE format($p$CREATE POLICY app_delete ON %I FOR DELETE TO wcad_app
                      USING (project_id = ANY ((SELECT app_projects('edit'))::bigint[]))$p$, t);
  END LOOP;
END
$$;

-- dirty_tiles are drained by the tile service while serving a viewer; draining is not editing.
DROP POLICY IF EXISTS app_delete ON dirty_tiles;
CREATE POLICY app_delete ON dirty_tiles FOR DELETE TO wcad_app
  USING (project_id = ANY ((SELECT app_projects('view_geometry'))::bigint[]));

-- Styles may be global (project_id NULL) and are then readable by everyone signed in.
DROP POLICY IF EXISTS app_select ON styles;
DROP POLICY IF EXISTS app_write ON styles;
CREATE POLICY app_select ON styles FOR SELECT TO wcad_app
  USING (project_id IS NULL OR project_id = ANY ((SELECT app_projects('view_geometry'))::bigint[]));
CREATE POLICY app_write ON styles FOR ALL TO wcad_app
  USING (project_id = ANY ((SELECT app_projects('edit'))::bigint[]))
  WITH CHECK (project_id = ANY ((SELECT app_projects('edit'))::bigint[]));
