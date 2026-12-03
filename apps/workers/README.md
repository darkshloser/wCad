# wcad_workers — Python import workers

Run in the `workers` container: a PostgreSQL job queue, imports, and the schema migrations
(applied on every start). Mounted at `/app`; fixtures at `/fixtures`; shared test cases at
`/store-contract` (shared test cases, `kinds.ts`); `init.sql` at `/init.sql`.

| Module | What is in it |
|---|---|
| `main.py` | Entry point: `worker` (poll the queue), `import` (one file now), other commands. |
| `queue.py` | Job queue client (`FOR UPDATE SKIP LOCKED`, heartbeats). |
| `migrate.py` | Applies `docker/postgis/migrations`. |
| `project_import.py`, `import_job.py` | Import jobs: quick scan, import, undo. |
| `analyse.py` | Quick scan of a DXF before import (layers, counts, blocks). |
| `importer.py` | Streaming DXF reader and batch writer. |
| `entities/` | DXF entity → wCAD object mapping: `model.py` (kinds, records, report), `geometry.py` (arcs, bulges, ellipses), `mapping.py` (`map_entity`, `map_entities`, attributes), `text.py`, `blocks.py` (INSERT, MINSERT, ATTRIB). |
| `blocks.py` | Block definitions (exact), ATTDEF, nested-block report. |
| `text.py` | Text footprint, same rule as `packages/store-contract/src/text.ts`. |
| `csv_import/` | CSV/TXT point import (import spec §8): `values.py` (rules shared with the browser), `rows.py`, `analyse.py`, `importing.py`, `jobs.py`. |
| `reproject.py`, `crs.py` | Coordinate transformation (PROJ). |
| `simplify.py` | Douglas–Peucker, bit-identical with geo-core. |
| `native.py` | Chooses the Rust geometry module `wcad_geom` (`rust/geom`) when installed and identical to the Python code (checked at first use); `WCAD_RUST_GEOMETRY=auto|off|check`. |
| `rust/geom/` | Rust (PyO3) version of `to_wkb`, `lod_geometries`, `bounds`, `simplify`, `tessellate_arc` and Python's `math.hypot`; built into the image by `docker/workers.Dockerfile` (stage `geom`). Change it together with the Python functions. |
| `tiles_client.py`, `profiling.py` | Tile service calls after changes; memory profiling. |

Tests: `tests/` (`.\wcad.ps1 test-workers`); `tests/test_native.py` compares the Rust module with
the Python code (its parity tests run where the module is installed, i.e. in the container). `tests/conftest.py` finds the fixtures and the
shared cases (`packages/store-contract/test-data`) both in a checkout and in the container.
