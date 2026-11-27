-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- CSV / TXT point import (knowledge/import-into-project-spec.md §8, agreed 2026-11-27).
--
-- A CSV upload needs the user's parsing options before it can be checked, so it is `ready` at
-- once; `app_analyse_import` then queues the full validation (`csv-analyse`) with those options,
-- and may be called again with other options until the import starts.

ALTER TABLE imports ADD COLUMN IF NOT EXISTS format text NOT NULL DEFAULT 'dxf';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'imports_format_check') THEN
    ALTER TABLE imports ADD CONSTRAINT imports_format_check CHECK (format IN ('dxf', 'csv'));
  END IF;
END
$$;

-- The import format of a file name: .csv, .txt and .tsv are point files; everything else DXF.
CREATE OR REPLACE FUNCTION wcad_import_format(p_name text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_name ~* '\.(csv|txt|tsv)$' THEN 'csv' ELSE 'dxf' END
$$;

-- One import (or undo) at a time per project — CSV imports included.
CREATE OR REPLACE FUNCTION claim_import_job(p_worker text, p_stale_after interval DEFAULT '60 seconds')
RETURNS import_jobs LANGUAGE plpgsql AS $$
DECLARE
  claimed import_jobs;
BEGIN
  WITH candidate AS (
    SELECT j.id FROM import_jobs j
     WHERE ((j.status = 'queued')
         OR (j.status = 'running' AND j.heartbeat_at < now() - p_stale_after))
       AND (j.kind NOT IN ('dxf-import', 'csv-import', 'import-undo') OR NOT EXISTS (
             SELECT 1 FROM import_jobs o
              WHERE o.project_id = j.project_id
                AND o.id <> j.id
                AND o.kind IN ('dxf-import', 'csv-import', 'import-undo')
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

-- Completes an upload: DXF gets its quick scan queued; a CSV waits for its options (ready).
CREATE OR REPLACE FUNCTION app_complete_upload(p_upload text, p_path text, p_sha256 text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  u uploads;
  imp_id bigint;
  job_id bigint;
  fmt text;
BEGIN
  SELECT * INTO u FROM uploads WHERE id = p_upload FOR UPDATE;
  IF u.id IS NULL THEN
    RAISE EXCEPTION 'upload not found' USING ERRCODE = '22023';
  END IF;
  PERFORM app_require_edit(u.project_id);
  IF u.status <> 'uploading' THEN
    RAISE EXCEPTION 'upload is %', u.status USING ERRCODE = '22023';
  END IF;
  fmt := wcad_import_format(u.file_name);
  UPDATE uploads SET status = 'complete' WHERE id = u.id;
  INSERT INTO imports (project_id, upload_id, file_name, file_bytes, file_sha256, file_path, target_crs, created_by, format, status)
  SELECT u.project_id, u.id, u.file_name, u.file_bytes, p_sha256, p_path, p.crs_code, app_user_id(), fmt,
         CASE WHEN fmt = 'csv' THEN 'ready' ELSE 'analysing' END
    FROM projects p WHERE p.id = u.project_id
  RETURNING id INTO imp_id;
  IF fmt = 'dxf' THEN
    INSERT INTO import_jobs (project_id, kind, source_uri, source_bytes, source_sha256, params, priority)
    VALUES (u.project_id, 'dxf-analyse', p_path, u.file_bytes, p_sha256, jsonb_build_object('import_id', imp_id), 50)
    RETURNING id INTO job_id;
    UPDATE imports SET analyse_job_id = job_id WHERE id = imp_id;
  END IF;
  PERFORM app_audit(u.project_id, 'import.uploaded', NULL,
                    jsonb_build_object('import', imp_id, 'file', u.file_name, 'bytes', u.file_bytes, 'format', fmt));
  RETURN imp_id;
END
$$;

-- Validates a CSV import with the user's options (spec §8.1 step 4). Allowed again with other
-- options until the import starts.
CREATE OR REPLACE FUNCTION app_analyse_import(p_import bigint, p_source_crs text, p_options jsonb)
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
  IF imp.format <> 'csv' THEN
    RAISE EXCEPTION 'only CSV imports take options before the check' USING ERRCODE = '22023';
  END IF;
  IF imp.status NOT IN ('ready', 'analysis_failed', 'analysing') THEN
    RAISE EXCEPTION 'import is %', imp.status USING ERRCODE = '22023';
  END IF;
  IF imp.file_path IS NULL THEN
    RAISE EXCEPTION 'the uploaded file is no longer kept' USING ERRCODE = '22023';
  END IF;
  IF p_source_crs !~ '^EPSG:[0-9]{4,6}$' THEN
    RAISE EXCEPTION 'bad CRS %', p_source_crs USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_options) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'options must be an object' USING ERRCODE = '22023';
  END IF;
  -- A check still waiting for a worker is replaced by this one.
  UPDATE import_jobs SET status = 'dead', finished_at = now()
   WHERE id = imp.analyse_job_id AND status = 'queued';
  INSERT INTO import_jobs (project_id, kind, source_uri, source_bytes, source_sha256, params, priority)
  VALUES (imp.project_id, 'csv-analyse', imp.file_path, imp.file_bytes, imp.file_sha256,
          jsonb_build_object('import_id', imp.id, 'source_crs', p_source_crs, 'target_crs', imp.target_crs,
                             'options', p_options), 50)
  RETURNING id INTO job_id;
  UPDATE imports
     SET status = 'analysing', analysis = NULL, analyse_job_id = job_id, source_crs = p_source_crs,
         options = p_options, report = NULL
   WHERE id = imp.id;
END
$$;

-- Starts an analysed import. DXF: with the CRS and attributes choice; CSV: with the CRS and
-- options it was validated with (the CRS must match, so what was checked is what is imported).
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

  IF imp.format = 'csv' THEN
    IF imp.analysis IS NULL THEN
      RAISE EXCEPTION 'check the file before importing' USING ERRCODE = '22023';
    END IF;
    IF imp.source_crs IS DISTINCT FROM p_source_crs THEN
      RAISE EXCEPTION 'the file was checked with %; check it again with %', imp.source_crs, p_source_crs USING ERRCODE = '22023';
    END IF;
    IF imp.options->>'invalidRows' = 'reject' AND coalesce((imp.analysis->>'invalid')::bigint, 0) > 0 THEN
      RAISE EXCEPTION 'the file has invalid rows and "reject the whole file" is chosen' USING ERRCODE = '22023';
    END IF;
    INSERT INTO import_jobs (project_id, kind, source_uri, source_bytes, source_sha256, params)
    VALUES (imp.project_id, 'csv-import', imp.file_path, imp.file_bytes, imp.file_sha256,
            jsonb_build_object('import_id', imp.id, 'source_crs', imp.source_crs, 'target_crs', imp.target_crs,
                               'options', imp.options))
    RETURNING id INTO job_id;
    UPDATE imports SET status = 'queued', import_job_id = job_id, started_at = now() WHERE id = imp.id;
  ELSE
    INSERT INTO import_jobs (project_id, kind, source_uri, source_bytes, source_sha256, params)
    VALUES (imp.project_id, 'dxf-import', imp.file_path, imp.file_bytes, imp.file_sha256,
            jsonb_build_object('import_id', imp.id, 'source_crs', p_source_crs, 'target_crs', imp.target_crs,
                               'attributes', p_attributes))
    RETURNING id INTO job_id;
    UPDATE imports
       SET status = 'queued', source_crs = p_source_crs, import_job_id = job_id,
           options = jsonb_build_object('attributes', p_attributes), started_at = now()
     WHERE id = imp.id;
  END IF;
  PERFORM app_audit(imp.project_id, 'import.started', NULL,
                    jsonb_build_object('import', imp.id, 'format', imp.format, 'source_crs', p_source_crs));
END
$$;

-- The history rows gain the format (the return type changes, so drop and recreate).
DROP FUNCTION IF EXISTS app_import_rows(bigint, bigint);
CREATE FUNCTION app_import_rows(p_project bigint, p_import bigint DEFAULT NULL)
RETURNS TABLE (
  id bigint, file_name text, file_bytes bigint, status text, analysis jsonb, options jsonb,
  source_crs text, target_crs text, report jsonb, cancel_requested boolean, file_kept boolean,
  created_by bigint, created_by_name text, created_at timestamptz, started_at timestamptz,
  finished_at timestamptz, undone_by_name text, undone_at timestamptz,
  stage text, done bigint, total bigint, format text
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
           j.stage, j.entities_imported, j.entities_total, i.format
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
REVOKE ALL ON FUNCTION app_analyse_import(bigint, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION wcad_import_format(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_import_rows(bigint, bigint) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_analyse_import(bigint, text, jsonb) TO wcad_app;
GRANT EXECUTE ON FUNCTION wcad_import_format(text) TO wcad_app;
