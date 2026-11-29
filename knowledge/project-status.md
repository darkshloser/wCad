# Project status and handoff

Read this at the start of a session. Update it at the end of any session that changes status,
decisions or open items, and add a dated entry to [changelog.md](changelog.md) (the history lives
there, not here). Where a feature's code, spec and tests are: the "Where to find X" table in
[CLAUDE.md](../CLAUDE.md).

Last updated: 2026-11-29 (source code revision done; e2e fixes; knowledge cleaned up).

## Phases (docs/IMPLEMENTATION-PLAN.md)

| Phase | Status |
|---|---|
| 0 Foundations · 1 Core geometry, store contract · 2 PostGIS, tiles, backdrop | Done. Deferred to 9: visual regression baselines, 1 mm-zoom jitter test, k6 500-VU load test |
| 3 Import | Mostly done: DXF (texts, blocks), CSV/TXT points, resumable upload, undo. Open below |
| 4 Drawing and editing | Partly: drawing tools, Text tool, selection, snapping, editable copy in cells. Not yet: move/rotate/scale, vertex editing |
| 5 Properties and metadata | Partly: Properties panel (attribute JSON, Text, Block, Block attributes) |
| 6 Local file mode · 8 Export · 9 Hardening | Not started |
| 7 Multi-user | Partly: rights (access-control spec), change log and colleagues' edits |

## Open items

**Waiting for the product owner:**
- Next block-management phase: 2 (references: ATTRIB editing, find/select similar, search), 3
  (definitions: create, rename, delete, purge, replace, edit) or the move/rotate/scale tools first.
- Tile thinning rule (1/3 of points at 5k–20k per tile, 1/4 above, largest-first for lines and
  areas, no merging): confirm before it goes into the performance spec.
- Points-in-tiles change (2026-11-27) was made without prior agreement: keep or revert.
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

- Playwright suite: second run 2026-11-29 35/46 passed; fixes since then not yet re-run.
- **Open: the API stalls under load.** In the second e2e run, after the import tests, requests
  for cells and single saves of brand-new, empty projects took more than 5 s or did not finish.
  Suspected: the workers' after-import work (tile preparation, imports of `blocks.dxf`) saturating
  PostGIS, or lock waits. Next time: `docker stats` and `pg_stat_activity` during the slow part.
- WebGL drawing of the editable copy (it drew nothing in the sandbox; the canvas fallback worked),
  then on an Android tablet (touch devices use canvas until then).
- Speed numbers for cells, tiles and the editable copy; the 1M-object `attributes-1m.dxf`
  re-import with blocks and its timings.
- Upload sizing and the Register-page autofill fix in the user's Brave.
- The DXF text-encoding rule (import spec §2.9) against a real Cyrillic drawing. (Worker suites
  pass on the stack in `wcad_test`: 236 passed, 2026-11-29.)

## Known limitations

- During an import undo the editable objects disappear batch by batch, but the grey tiles change
  only when the whole undo finishes (minutes for 1M objects).
- DXF texts are never in tiles (text spec); colours, line types and `BYBLOCK`/`BYLAYER` are stored
  but not drawn yet (block-management spec Phase 4).
- Projects created by `seed`/`import` tools have no members; a `wcad-admin` user must add an Owner.
- The API container does not reload code on Windows: `docker compose restart api` after API
  changes.
- PostGIS logs "checkpoints are occurring too frequently" during large imports; raising
  `max_wal_size` would fix it (not done).
- Sandbox test harness: API integration runs on PGlite through a pg shim; one access test
  (connection reset between users) cannot run there.

## Legal (product owner)

Proprietary licence since 2026-11-19. Still needed (lawyer): Terms of Service, Privacy Notice, IP
assignment to the company, a third-party notices page for browser-shipped libraries.
