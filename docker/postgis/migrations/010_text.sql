-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Text objects (knowledge/text-spec.md, agreed 2026-11-28).
--
-- A text's content is drawing content, not an attribute: every role that sees the drawing sees it
-- (Geometry viewers cannot read `metadata`). So it gets its own column, readable by wcad_app, and
-- its height, rotation, alignment and width factor go into `params` like a curve's definition.

ALTER TABLE elements ADD COLUMN IF NOT EXISTS text text;
GRANT SELECT (text) ON elements TO wcad_app;

-- Texts imported before this migration kept their content and height among the attributes. Move
-- them over; the footprint becomes the text's box (left/baseline, unrotated — all they had).
UPDATE elements e
   SET text = e.metadata->>'text',
       params = coalesce(e.params, '{}'::jsonb) || jsonb_build_object(
         'height', h.height, 'rotation', 0, 'widthFactor', 1, 'halign', 0, 'valign', 0),
       metadata = nullif(e.metadata - 'text' - 'height', '{}'::jsonb),
       bbox = ST_MakeBox2D(
         ST_Point(ST_X(e.geom), ST_Y(e.geom)),
         ST_Point(ST_X(e.geom) + 0.6 * h.height * greatest(char_length(e.metadata->>'text'), 1), ST_Y(e.geom) + h.height)),
       bbox_diag = h.height * sqrt(1 + power(0.6 * greatest(char_length(e.metadata->>'text'), 1), 2))
  FROM (SELECT id, coalesce(nullif((metadata->>'height')::float8, 0), 1) AS height
          FROM elements WHERE kind = 7 AND metadata ? 'text' AND text IS NULL) h
 WHERE e.id = h.id AND e.kind = 7 AND GeometryType(e.geom) = 'POINT';
