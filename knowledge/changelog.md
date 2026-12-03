# Change log

What each session changed, newest first. **Not needed at the start of a session** — read
[project-status.md](project-status.md) for the current state; come here only for the history of a
decision or a fix.

- 2026-12-02: **Import geometry helpers in Rust** (import spec §5.3). After a review of where Rust
  is low-risk (parsing, geometry, validation): the per-row geometry work of the import —
  `to_wkb`, `lod_geometries` (three Douglas–Peucker LODs), `bounds`, `tessellate_arc` — has a
  Rust twin, the PyO3 module `wcad_geom` (`apps/workers/rust/geom`), built as a wheel in a new
  `geom` stage of `docker/workers.Dockerfile`.
  - Why: this runs in Python for every row (several times per row for the LODs); it is pure
    arithmetic with a byte-exact output, so it can be swapped without any change to what is stored.
  - Safety: the Python code stays the reference. `wcad_workers/native.py` checks the module on
    fixed cases at first use (bit for bit) and otherwise uses Python, with a warning;
    `WCAD_RUST_GEOMETRY=auto|off|check`. sin/cos/acos come from the same C library as Python's;
    `math.hypot` is *not* the C library's (CPython's own algorithm; glibc's differed in 172 of
    200,000 random cases here), so the module carries a port of it, checked against Python's
    3.10 `math.hypot` on 200,000 values in the sandbox.
  - The import log now has `geometry (WKB, LODs) for N rows: X s (engine)` — the first per-phase
    timing of the import.
  - Verified here: the worker suites without the module (198 passed, 53 skipped; the new
    `test_native.py` rules with a stand-in module). Not done here: compiling the Rust (no Rust
    toolchain in the sandbox) — the first `docker compose build workers` does that, and the
    parity tests in `test_native.py` run in the container.
  - Same day, on the product owner's stack: the image built, `wcad_geom` 1 imports, and
    `native.self_check` reports it identical to Python (Python 3.12).
  - Licences: PyO3 and maturin (MIT / Apache-2.0) added to `THIRD-PARTY-LICENSES.md`.

- 2026-12-01: **No-tiles experiment accepted** (started 2026-11-29; performance spec §6, Z1–Z6).
  Goal: find where drawing lost its responsiveness by drawing only the editable copy, at every
  zoom. The product owner tested 100K and then 1M objects in Chrome and accepted it.
  - **Z1/Z2 (2026-11-29):** no backdrop or basemap in the browser; no 20,000 limit for cells
    (browser and API; cell address `&x=all`, cache key `:all`). Switches `EXPERIMENT_NO_TILES`
    (`apps/web/src/experiment.ts`) and `EXPERIMENT_NO_LIMIT` (`apps/api/src/routes/cells.ts`).
  - **Z3 (2026-11-30):** cell preparation in the worker — Rust module `apps/web/wasm/cellprep`
    (no crates, 48 KB as built) and its JavaScript twin `src/data/cellPrep/`, writing the same
    WCP1 bytes; typed arrays transferred to the page; records build coordinates on demand. Why:
    the copy of hundreds of thousands of decoded records from the worker and per-object feature
    building were the main-thread cost. `.\wcad.ps1 build-wasm` / `make build-wasm` added. The
    module agreed with the twin in the unit test. Result: 100K drew in all modes; 1M drew, then
    the tab crashed.
  - **Z4 (2026-12-01):** draw once. Cause of the 1M tab crash: OpenLayers' WebGL layer rebuilt
    the buffers of all objects after each group of four cells, keeping old ones until new were
    ready. Now the old map is freed first, a blocking dialog shows progress, cells load with the
    layers hidden and are handed over once; the WebGL check waits for the buffers. Agreed: an
    object being drawn or a save in flight at that moment may be lost.
  - **Z5/Z6 (2026-12-01):** the next 1M attempt crashed the API (`heap limit … out of memory`
    at ~2 GB) building four zoomed-out cells as records at once, and `node --watch` then waited
    with the API down (empty map, 500 on `/changes`). Now cells are built through a cursor
    (20,000 rows per fetch) into `ElementEncoder` pieces and `gzipChunks`; a cell being built is
    shared; at most 2 builds at once; the API container restarts on a crash (`start` +
    `restart: unless-stopped`, no `--watch`).
  - Measured (worker log, product owner's stack): import of 100,000 objects in 87 s; import of
    1,000,000 objects in 1,109 s (5,000 block definitions; 37,932 self-intersecting rings kept as
    linework). Browser and API memory and timings at 1M: not reported yet.
  - Verified here: typecheck (packages, web, API), 580 unit tests, 40 API integration tests (PGlite;
    the cell route through the cursor), lint (0 errors), dependency check, web build. e2e not run.
  - Documentation updated: performance spec (§6 new; H, P, S, T, V, Y, §4 annotated),
    system architecture, project status, import spec §4, text spec, CLAUDE.md, READMEs.

- 2026-11-29: Knowledge cleaned up after the revision. Every spec starts with the same block:
  status, code paths, tests (paths checked to exist). Import spec: finished "implementation steps"
  removed, "uploaded files kept 5 days" corrected (deleted at once). Performance spec: status per
  round, block-reference exception under T removed (blocks are drawn), §4 before §5. Text spec:
  texts inside blocks are drawn. Measured numbers now go to this changelog (no session log in
  project-status any more). Project status: open proposals (registration errors, faster reopen).

- 2026-11-29: Source code revision steps 5 and 6 (no behaviour change intended).
  - **Step 5:** the CSV wizard's steps moved to `shell/import/csv/` (wizard 828 → 380 lines), the
    import UI to `shell/import/`; `App.tsx` 706 → 580 lines (`components/ViewMenu.tsx`,
    `settings/viewMemory.ts`, `settings/graphicsEnv.ts`). Python: `wcad_workers/entities.py` →
    package `entities/` (model, geometry, mapping, text, blocks) and `csv_import.py` → package
    `csv_import/` (values, rows, analyse, importing, jobs); their `__init__` keeps every import
    working as before.
  - **Step 6:** ESLint set up (`eslint.config.js`; dev dependencies eslint, typescript-eslint,
    eslint-plugin-react-hooks, all MIT): unused code is an error; React hook dependencies and
    files over 600 lines are warnings (5 warnings now: `engine.ts` size and 4 effect
    dependencies, left as they are). `pnpm typecheck` now also checks the web app and the API.
    `.\wcad.ps1 lint` added. The repeated "explicit fields" note removed from 4 files; CLAUDE.md
    gained the file-size, comment and checks conventions. Unused imports removed (store-contract,
    tiling test, tile bench).
  - Verified: typecheck (all), 564 unit tests, 40 API integration tests, 191 worker tests
    (without a database), lint, dependency check, web build. e2e not yet run.
  - Not done: shortening the licence header in every file — a legal text, left for the product
    owner to decide.

- 2026-11-29: Source code revision step 4: `apps/web/src/map/engine.ts` split (2,350 → about
  1,340 lines; no behaviour change intended). New `src/map/engine/`: `workingCopy.ts` (records,
  features, approx set, block definitions), `viewLoader.ts` (settle-then-load, cells, coverage),
  `snapper.ts`, `clickTools.ts` (Line and Arc tools), `changePoller.ts`, `texts.ts`, `styles.ts`,
  `features.ts`, `webgl.ts`. `CadEngine` keeps the same public API. Dependency rules now also stop
  `map/rules/` and `data/` from importing `map/engine/`. Verified: typecheck, 564 unit tests, build,
  dependency check, and by hand on the stack (draw, select, Line with endpoint snap and Backspace,
  Arc, Text, reload from cells). The e2e suite is still to run.

- 2026-11-29: Second e2e run (35 passed, 11 failed; workers running again). Fixed:
  - **Saving a text showed "The map is not ready."** and the Text tool's box reported the same
    after a successful save: the engine returns `null` for "saved", and `?? 'The map is not
    ready.'` turned that into an error. Now only a missing map gives that message.
  - **"Import … imported" was replaced at once** by "Project … you can edit." when the map was
    rebuilt for the import's new data; a rebuild of the same project now keeps the message.
  - **Blocks panel stayed on "Loading…"** for a 500-definition, 34,709-reference drawing: the list
    counted references with one sub-query per definition. Now one grouped count per project.
  - Playwright assertions wait up to 15 s (was 5 s): on the loaded stack (workers busy after the
    import tests) single saves and cells took 4–6 s or longer, so drawing tests failed on timing.
    Open: find what slows the API then (see project-status).

- 2026-11-29: First full e2e run (25 passed, 20 failed). Causes found from the traces and by
  reproducing on the stack in the built-in browser:
  - **A just-drawn object could not be clicked, hovered or right-clicked** (only a rectangle
    selected it). The Draw interaction had the editable copy as its `source`; OpenLayers adds the
    drawn feature to it after `drawend`, so an extra feature without an id stayed on top of the
    saved object and the geometry hit test returned it. Draw now has no source; the hit test
    ignores features without an object id (unit test added).
  - **Objects jumped on screen when the status message changed length**: the status bar wrapped
    to several lines, the map shrank and OpenLayers kept the centre. The status bar is now one line
    of fixed height (long messages cut with "…", full text in the tooltip).
  - **Coordinate readout and typed input ignored the CRS axis order**: EPSG:7801 labels "N, E" but
    showed the easting as N, and typed "N,E" was stored as x = N. `formatCoordinate` now shows a
    stored point in the labels' order and `inStorageOrder` converts typed input (geo-core, tests).
  - **Register page**: the password hint was inside the field's label, so its accessible name was
    "Password At least 12 characters"; hints and errors are now outside the label
    (`aria-describedby`).
  - **Test fixes**: sign-out from the project picker, the Geometry viewer test waits for the
    drawing, the text test uses a text large enough to click at the opening zoom, the cells test
    chooses Select after the reload, the snapping test reads E and N in either order.
  - **Not a code fault, open**: imports never left "Checking the file…" (DXF and CSV) — no worker
    claimed the analysis job on the stack.

- 2026-11-29: `.\wcad.ps1 e2e` failed before running any test: the Playwright image's Node 20.18
  has a corepack with out-of-date npm signing keys ("Cannot find matching keyid"). The e2e
  container now installs pnpm 9.12.0 with npm. Also found: the lockfile had `@playwright/test`
  1.62.1 while the image (`v1.48.2-jammy`) carries 1.48.2's browsers, so every test would have
  failed to start a browser; `@playwright/test` is now pinned to exactly 1.48.2 (lockfile updated)
  with a note in `docker-compose.yml` to change both together.

- 2026-11-29: Worker suites pass on the stack in `wcad_test` (236 passed). Follow-ups: the
  kind-code test (`kinds.ts` vs the importer) was always skipped in the container; the workers now
  mount `packages/store-contract` read-only at `/store-contract` (replacing `/test-data`), so it
  runs. ezdxf's pyparsing deprecation warnings are filtered in `pytest.ini`.

- 2026-11-29: Worker test run on the stack (after `migrate`) found a real import bug and test
  problems.
  - **DXF text encoding (import spec §2.9, agreed today):** a text whose bytes did not fit the
    file's code page reached the database as invalid characters and stopped the whole import
    (since text support, 2026-11-28). New `wcad_workers/dxf_text.py`: AutoCAD 2007+ is UTF-8;
    older files use their `$DWGCODEPAGE`, or Windows-1251 when they name none; valid UTF-8 in an
    older file is read as UTF-8; anything else becomes "�" and is counted (`unreadableTexts` in the
    report, shown in the Imports panel). Applied to texts, layer and block names, ATTRIB values,
    attributes, block definitions and the pre-import check.
  - **Test database:** `test-workers` now runs in a fresh `wcad_test` database
    (`python -m wcad_workers.testdb pytest -q`: drop, init.sql, all migrations). Before, the suites
    ran in the development database, emptied its job queue and depended on its migrations.
  - Tests: mixed-SRID comparison fixed in `test_blocks.py`; the queue tests in
    `test_import_reconciliation.py` empty the queue first; fixtures roll back before clean-up.
  - Verified in the sandbox: worker tests without a database (191 passed), the container layout,
    web typecheck and unit tests. The database suites run only on the stack.

- 2026-11-29: `.\wcad.ps1 test-workers` stopped while loading `tests/test_project_import.py`
  (`IndexError` from `Path(__file__).parents[3]`: in the container the file is
  `/app/tests/…`, so there are fewer parent folders). It now uses `conftest.fixture_path`, which
  finds the fixtures in a checkout and at `/fixtures`. No other worker test builds paths that way.

- 2026-11-29: Source code revision, steps 1–3 (agreed today; no behaviour change).
  - **Documents:** project-status.md cut to the current state; this change log split out; a
    "Where to find X" table and a reading order in CLAUDE.md; a short README per app and package.
  - **Web folders:** `src/auth/` keeps only OIDC sign-in; the API client, stores and fetching moved
    to `src/data/`; `snapSettings`/`viewSettings` to `src/settings/`; the DOM-free rules to
    `src/map/rules/`. Tests follow the source layout (`test/map/rules/…`, `test/data/…`).
  - **API:** `app.ts` only signs in, checks rights and wires routes; routes are in `src/routes/`
    (account, projects, members, objects, cells, blocks, gdpr, imports) with a shared
    `RouteContext`.
  - **Shared helpers:** `bboxesIntersect` in geo-core (was three copies); gzip helpers in
    `@wcad/tiling/compress` (was in both the API and the tile service).
  - **Shared test cases** (`csv_cases.json`, `text_cases.json`) moved from
    `apps/workers/tests/data/` to `packages/store-contract/test-data/`; mounted read-only into the
    workers container at `/test-data`.
  - **Dependency rules:** `map/rules` may not import the engine or UI; `data/` may not import the
    map engine or UI.
  - Verified: unit tests (562), API integration (40), worker tests (176), typecheck of packages,
    tiles, web and API, dependency check, web production build.

- 2026-11-28: Block management, phase 1 (`knowledge/block-management-spec.md`, agreed today).
  - Migration 011: exact definitions, ATTDEF defaults (Owners only), reference placement with
    Z scale, ATTRIB values (Owners only); block placement moved out of the attribute JSON; older
    definitions kept and marked incomplete.
  - Import: exact definitions (curves, texts, layer, colour, line type, Z), ATTDEF/ATTRIB, blocks
    inside blocks reported (pre-import check and report), MINSERT expanded.
  - Tiles: block references as a hollow diamond. Editable copy: references drawn from their
    definitions (texts included); the "keep tiles where blocks are" exception removed.
  - Blocks side panel (top bar **Blocks**); Properties: Block section and Block attributes (Owners).
  - Verified: worker tests (176), unit tests (559), API integration (40, incl. Owner-only ATTRIB and
    the application role denied the Owner-only columns), tile query on PostGIS, engine drawing in a
    browser page (found and fixed a repeated request for a missing definition). Not yet run:
    Playwright `e2e/blocks.spec.ts`; import of `attributes-1m.dxf` and its timings.

- 2026-11-28: Text support, first step (`knowledge/text-spec.md`, agreed today; at most 100
  characters per saved text; never in tiles).
  - Migration 010: `elements.text`; texts imported earlier are moved out of the attributes.
  - Import: TEXT (alignment point, height, rotation, width factor, alignment) and MTEXT (plain
    text with line breaks; report counts texts that lost formatting); transformation turns and
    scales texts with the grid.
  - Drawing: own canvas layer, size in drawing units, hidden under 4 px; click on the text's box
    selects it. Text tool (toolbar and `TEXT` command) with an input box; Properties has a Text
    section (content, height, rotation, alignment).
  - Verified: worker tests (173, incl. 11 new), unit tests (557), API integration (38, incl. text
    rules, Geometry-viewer access, migration). Playwright `e2e/text.spec.ts` not run yet; the drawn
    result was not seen in a browser yet (the preview could not be captured).
  - Test harness note: in the sandbox the API integration suites run on PGlite through a pg shim;
    one access test (connection reset between users) cannot run on that single-session shim.

- 2026-11-27: Faster client, less server load (performance spec §5, steps 0–8, agreed today).
  - **Measuring:** `Server-Timing` phases in tiles. The fps readout's tooltip shows the slowest
    frames and the requests (started, cancelled, from a local cache, not needed).
  - **Loading:** the editable copy loads 0.5 s after the view settles; stale loads are cancelled;
    during a zoom only the final level's tiles are queued.
  - **Cells:** `GET /api/projects/:id/cells/z/x/y?v&e`, cached gzip in Valkey and in the browser,
    simplified geometry when zoomed out, exact before select/snap. Tiles inside loaded cells are
    not requested (except where block references are). Cells kept in IndexedDB between sessions
    and deleted on sign-out.
  - **Tiles:** dense points merged to one per 2 px; gzip for tiles, cells and JSON over 2 KB.
  - **WebGL** for the editable copy, View menu switch, automatic fallback: in my test environment
    WebGL drew nothing (even a minimal OpenLayers example), and the fallback switched to canvas as
    designed. WebGL drawing itself is not yet seen working; check on the stack, then on an Android
    tablet (touch devices default to canvas until then).
  - Verified: unit tests (543), API integration (36, incl. cells: cache hit, LOD, epoch, version,
    rights), tile service, tile query on PostGIS (points merged: 5,000 → 625 at 200 m/px), the
    engine in a browser page (cells load, too-many fallback, renderer switch). New Playwright spec
    `e2e/cells.spec.ts` not run yet. No speed numbers measured yet — to be reported from the stack.

- 2026-11-27: Imported points disappeared when zoomed out ("tiles only", e.g. after Zoom to data).
  - Cause: the tile query drops features smaller than 4 px by their diagonal; a point's diagonal is
    0, so points were never in any tile — DXF points too. They showed only in the editable copy.
  - Fix: points have their own branch in the tile query (no size cull, fixed 2 px dot, evenly
    thinned above the per-layer cap of 20,000 per tile). `TILE_RENDER_VERSION` 2 in tile keys and
    addresses, so tiles cached without points are not reused.
  - Not changed: DXF TEXT is still not drawn in tiles (Phase 4/5 styling).

- 2026-11-27: CSV / TXT point import (import spec §8, agreed today).
  - **One Import button** (top bar, and Project ▸ Import…) with a format chooser: DXF (unchanged),
    CSV/TXT points; LandXML and GIS formats shown as coming later.
  - **Wizard:** file and format (separator, qualifier, encoding, decimal mark, header, empty rows —
    detected, live preview), column roles (X/Y/Z, Point ID, Description, Attribute, Skip; Swap X↔Y
    with a hint when the sample fits the CRS only swapped), source CRS (registry or any EPSG code),
    target layer, duplicates (same position within a tolerance: keep all / keep first / skip all),
    invalid rows (skip and report / reject the file), then a full server check with a downloadable
    error report before the import.
  - Migration 009 (`imports.format`, `app_analyse_import`, CSV start, `csv-import` in the one-import
    rule); jobs `csv-analyse` and `csv-import` (`apps/workers/wcad_workers/csv_import.py`).
  - Verified: worker unit tests (58), web tests (53 new), API integration (2 new), and both jobs end
    to end against PostGIS (PGlite): counts, reasons, error report, PROJ-exact transform, Cyrillic
    attributes, Z, new layer, files deleted. The wizard itself has a Playwright spec
    (`e2e/import.spec.ts`) not yet run against the stack.

- 2026-11-26: After undoing an import, grey non-editable outlines of the removed objects stayed.
  - Cause 1: after a bulk change the tile service evicted affected detailed tiles one by one, up
    to a 200,000-tile cap, so most stale tiles survived in Valkey.
  - Cause 2: zoomed-out tiles were served stale-while-revalidate, and the browser cached that
    stale tile as immutable under the new `?v=`.
  - Fix: migration 008 adds `projects.tile_epoch`, bumped on every import, cancel and undo, and
    part of every tile cache key — a bulk change starts a fresh key space. Tiles still being
    rebuilt are not marked immutable.
  - Follow-up (2026-11-27): outlines could still linger. The tile service's 60 s project cache
    could serve the previous epoch to a client that already had the new `?v=`, and the browser kept
    that tile. Now a newer `?v=` forces a re-read, and addresses carry `&e=<tile_epoch>`.
  - Known limitation: during an undo the editable objects disappear batch by batch, but the grey
    backdrop changes only when the whole undo finishes (one bulk change). For 1M objects that is
    minutes.

- 2026-11-26: `GET /projects/:id` returned 500 after `docker compose up --force-recreate`: the
  API was new but migration 007 had not run, because migrations ran only in `wcad.ps1 up`.
  - Fix for the user: `.\wcad.ps1 migrate`.
  - Prevention: workers now apply pending migrations on every start, under an advisory lock.

- 2026-11-26: Zoom to data (selection spec §4.3, agreed today).
  - **The fit:** all of the project's objects with a 3 % margin, never stretched; a single point
    is shown at about 1:500. Available from the toolbar, the Home key and `ZE` / `ZOOM EXTENTS`.
  - **Opening a project:** fits the data the first time; later, the view last used is restored
    per project and browser.
  - **After your own import:** the view fits that import's objects. A colleague's import never
    moves the view.
  - **Imports panel:** a "Zoom to" link per import.
  - **Server:** migration 007 adds `projects.data_extent`, kept by saves and recomputed after
    imports and undos.
  - **Verified:** unit tests 468/468 (including a property test that both corners always land
    inside the window); API integration 33/33; PGlite worker run (extent after import, and shrunk
    after undo).
  - **Needs** `docker compose up -d --build --force-recreate` for migration 007 and the API change.

- 2026-11-26: Upload fixed for the user's Brave, where 8 MB request bodies stalled while small
  ones passed (`received: []`; an 824 KB part arrived).
  - **Protocol:** parts are now addressed by byte offset (`PUT …/parts?offset=N`) and may differ
    in size; `complete` joins them, tolerating overlaps.
  - **Browser:** XHR with live progress; parts start at 1 MB, grow to 8 MB while fast, and halve
    down to 256 KB after 60 s without progress; a clear error if even the smallest parts stall.
  - **Display:** correct speed (5 s window, "measuring…" until known), time left from it,
    elapsed time, "0 B" for zero (it showed "1 KB" and "804 MB/s").
  - **Verified:** unit tests 460/460; API integration 32/32 (parts of changing size, overlaps,
    gaps, limits).
  - **Found:** the API container does not reload code (`node --watch` misses Windows file
    changes), so `docker compose restart api` is needed after API changes.
  - **Not yet confirmed in the user's Brave.**

- 2026-11-25: Register page: the user's Brave closed when typing a name that matched a saved
  autofill entry ("Dobr…"). The page now avoids triggering it:
  - name, email and organisation have no browser autofill (an unrecognised `autocomplete` value
    plus the LastPass, 1Password, Bitwarden and Dashlane opt-out attributes); the form itself
    says `autocomplete="off"`;
  - passwords keep `new-password`;
  - the card no longer uses `backdrop-filter: blur`.
  - Not reproducible in the built-in Chromium; to be confirmed in the user's Brave.

- 2026-11-24: Uploaded import files are deleted as soon as the import succeeded or was cancelled.
  - Failed imports keep the file 5 days for a retry; never-completed uploads are deleted after
    4 hours. The setting is `IMPORT_DELETE_FILE_ON_SUCCESS` (default true).
  - Migration 006 adds `app_release_import_file`. The file is removed first and then recorded,
    so a failed delete is retried by the hourly clean-up.
  - **Verified:** API integration 32/32, worker tests, and the PGlite end-to-end run (file and
    `file_path` gone after success; undo still works without the file).

- 2026-11-24: Import into the current project (`knowledge/import-into-project-spec.md`, agreed today).
  - **Database:** migration 005 adds `uploads`, `imports`, `elements.import_id`, definer
    functions and the one-import-per-project claim rule.
  - **API:** resumable chunked upload with per-chunk SHA-256; imports list, start, cancel,
    undo preview and undo; hourly file retention (5 days / 4 hours, configurable); project
    delete removes its uploads.
  - **Workers:**
    - `dxf-analyse`: fast group-code scan with a layer plan;
    - `dxf-import`: `import_id`, layers merged by name, attributes on/off, PROJ reprojection
      with the 1 mm curve rule, existing block names kept as "NAME [import N]", cancel between
      batches;
    - `import-undo`: batched soft delete, optionally keeping edited objects.
  - **Tiles:** `/admin/after-change`; cache keys tagged with the grid, so a grown extent never
    serves tiles from the old grid.
  - **Web:** Project ▸ Import into this project… (or drop a DXF on the map), the 4-step dialog,
    the top-bar progress chip, Project ▸ Imports… with report, cancel and undo; the map rebuilds,
    keeping the view, when the extent or tile version changed.
  - **Verified in the sandbox:**
    - unit tests 454/454; worker tests 81;
    - API integration 31/31 on PGlite PostGIS (6 new import cases);
    - a full worker run against PGlite: analyse → import 32635→7801 (vertex identical to
      pyproj, 30 objects with attributes, 2 layers merged, 2 new) → undo keeping 1 edited object.
    - The COPY path itself is not covered (pglite has no COPY); `test-workers` on Docker covers it.
  - **Playwright** `import.spec.ts` was written but not run here.

- 2026-11-23: DXF attributes.
  - **Importer:** reads each entity's XDATA under application `WCAD`: group 1000 strings that join
    into one JSON object, stored as the object's attributes. Unreadable attributes are counted and
    skipped; the geometry is still imported.
  - **Fixture generator:** `--attributes 40` writes 40 synthetic fields per object (no real personal
    data). `fixtures/attributes-1m.dxf` is the 1M-object version, 1.17 GB; ezdxf audits it clean
    and the importer's mapping reads all 1M with 40 attributes each.
  - **Licence headers:** fixed in `tools/fixtures/*.ts`, which still had the old AGPL header.

- 2026-11-23: Performance round (`knowledge/performance-and-sync-spec.md`, items B and H–P).
  - **B:** one transaction per request; BEGIN and the identity in one round trip; rights cached 30 s.
  - **H, P:** the working copy covers the view plus a ring. Panning inside it is free and only
    new areas are fetched. Above 20,000 objects the map shows tiles only. Own saves no longer
    reload the view.
  - **I, G:** binary transfer, decoded in a Web Worker.
  - **J:** snapping from the local index, no network.
  - **K:** `space_key` and CLUSTER after import (`wcad.ps1 optimize`).
  - **L:** zoomed-out tiles prepared in the background (`wcad.ps1 prepare-tiles`).
  - **M:** versioned, immutable tile addresses.
  - **N:** replica support, transaction-local identity everywhere.
  - **O:** change log (migration 004) with a 30 s change check.
  - **Measuring:** `Server-Timing` headers and status-bar load / api p95.
  - **Also removed** the project-wide COUNT(*) that ran on every pan.
  - **Verified in the sandbox** on PostGIS 3.6 compiled to WASM (PGlite):
    - all migrations apply;
    - API integration 25/25, RLS 19/19, tile access 4/4;
    - store conformance 18/20 (the 2 MVT cases need protobuf, missing from the WASM build);
    - unit tests 443/443.
  - **Speed not yet measured on the real stack.**

- 2026-11-20: Fixed the grey "ghost line" under drawn arcs. The Arc tool stored only its two
  endpoints as the path (the Circle tool stored one point), so tiles drew the chord. The store now
  tessellates circles and arcs from `params` (`displayCoords`, tolerance 0.01 = importer).
  Migration 003 repairs existing drawn curves; run `flush-tiles` once. Tiles now use
  `private, no-cache` + ETag, so reloads never show stale shapes (was `max-age=300`).
  Added `knowledge/system-architecture.md`.

- 2026-11-19: Browser now reaches the API and tiles same-origin through the Vite proxy
  (`/api` → api:3000, `/tile-service` → tiles:3001) after /register failed with "Can't reach the
  wCAD server" on cross-port calls. API rate limits use the last X-Forwarded-For hop when
  `TRUST_PROXY=1`. Production needs the same paths on its reverse proxy. Fixed "Sign-in response
  did not match the request" (StrictMode ran the callback twice; it is now idempotent).
  Registration requires first and family name (Keycloak otherwise asks for it at first sign-in).
  The OIDC token call also goes same-origin (`/idp` → keycloak:8080, `VITE_OIDC_TOKEN_URL`);
  sign-in/out redirects still go to Keycloak directly. Removed the `keycloak-db-init` container
  (`up` hung on it); the PostGIS health check now creates the `keycloak` database.

- 2026-11-02: Select read-only + highlight; drag-rectangle selection (window/crossing);
  Shift/Ctrl; Pan tool; right-click object menu in every tool; view menu with saved settings;
  Del key; snap markers hidden. Fixed "N tile errors" + vanishing drawing when zoomed out
  (client grid lacked an extent; server now returns 404 for out-of-pyramid tiles).
- 2026-11-13: Snapping per snapping-spec.md (own interaction replacing OpenLayers Snap; candidates
  fetched around the cursor instead of the screen centre). Fixed: right-click in a drawing tool
  added a vertex instead of opening the menu (Draw now accepts the left button only).
- 2026-11-17: Snapping v2 — six modes, Snap menu, per-mode markers, geometry cache from exact
  records (queryBBox) instead of vertex-only candidates; Perpendicular uses the sketch's last placed
  vertex. Fixed: Esc closing the Snap menu also switched a drawing tool back to Select. Open
  question raised with the product owner: strict priority makes an Intersection within 10 px of a
  segment Midpoint unreachable without zooming in.
- 2026-11-18: Line tool (chained independent 2-point Lines, Backspace undo, Enter/Esc/right-click
  end, snapping incl. Perpendicular from the chain start, no double-click zoom). Next from the
  product owner: Line drawing modes and geometric construction operations.
- 2026-11-18: Unified in-progress drawing style (option B) for Point, Line, Polyline, Polygon,
  Circle and Arc, replacing OpenLayers' default sketch style and the old gold dashed sketch.
- 2026-11-19: Landing page (dark, CAD/GIS motifs) and separate Register page; the CAD app moved to
  `/app` and is loaded lazily. E2E specs now open `/app`; new `e2e/landing.spec.ts`.
- 2026-11-19: Authentication and project rights (access-control spec, all 8 plan steps): Keycloak,
  RLS + attribute column protection, API (projects, members, objects, registration, GDPR), private
  tiles, sign-in/picker/members UI. 41 database-level authz tests + 130 web unit tests pass in the
  sandbox; PostGIS integration and e2e still to run on the user's machine.
- 2026-11-19: Licence changed from AGPL-3.0 to **proprietary, all rights reserved, Geosoftware Ltd.**
  (product owner's decision: hosted SaaS, free now, paid subscription later; code never shared, so
  the switch is clean). New `LICENSE`, headers in all source files, `"license": "UNLICENSED"` in
  every package, landing footer "© 2026 Geosoftware Ltd.", THIRD-PARTY-LICENSES.md reworded (no
  AGPL/SSPL ever). Still needed (lawyer): Terms of Service, Privacy Notice, IP assignment to the
  company, and a third-party notices page for browser-shipped libraries.

## Before 2026-11-19: Phase 3 import pipeline (done)

- PostgreSQL job queue (`SELECT … FOR UPDATE SKIP LOCKED`, heartbeat reclaim, checkpoint in the same
  transaction as the rows).
- Streaming DXF import (ezdxf `iterdxf`), entity mapping, exact reconciliation
  (entities in file = written + unsupported + failed), resume from checkpoint.
- Douglas–Peucker LOD bit-identical between TypeScript and Python.
- Invalid polygons demoted to their exterior ring and tagged `degraded`.
- Block instancing (P5): definitions stored once, inserts as id + affine transform, expanded with
  `ST_Affine` at tile time. Block loading batched (50,000 definitions in ~51 round trips).
- Schema migrations (`docker/postgis/migrations`, `python -m wcad_workers.migrate`).
- Memory profiling and budgets in `.\wcad.ps1 import-bench`.
