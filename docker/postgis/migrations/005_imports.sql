-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Import into the current project (knowledge/import-into-project-spec.md).
--
-- The API (wcad_app) creates uploads and imports and queues jobs only through the definer
-- functions below, which check "edit" in the project. The workers (owner role) run the jobs and
-- update the import rows. Undo does not need the uploaded file: every imported object carries
-- its import's id in elements.import_id.

-- ============================================================================ tables

CREATE TABLE IF NOT EXISTS uploads (
  id          text        PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  project_id  bigint      NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_by  bigint      NOT NULL,
  file_name   text        NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  file_bytes  bigint      NOT NULL CHECK (file_bytes > 0),
  chunk_bytes integer     NOT NULL CHECK (chunk_bytes > 0),
  status      text        NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'complete', 'expired')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS uploads_expiry ON uploads (created_at) WHERE status = 'uploading';

CREATE TABLE IF NOT EXISTS imports (
  id              bigserial   PRIMARY KEY,
  project_id      bigint      NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  upload_id       text        REFERENCES uploads(id) ON DELETE SET NULL,
  file_name       text        NOT NULL,
  file_bytes      bigint      NOT NULL,
  file_sha256     text,
  -- Where the uploaded file is; NULL once the retention clean-up deleted it.
  file_path       text,
  status          text        NOT NULL DEFAULT 'analysing' CHECK (status IN (
                    'analysing', 'analysis_failed', 'ready', 'queued', 'running', 'succeeded',
                    'failed', 'cancelled', 'undoing', 'undone')),
  -- Result of the quick scan: counts by type and layer, extent, attribute fields.
  analysis        jsonb,
  options         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  source_crs      text,
  target_crs      text        NOT NULL,
  report          jsonb,
  analyse_job_id  bigint,
  import_job_id   bigint,
  undo_job_id     bigint,
  cancel_requested boolean    NOT NULL DEFAULT false,
  created_by      bigint      NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  finished_at     timestamptz,
  undone_by       bigint,
  undone_at       timestamptz
);
CREATE INDEX IF NOT EXISTS imports_project ON imports (project_id, id DESC);
CREATE INDEX IF NOT EXISTS imports_retention ON imports (finished_at) WHERE file_path IS NOT NULL;

ALTER TABLE elements ADD COLUMN IF NOT EXISTS import_id bigint;
CREATE INDEX IF NOT EXISTS elements_import ON elements (import_id) WHERE import_id IS NOT NULL;
GRANT SELECT (import_id) ON elements TO wcad_app;

-- ============================================================================ rights

GRANT SELECT ON imports TO wcad_app;
GRANT SELECT ON uploads TO wcad_app;
GRANT SELECT ON import_jobs TO wcad_app;

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_jobs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_select ON imports;
CREATE POLICY app_select ON imports FOR SELECT TO wcad_app
  USING (project_id = ANY ((SELECT app_projects('view'))::bigint[]));
DROP POLICY IF EXISTS app_select ON uploads;
CREATE POLICY app_select ON uploads FOR SELECT TO wcad_app
  USING (project_id = ANY ((SELECT app_projects('edit'))::bigint[]));
DROP POLICY IF EXISTS app_select ON import_jobs;
CREATE POLICY app_select ON import_jobs FOR SELECT TO wcad_app
  USING (project_id = ANY ((SELECT app_projects('view'))::bigint[]));

-- ============================================================================ queue

-- One import (or undo) at a time per project: a project's import/undo job is not claimed while
-- another of its import/undo jobs is running with a live heartbeat. Analyses run freely: they
-- only read the file. New-project imports ('dxf') are unaffected.
CREATE OR REPLACE FUNCTION claim_import_job(p_worker text, p_stale_after interval DEFAULT '60 seconds')
RETURNS import_jobs LANGUAGE plpgsql AS $$
DECLARE
  claimed import_jobs;
BEGIN
  WITH candidate AS (
    SELECT j.id FROM import_jobs j
     WHERE ((j.status = 'queued')
         OR (j.status = 'running' AND j.heartbeat_at < now() - p_stale_after))
       AND (j.kind NOT IN ('dxf-import', 'import-undo') OR NOT EXISTS (
             SELECT 1 FROM import_jobs o
              WHERE o.project_id = j.project_id
                AND o.id <> j.id
                AND o.kind IN ('dxf-import', 'import-undo')
                AND o.status = 'running'
                AND o.heartbeat_at >= now() - p_stale_after))
     ORDER BY j.priority ASC, j.id ASC
     FOR UPDATE SKIP LOCKED
     LIMIT 1
  )
  UPDATE import_jobs j
     SET status       = 'running',
         attempts     = j.attempts + 1,
         claimed_by   = p_worker,
         claimed_at   = now(),
         heartbeat_at = now(),
         started_at   = COALESCE(j.started_at, now())
    FROM candidate c
   WHERE j.id = c.id
   RETURNING j.* INTO claimed;

  RETURN claimed;
END;
$$;

-- ============================================================================ API functions

CREATE OR REPLACE FUNCTION app_require_edit(p_project bigint) RETURNS void
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF app_user_id() IS NULL OR NOT app_has(p_project, 'edit') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION app_create_upload(p_project bigint, p_id text, p_name text, p_bytes bigint, p_chunk integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM app_require_edit(p_project);
  INSERT INTO uploads (id, project_id, created_by, file_name, file_bytes, chunk_bytes)
  VALUES (p_id, p_project, app_user_id(), p_name, p_bytes, p_chunk);
END
$$;

-- Completes an upload: records the import and queues the quick scan. Returns the import id.
CREATE OR REPLACE FUNCTION app_complete_upload(p_upload text, p_path text, p_sha256 text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  u uploads;
  imp_id bigint;
  job_id bigint;
BEGIN
  SELECT * INTO u FROM uploads WHERE id = p_upload FOR UPDATE;
  IF u.id IS NULL THEN
    RAISE EXCEPTION 'upload not found' USING ERRCODE = '22023';
  END IF;
  PERFORM app_require_edit(u.project_id);
  IF u.status <> 'uploading' THEN
    RAISE EXCEPTION 'upload is %', u.status USING ERRCODE = '22023';
  END IF;
  UPDATE uploads SET status = 'complete' WHERE id = u.id;
  INSERT INTO imports (project_id, upload_id, file_name, file_bytes, file_sha256, file_path, target_crs, created_by)
  SELECT u.project_id, u.id, u.file_name, u.file_bytes, p_sha256, p_path, p.crs_code, app_user_id()
    FROM projects p WHERE p.id = u.project_id
  RETURNING id INTO imp_id;
  INSERT INTO import_jobs (project_id, kind, source_uri, source_bytes, source_sha256, params, priority)
  VALUES (u.project_id, 'dxf-analyse', p_path, u.file_bytes, p_sha256, jsonb_build_object('import_id', imp_id), 50)
  RETURNING id INTO job_id;
  UPDATE imports SET analyse_job_id = job_id WHERE id = imp_id;
  PERFORM app_audit(u.project_id, 'import.uploaded', NULL, jsonb_build_object('import', imp_id, 'file', u.file_name, 'bytes', u.file_bytes));
  RETURN imp_id;
END
$$;

-- Starts an analysed import with the user's options.
CREATE OR REPLACE FUNCTION app_start_import(p_import bigint, p_source_crs text, p_attributes boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  imp imports;
  job_id bigint;
BEGIN
  SELECT * INTO imp FROM imports WHERE id = p_import FOR UPDATE;
  IF imp.id IS NULL THEN
    RAISE EXCEPTION 'import not found' USING ERRCODE = '22023';
  END IF;
  PERFORM app_require_edit(imp.project_id);
  IF imp.status <> 'ready' THEN
    RAISE EXCEPTION 'import is %', imp.status USING ERRCODE = '22023';
  END IF;
  IF p_source_crs !~ '^EPSG:[0-9]{4,6}$' THEN
    RAISE EXCEPTION 'bad CRS %', p_source_crs USING ERRCODE = '22023';
  END IF;
  INSERT INTO import_jobs (project_id, kind, source_uri, source_bytes, source_sha256, params)
  VALUES (imp.project_id, 'dxf-import', imp.file_path, imp.file_bytes, imp.file_sha256,
          jsonb_build_object('import_id', imp.id, 'source_crs', p_source_crs, 'target_crs', imp.target_crs,
                             'attributes', p_attributes))
  RETURNING id INTO job_id;
  UPDATE imports
     SET status = 'queued', source_crs = p_source_crs, import_job_id = job_id,
         options = jsonb_build_object('attributes', p_attributes), started_at = now()
   WHERE id = imp.id;
  PERFORM app_audit(imp.project_id, 'import.started', NULL,
                    jsonb_build_object('import', imp.id, 'source_crs', p_source_crs, 'attributes', p_attributes));
END
$$;

-- Cancels an import. Not started yet: done at once. Running: the worker stops at the next
-- batch and removes what it had written. Returns the resulting status.
CREATE OR REPLACE FUNCTION app_cancel_import(p_import bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  imp imports;
BEGIN
  SELECT * INTO imp FROM imports WHERE id = p_import FOR UPDATE;
  IF imp.id IS NULL THEN
    RAISE EXCEPTION 'import not found' USING ERRCODE = '22023';
  END IF;
  PERFORM app_require_edit(imp.project_id);
  IF imp.status IN ('analysing', 'ready', 'analysis_failed') THEN
    UPDATE import_jobs SET status = 'dead', finished_at = now() WHERE id = imp.analyse_job_id AND status IN ('queued', 'running');
    UPDATE imports SET status = 'cancelled', finished_at = now() WHERE id = imp.id;
  ELSIF imp.status = 'queued' THEN
    UPDATE import_jobs SET status = 'dead', finished_at = now() WHERE id = imp.import_job_id AND status = 'queued';
    UPDATE imports SET status = 'cancelled', finished_at = now() WHERE id = imp.id;
  ELSIF imp.status = 'running' THEN
    UPDATE imports SET cancel_requested = true WHERE id = imp.id;
  ELSE
    RAISE EXCEPTION 'import is %', imp.status USING ERRCODE = '22023';
  END IF;
  PERFORM app_audit(imp.project_id, 'import.cancelled', NULL, jsonb_build_object('import', imp.id));
  RETURN (SELECT status FROM imports WHERE id = imp.id);
END
$$;

-- What an undo would remove: live objects of the import, and how many were edited since.
CREATE OR REPLACE FUNCTION app_undo_preview(p_import bigint)
RETURNS TABLE (objects bigint, edited bigint) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  imp imports;
BEGIN
  SELECT * INTO imp FROM imports WHERE id = p_import;
  IF imp.id IS NULL THEN
    RAISE EXCEPTION 'import not found' USING ERRCODE = '22023';
  END IF;
  PERFORM app_require_edit(imp.project_id);
  RETURN QUERY
    SELECT count(*), count(*) FILTER (WHERE e.version > 1)
      FROM elements e
     WHERE e.project_id = imp.project_id AND e.import_id = imp.id AND e.deleted_at IS NULL;
END
$$;

CREATE OR REPLACE FUNCTION app_undo_import(p_import bigint, p_keep_edited boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  imp imports;
  job_id bigint;
BEGIN
  SELECT * INTO imp FROM imports WHERE id = p_import FOR UPDATE;
  IF imp.id IS NULL THEN
    RAISE EXCEPTION 'import not found' USING ERRCODE = '22023';
  END IF;
  PERFORM app_require_edit(imp.project_id);
  IF imp.status NOT IN ('succeeded', 'failed') THEN
    RAISE EXCEPTION 'import is %', imp.status USING ERRCODE = '22023';
  END IF;
  INSERT INTO import_jobs (project_id, kind, source_uri, params)
  VALUES (imp.project_id, 'import-undo', coalesce(imp.file_path, ''),
          jsonb_build_object('import_id', imp.id, 'keep_edited', p_keep_edited))
  RETURNING id INTO job_id;
  UPDATE imports SET status = 'undoing', undo_job_id = job_id, undone_by = app_user_id() WHERE id = imp.id;
  PERFORM app_audit(imp.project_id, 'import.undone', NULL, jsonb_build_object('import', imp.id, 'keep_edited', p_keep_edited));
END
$$;

-- Retention (spec §2.7): marks uploads never completed after p_incomplete_hours as expired and
-- releases files of imports finished more than p_retention_days ago. Returns what the API must
-- delete from the object store: (project, upload id, whole_upload) — whole_upload = the chunk
-- folder of an incomplete upload, otherwise the joined file.
CREATE OR REPLACE FUNCTION app_expire_files(p_retention_days integer, p_incomplete_hours integer)
RETURNS TABLE (project_id bigint, upload_id text, incomplete boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  RETURN QUERY
    WITH expired AS (
      UPDATE uploads u SET status = 'expired'
       WHERE u.status = 'uploading' AND u.created_at < now() - make_interval(hours => p_incomplete_hours)
      RETURNING u.project_id, u.id
    )
    SELECT e.project_id, e.id, true FROM expired e;
  RETURN QUERY
    WITH released AS (
      UPDATE imports i SET file_path = NULL
       WHERE i.file_path IS NOT NULL
         AND i.status IN ('succeeded', 'failed', 'cancelled', 'undone', 'analysis_failed')
         AND i.finished_at < now() - make_interval(days => p_retention_days)
         -- An undo never needs the file, so none is held back for it.
      RETURNING i.project_id, i.upload_id
    )
    SELECT r.project_id, r.upload_id, false FROM released r WHERE r.upload_id IS NOT NULL;
END
$$;

-- Imports of a project (or one import) with who started them and live progress, for the
-- dialog and the history panel. Definer because users and job progress are not directly
-- readable; checks "view" itself.
CREATE OR REPLACE FUNCTION app_import_rows(p_project bigint, p_import bigint DEFAULT NULL)
RETURNS TABLE (
  id bigint, file_name text, file_bytes bigint, status text, analysis jsonb, options jsonb,
  source_crs text, target_crs text, report jsonb, cancel_requested boolean, file_kept boolean,
  created_by bigint, created_by_name text, created_at timestamptz, started_at timestamptz,
  finished_at timestamptz, undone_by_name text, undone_at timestamptz,
  stage text, done bigint, total bigint
) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF app_user_id() IS NULL OR NOT app_has(p_project, 'view') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT i.id, i.file_name, i.file_bytes, i.status, i.analysis, i.options, i.source_crs, i.target_crs,
           i.report, i.cancel_requested, i.file_path IS NOT NULL, i.created_by,
           coalesce(c.display_name, c.email), i.created_at, i.started_at, i.finished_at,
           coalesce(ud.display_name, ud.email), i.undone_at,
           j.stage, j.entities_imported, j.entities_total
      FROM imports i
      LEFT JOIN users c ON c.id = i.created_by
      LEFT JOIN users ud ON ud.id = i.undone_by
      LEFT JOIN import_jobs j ON j.id = CASE i.status
                                          WHEN 'analysing' THEN i.analyse_job_id
                                          WHEN 'undoing' THEN i.undo_job_id
                                          ELSE i.import_job_id END
     WHERE i.project_id = p_project AND (p_import IS NULL OR i.id = p_import)
     ORDER BY i.id DESC
     LIMIT 200;
END
$$;
REVOKE ALL ON FUNCTION app_import_rows(bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_import_rows(bigint, bigint) TO wcad_app;

REVOKE ALL ON FUNCTION app_create_upload(bigint, text, text, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_complete_upload(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_start_import(bigint, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_cancel_import(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_undo_preview(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_undo_import(bigint, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_expire_files(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_create_upload(bigint, text, text, bigint, integer) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_complete_upload(text, text, text) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_start_import(bigint, text, boolean) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_cancel_import(bigint) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_undo_preview(bigint) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_undo_import(bigint, boolean) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_expire_files(integer, integer) TO wcad_app;
