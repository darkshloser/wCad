# @wcad/store-postgis — PostGIS store

| File | What is in it |
|---|---|
| `PostgresStore.ts` | GeometryStore on PostGIS: queries, working set, cells (`cellStream`: through a cursor in batches), commits, change log. |
| `tileQuery.ts` | `ST_AsMVT` tile SQL (points, picked objects, caps, thinning). |
| `projectRegistry.ts` | Project tiling parameters, tile epoch, edit counter (shared by API and tiles). |
| `geometryMapping.ts`, `wkb.ts` | Element ↔ PostGIS geometry; EWKB encoding (G2: never WKT). |

Tests: `test/`; `conformance.integration.test.ts` needs PostGIS.
