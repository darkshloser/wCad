-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Block management, phase 1 (knowledge/block-management-spec.md, agreed 2026-11-28).
--
-- Block data gets its own columns; nothing block-related stays in the attribute JSON (`metadata`),
-- which is for the user's own information.
--
--   block_definitions.definition          exact, complete definition (everyone who sees the drawing)
--   block_definitions.attribute_defaults  ATTDEF prompts and default values (Owners only)
--   elements.block_ref                    a reference's placement and display data (everyone)
--   elements.block_attributes             a reference's ATTRIB values (Owners only)
--
-- The Owner-only columns are not selectable by wcad_app at all; they are read through the definer
-- functions below, which check the Owner role and audit the read.

ALTER TABLE block_definitions ADD COLUMN IF NOT EXISTS definition jsonb;
ALTER TABLE block_definitions ADD COLUMN IF NOT EXISTS attribute_defaults jsonb;
ALTER TABLE elements ADD COLUMN IF NOT EXISTS block_ref jsonb;
ALTER TABLE elements ADD COLUMN IF NOT EXISTS block_attributes jsonb;

GRANT SELECT (block_ref) ON elements TO wcad_app;

-- block_definitions was readable as a whole; from now on every column except attribute_defaults.
REVOKE SELECT ON block_definitions FROM wcad_app;
DO $$
DECLARE
  cols text;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'block_definitions' AND column_name <> 'attribute_defaults';
  EXECUTE format('GRANT SELECT (%s) ON block_definitions TO wcad_app', cols);
END
$$;

-- Owner of the project: the only role with "delete" (access-control spec §3; administrators have
-- view and manage only, no data rights).
CREATE OR REPLACE FUNCTION app_is_owner(p_project bigint) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_has(p_project, 'delete')
$$;

-- A block reference's ATTRIB values (spec §5): Owners only, audited.
CREATE OR REPLACE FUNCTION app_block_attributes(p_project bigint, p_element bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  result jsonb;
BEGIN
  IF NOT app_is_owner(p_project) THEN
    RAISE EXCEPTION 'forbidden: block attributes are for project owners' USING ERRCODE = '42501';
  END IF;
  SELECT e.block_attributes INTO result FROM elements e
   WHERE e.project_id = p_project AND e.id = p_element AND e.deleted_at IS NULL;
  PERFORM app_audit(p_project, 'block_attributes.read', p_element, NULL);
  RETURN result;
END
$$;

-- A block definition's ATTDEF prompts and default values (spec §5): Owners only.
CREATE OR REPLACE FUNCTION app_block_attribute_defaults(p_project bigint, p_block bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  result jsonb;
BEGIN
  IF NOT app_is_owner(p_project) THEN
    RAISE EXCEPTION 'forbidden: attribute defaults are for project owners' USING ERRCODE = '42501';
  END IF;
  SELECT b.attribute_defaults INTO result FROM block_definitions b WHERE b.project_id = p_project AND b.id = p_block;
  RETURN result;
END
$$;

REVOKE ALL ON FUNCTION app_is_owner(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_block_attributes(bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_block_attribute_defaults(bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_is_owner(bigint) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_block_attributes(bigint, bigint) TO wcad_app;
GRANT EXECUTE ON FUNCTION app_block_attribute_defaults(bigint, bigint) TO wcad_app;

-- Existing projects (spec §2.3): placement leaves the attribute JSON for block_ref.
UPDATE elements
   SET block_ref = jsonb_build_object(
         'rotation', coalesce((metadata->>'rotation')::float8, 0),
         'xscale', coalesce((metadata->>'xscale')::float8, 1),
         'yscale', coalesce((metadata->>'yscale')::float8, 1),
         'zscale', 1),
       metadata = nullif(metadata - 'block' - 'xscale' - 'yscale' - 'rotation', '{}'::jsonb)
 WHERE kind = 8 AND block_ref IS NULL AND metadata ? 'block';

-- Existing definitions have only their simplified outline: kept, marked incomplete.
UPDATE block_definitions
   SET definition = jsonb_build_object(
         'incomplete', true,
         'basePoint', jsonb_build_array(coalesce(base_point[1], 0), coalesce(base_point[2], 0), 0),
         'entities', '[]'::jsonb,
         'attributeDefinitions', '[]'::jsonb)
 WHERE definition IS NULL;
