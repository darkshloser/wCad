-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Uploaded files are deleted as soon as an import succeeded or was cancelled
-- (knowledge/import-into-project-spec.md §2.7). Failed imports keep theirs for retries.
--
-- Deleting is two steps so a file can never be orphaned: the service removes the file, THEN
-- records it here. If removing fails, file_path stays set and the hourly retention clean-up
-- deletes it later.

CREATE OR REPLACE FUNCTION app_release_import_file(p_import bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  imp imports;
BEGIN
  SELECT * INTO imp FROM imports WHERE id = p_import FOR UPDATE;
  IF imp.id IS NULL THEN
    RAISE EXCEPTION 'import not found' USING ERRCODE = '22023';
  END IF;
  PERFORM app_require_edit(imp.project_id);
  IF imp.status NOT IN ('succeeded', 'cancelled', 'undoing', 'undone') THEN
    RAISE EXCEPTION 'the file of a % import is kept', imp.status USING ERRCODE = '22023';
  END IF;
  UPDATE imports SET file_path = NULL WHERE id = imp.id;
END
$$;
REVOKE ALL ON FUNCTION app_release_import_file(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_release_import_file(bigint) TO wcad_app;
