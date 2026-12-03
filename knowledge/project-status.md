# Project status and handoff

Read this at the start of a session. Update it at the end of any session that changes status,
decisions or open items, and add a dated entry to [changelog.md](changelog.md) (the history lives
there, not here). Where a feature's code, spec and tests are: the "Where to find X" table in
[CLAUDE.md](../CLAUDE.md).

Last updated: 2026-12-02 (import geometry helpers in Rust, import spec §5.3).

## Phases (docs/IMPLEMENTATION-PLAN.md)

| Phase | Status |
|---|---|
| 0 Foundations · 1 Core geometry, store contract · 2 PostGIS, tiles, backdrop | Done. Deferred to 9: visual regression baselines, 1 mm-zoom jitter test, k6 500-VU load test |
| 3 Import | Mostly done: DXF (texts, blocks), CSV/TXT points, resumable upload, undo. Open below |
| 4 Drawing and editing | Partly: drawing tools, Text tool, selection, snapping, editable copy in cells — since 2026-12-01 at every zoom, without tiles (performance spec Z). Not yet: move/rotate/scale, vertex editing |
| 5 Properties and metadata | Partly: Properties panel (attribute JSON, Text, Block, Block attributes) |
| 6 Local file mode · 8 Export · 9 Hardening | Not started |
| 7 Multi-user | Partly: rights (access-control spec), change log and colleagues' edits |

## Open items

**Waiting for the product owner:**
- After the no-tiles round (performance spec §6): the code still has the experiment's switches and
  "EXPERIMENT … to be reverted" notes (`apps/web/src/experiment.ts`, `apps/api/src/routes/cells.ts`,
  engine, `RemoteStore`, `viewLoader`). Proposal: make Z1–Z6 the normal code (keep the `?prep=`
  switch for measuring), and decide whether the tile service and the browser's tile code stay
  (unused) or are removed.
- Pans and zooms at 1M objects (Z4 "not solved"): OpenLayers rebuilds all buffers after each
  move. Options: rebuild only on large zoom changes, or free the old buffers first. Measure first.
- Further Rust candidates after measuring the import (2026-12-02 review): the DXF quick scan, block
  references in the browser's cell module, CSV validation. Replacing ezdxf, the validity check
  or PROJ was judged too risky or without gain.
- Fix for the import upload's `MaxListenersExceededWarning` (`routes/imports.ts`), proposed
  2026-11-29.
- Next block-management phase: 2 (references: ATTRIB editing, find/select similar, search), 3
  (definitions: create, rename, delete, purge, replace, edit) or the move/rotate/scale tools first.
- On hold while the browser draws no tiles (Z1): the tile thinning rule (1/3 of points at 5k–20k
  per tile, 1/4 above, largest-first for lines and areas, no merging), and whether to keep the
  points-in-tiles change of 2026-11-27.
- Source code revision done (steps 1–6, 2026-11-29); the e2e suite has not run since steps 4–6.
  Open from it: whether to shorten the licence header in every file (legal text, owner's call).
- Smaller proposals not yet answered: fix the stale `docker/nginx/web.conf`; API dev watcher by
  polling (Windows does not reload `node --watch`); offline sync (performance spec §3); a 20–30M
  object test file; measuring import before multithreading or a Rust/C++ reader.
- Registration when Keycloak is unreachable (proposed 2026-11-29): API answers 503 instead of
  500; 5xx failures do not count against the 5-per-10-minutes limit; the page shows the server's
  message instead of "Something went wrong."
- Faster reopening (proposed 2026-11-29): one "changes since" request per reload instead of one
  per kept cell, and fewer exact-geometry rounds (`src/data/RemoteStore.ts`).

**Phase 3:**
- 10M `import-bench` result never reported (budgets: < 15 min, peak < 2 GB, flat memory, exact
  reconciliation), then `flush-tiles` + `bench` on the imported data.
- Chaos tests: kill the worker at 20/50/80 % and compare with an uninterrupted import.
- Formats still to do: LandXML, GDAL/OGR (GeoPackage, Shapefile, GeoJSON, KML).

## Not yet verified on the real stack

- Playwright suite: second run 2026-11-29 35/46 passed; fixes since then not yet re-run. The
  draw-once dialog (Z4) now covers the page while a map loads; tests that expect tiles or the
  "Zoom in to select" message no longer match the behaviour and must be updated.
- **Open: the API stalls under load.** In the second e2e run, after the import tests, requests
  for cells and single saves of brand-new, empty projects took more than 5 s or did not finish.
  Suspected: the workers' after-import work (tile preparation, imports of `blocks.dxf`) saturating
  PostGIS, or lock waits. Next time: `docker stats` and `pg_stat_activity` during the slow part.
- WebGL drawing of the editable copy (it drew nothing in the sandbox; the canvas fallback worked),
  then on an Android tablet (touch devices use canvas until then).
- Speed and memory numbers for the editable copy at 1M objects (console lines `[wcad] cell …`,
  `[wcad] drew …`, `[api] cell …`): the product owner reported "worked flawlessly" on 2026-12-01
  without figures. Import timings from the worker log are in the changelog.
- The workers' Rust geometry module (2026-12-02): built in the workers image on the product
  owner's stack and its self-check is identical to Python (Python 3.12, incl. `math.hypot`).
  Still to run: `.\wcad.ps1 test-workers` (`test_native.py` parity tests), and the 1M import
  with the default vs `WCAD_RUST_GEOMETRY=off` (log line `geometry (WKB, LODs) …`).
- Upload sizing and the Register-page autofill fix in the user's Brave.
- The DXF text-encoding rule (import spec §2.9) against a real Cyrillic drawing. (Worker suites
  pass on the stack in `wcad_test`: 236 passed, 2026-11-29.)

## Known limitations

- Zoomed out, the browser holds every object of the project (performance spec Z2; about 1.2–1.8
  GB estimated for 1M). Cells prepared in the worker are not kept in IndexedDB (Z3).
- Without `apps/web/public/cellprep.wasm` (`.\wcad.ps1 build-wasm`) the browser uses the
  JavaScript twin: same result, slower.
- DXF texts are never in tiles (text spec); colours, line types and `BYBLOCK`/`BYLAYER` are stored
  but not drawn yet (block-management spec Phase 4).
- Projects created by `seed`/`import` tools have no members; a `wcad-admin` user must add an Owner.
- The API container does not reload code (no `--watch` since Z6, so a crash restarts it):
  `docker compose restart api` after API changes.
- PostGIS logs "checkpoints are occurring too frequently" during large imports; raising
  `max_wal_size` would fix it (not done).
- Sandbox test harness: API integration runs on PGlite through a pg shim; one access test
  (connection reset between users) cannot run there.

## Legal (product owner)

Proprietary licence since 2026-11-19. Still needed (lawyer): Terms of Service, Privacy Notice, IP
assignment to the company, a third-party notices page for browser-shipped libraries.
