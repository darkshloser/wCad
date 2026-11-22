-- wCAD — CAD/GIS Web Application
-- Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
-- SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
--
-- See the LICENSE file at the root of this repository.

-- Repairs circles and arcs drawn in the web client before 2026-11-20.
--
-- The Arc tool sent only the two endpoints as coordinates and the Circle tool a single point on
-- the circle; the store kept those as the display path in `geom` and the LOD columns. Tiles draw
-- that path, so every drawn arc showed a straight grey chord between its ends beneath the real
-- arc (which the client draws from `params`), and drawn circles stored a one-point line.
-- PostgresStore now tessellates curves from `params` (geometryMapping.ts displayCoords); this
-- migration does the same for rows already written.
--
-- Tessellation matches geo-core's tessellate(): sagitta tolerance 0.01 CRS units
-- (CURVE_STORAGE_TOLERANCE), at most 4096 segments, endpoints from the exact angles. The LOD
-- columns use PostGIS Douglas-Peucker at the LOD tolerances (1, 10, 100); for these few repaired
-- rows the small endpoint-handling differences from geo-core's simplify do not matter, and any
-- later edit rewrites them through the application path.
--
-- Imported curves (already tessellated, many vertices) are not touched. Run
-- `.\wcad.ps1 flush-tiles` afterwards so cached tiles are rebuilt.

CREATE OR REPLACE FUNCTION pg_temp.wcad_curve_path(
  cx double precision, cy double precision, r double precision,
  a0 double precision, a1 double precision, ccw boolean, srid integer
) RETURNS geometry LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  tau   constant double precision := 2 * pi();
  tol   constant double precision := 0.01;
  raw   double precision := a1 - a0;
  sweep double precision := raw - tau * trunc(raw / tau);  -- JavaScript % semantics
  n     integer;
  pts   geometry[] := '{}';
  ang   double precision;
BEGIN
  IF ccw THEN
    IF sweep <= 0 THEN sweep := sweep + tau; END IF;
  ELSE
    IF sweep >= 0 THEN sweep := sweep - tau; END IF;
  END IF;

  IF tol >= r THEN
    n := greatest(1, ceil(abs(sweep) / (pi() / 2))::integer);
  ELSE
    n := least(4096, greatest(1, ceil(abs(sweep) / (2 * acos(1 - tol / r)))::integer));
  END IF;

  FOR i IN 0..n LOOP
    ang := CASE WHEN i = n THEN a1 ELSE a0 + sweep * i / n END;
    pts := pts || ST_MakePoint(cx + r * cos(ang), cy + r * sin(ang));
  END LOOP;
  RETURN ST_SetSRID(ST_MakeLine(pts), srid);
END
$$;

CREATE OR REPLACE FUNCTION pg_temp.wcad_lod(g geometry, tolerance double precision)
RETURNS geometry LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN ST_NPoints(s) >= 2 AND ST_Length(s) > 0 THEN s END
    FROM (SELECT ST_Simplify(g, tolerance) AS s) q
$$;

WITH fixed AS (
  SELECT e.project_id, e.id,
         pg_temp.wcad_curve_path(
           (e.params->>'cx')::float8, (e.params->>'cy')::float8, (e.params->>'r')::float8,
           CASE WHEN e.kind = 6 THEN 0 ELSE (e.params->>'startAngle')::float8 END,
           CASE WHEN e.kind = 6 THEN 0 ELSE (e.params->>'endAngle')::float8 END,
           CASE WHEN e.kind = 6 THEN true ELSE coalesce((e.params->>'ccw')::float8, 1) <> 0 END,
           e.srid
         ) AS path
    FROM elements e
   WHERE e.kind IN (5, 6)                       -- arc, circle
     AND ST_NPoints(e.geom) <= 2                -- drawn, not imported
     AND (e.params->>'r')::float8 > 0
     AND e.params ? 'cx' AND e.params ? 'cy'
     AND (e.kind = 6 OR (e.params ? 'startAngle' AND e.params ? 'endAngle'))
)
UPDATE elements e SET
  geom      = f.path,
  z_values  = NULL,
  geom_lod1 = pg_temp.wcad_lod(f.path, 1),
  geom_lod2 = pg_temp.wcad_lod(f.path, 10),
  geom_lod3 = pg_temp.wcad_lod(f.path, 100),
  bbox      = Box2D(f.path),
  bbox_diag = ST_Distance(ST_MakePoint(ST_XMin(f.path), ST_YMin(f.path)), ST_MakePoint(ST_XMax(f.path), ST_YMax(f.path)))
  FROM fixed f
 WHERE e.project_id = f.project_id AND e.id = f.id;
