# Project status and handoff

Read this at the start of a session to pick up where the last one stopped. Update it at the end of
any session that changes status, decisions or open items.

Last updated: 2026-11-19 (authentication).

---

## Phases

| Phase | Status |
|---|---|
| 0 Foundations (repo, Docker, CI) | Done |
| 1 Core geometry, store contract, in-memory store, demo UI | Done |
| 2 PostGIS store, MVT tile service, backdrop layer, budgets | Done. Deferred to Phase 9: visual regression baselines, 1 mm-zoom jitter test, k6 500-VU load test |
| 3 Import pipeline | **In progress** (see below) |
| 4 Editing (exact-geometry API, promote backdrop objects, edit tool) | Not started. Some UI groundwork done: tools, selection, menus |
| 5–9 Properties/metadata, local mode (SQLite-WASM/OPFS), multi-user, export, hardening | Not started. `apps/api` is still a placeholder |

### Phase 3 — done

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

### Phase 3 — open

- **10M `import-bench` result was never reported back.** Budgets: < 15 min, peak < 2 GB, flat
  memory, exact reconciliation. Then `.\wcad.ps1 flush-tiles` + `.\wcad.ps1 bench` on the
  imported (instanced) data. If low-zoom tiles are slow, consider a partial index on instanced rows
  `(project_id, layer_id, bbox_diag DESC) WHERE block_id IS NOT NULL` — only after measuring.
- Chaos tests: kill the worker at 20/50/80 % and compare with an uninterrupted import.
- Remaining formats: LandXML, GDAL/OGR (GeoPackage, Shapefile, GeoJSON, KML). Done since: resumable
  upload with checksum, tile preparation, CRS choice on import, CSV/TXT points (2026-11-27).

## Web client (apps/web) — current behaviour

- **Pages:** `/` landing, `/register` registration (creates the Keycloak account through the API),
  `/app` the application behind Keycloak sign-in, then project picker → project.
- **Authentication and rights:** see [access-control-spec.md](access-control-spec.md) (implemented
  2026-11-19). Keycloak (`docker/keycloak/`), migration `002_access_control.sql` (users,
  project_members, audit_log, RLS, attribute column hidden from `wcad_app`), `packages/access`,
  real API in `apps/api`, private tiles, RemoteStore in the web app (drawings are saved on the
  server now), members screen, read-only modes.
- Toolbar: **Pan** (default), **Select**, Point, **Line**, Polyline, Polygon, Circle, Arc (3 pt).
- Line tool: see [line-tool-spec.md](line-tool-spec.md) (implemented, awaiting review). AutoCAD-style
  chain; each segment is an independent 2-vertex `line` object. Rules in `src/map/lineChain.ts`.
  Note: the Polyline tool's internal id is now `polyline` (it was `line`).
- Selection, right-click menus and keyboard: see [selection-spec.md](selection-spec.md) (agreed spec,
  implemented). Rules in `src/map/selection.ts`, tool rules in `src/map/toolRules.ts`, map wiring in
  `src/map/engine.ts`.
- Snapping while drawing: see [snapping-spec.md](snapping-spec.md) v2 (agreed, implemented). Modes
  Endpoint, Midpoint, Centre, Intersection, Perpendicular, Nearest (strict priority in that order),
  one marker per mode, **Snap ▾** toolbar menu with checkboxes, remembered per browser; F3 toggles,
  Alt suspends. Engine in `src/map/snapping.ts`, menu in `src/components/SnapMenu.tsx`.
- In-progress drawing style: see [drawing-style-spec.md](drawing-style-spec.md) (option B "white
  construction", agreed, implemented) — one style for all six drawing tools, follows the background.
- View menu (right-click empty space): Basemap, Dark/Light background, Performance readout;
  saved per browser (`src/viewSettings.ts`).
- Backdrop tile grid is bounded by the pyramid extent (`src/map/tileGrid.ts`). Tile failures are
  logged to the browser console and the last one shows on hover over "N tile errors".

## Known limitations

- Authentication is new and **has not yet run end to end on a real stack**: the database rules,
  API and tile access were tested against plain PostgreSQL in the sandbox (shim schema, no PostGIS);
  the full run needs `.\wcad.ps1 up`, `.\wcad.ps1 test-integration` and `.\wcad.ps1 e2e`.
- Projects created before authentication (seed/import) have no members; a `wcad-admin` user must
  add an Owner. `import`/`seed` do not assign an owner yet.
- Only drawn (working-set) objects are selectable; imported backdrop objects need Phase 4.
- Block references (DXF INSERT) are drawn with their block's shape only in the grey backdrop
  tiles; in the working copy they are just an insertion point. So they look grey and cannot be
  selected (a 1M-object test file has ~350k of them). Drawing and editing them is Phase 4.
- The browser e2e specs (`apps/web/e2e/tools.spec.ts`) have not been run as a suite yet (the
  snapping flows were verified by hand in the built-in browser against the running stack):
  `docker compose --profile tools run --rm e2e pnpm --filter @wcad/web exec playwright test tools.spec.ts`
- PostGIS logs "checkpoints are occurring too frequently" during large imports; raising
  `max_wal_size` would fix it (not done).
- `.pnpm-store/` was staged in git by mistake; it is now ignored. If still staged, unstage it:
  `git rm -r -q --cached .pnpm-store`.

## Recent session log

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
