# Performance at scale and background sync — specification

Status: **agreed with the product owner** — items B, H–P on 2026-11-23, Q–Y on 2026-11-27, Z1–Z6
on 2026-12-01 (after an experiment, §6); all implemented. Z1–Z2 replace the tiles and the 20,000
limit in the browser: where an older item says otherwise, §6 wins. Offline sync (§3) is agreed in
principle and not implemented yet. 100M-object tests are not run; a 20–30M dummy import file may be
prepared later.

Code: `apps/web/src/map/engine/{viewLoader,workingCopy,changePoller}.ts`,
`apps/web/src/map/rules/{cellPlan,loadRules,workingSetPlan}.ts`, `apps/web/src/data/`,
`apps/api/src/routes/{cells,objects}.ts`, `apps/tiles/src`, `packages/store-postgis/src/tileQuery.ts`.
Round 4 (§6): `apps/web/src/experiment.ts` (switches), `apps/web/src/data/cellPrep/`,
`apps/web/wasm/cellprep/` (Rust), `apps/web/src/map/engine/drawOnce.ts`,
`apps/web/src/components/DrawingOverlay.tsx`, `ElementEncoder` in `store-contract/src/wireFormat.ts`,
`PostgresStore.cellStream`, `gzipChunks` in `tiling/src/compress.ts`.
Tests: `apps/web/test/data/cellPrep.test.ts`, `apps/web/test/map/drawOnce.test.ts`,
`store-contract/test/wireFormat.test.ts`, `tiling/test/compress.test.ts`.

Measured numbers go in `knowledge/changelog.md`. Never report an unmeasured budget as passing.

---

## 1. Measuring

- Every API and tile response carries a `Server-Timing` header with two values: `db` (time spent in the database) and `total` (time spent in the service). Tile responses also say whether the tile came from cache.
- The status bar shows, next to the existing fps and tile figures:
  - the last working-copy load: objects, size, total time and the server's share;
  - the 95th-percentile time of API calls.
- The same numbers are in the browser console when F12 is open.

## 2. Round 2 — items B, H–P (2026-11-23)

### B — fewer database round trips
- **One transaction per request.** The rights check and the data query share one transaction, and setting the user's identity costs no extra round trip.
- **Transaction-local identity everywhere.** Saves included, the identity settings never outlive a transaction. This is a prerequisite for a connection pooler (N).
- **Rights cached briefly.** Each user's project rights are remembered for 30 seconds per API instance. The database still enforces rights on every query, so the cache only shortens the friendly 403/404 check.

### H — editing zoom threshold
- Exact objects (the working copy) are loaded only when the area holds at most **20,000 objects** (`WORKING_SET_LIMIT`).
- Above that, the map shows tiles only. The status bar says *"Zoom in to select, snap or edit (more than 20,000 objects in view)"*.
- At that zoom, Select finds nothing and snapping is inactive. Drawing still works, without snapping.
- The server checks the limit with a bounded count that stops at 20,001, so the cost never grows with project size.
- **Since 2026-12-01 not applied to cells** (Z2): the browser loads every object at every zoom. The limit still applies to the area-based `working-set` request.

### P — prefetch ring (also covers C)
- The working copy covers the view **plus half a view on every side**.
- Panning and zooming inside that area cost no requests.
- When the view leaves the area, only objects in the new area that were **not** in the old one are requested. Objects that are now far away are dropped.
- If the larger area exceeds the limit, just the view is loaded. If even the view exceeds it, the map shows tiles only (H).
- Since Z2 the budget no longer stops the ring: every cell of the view and the ring loads.
- **Own edits are applied locally.** After a successful save, the object is added to or removed from the working copy straight away, with the id and version the server returned. The view is no longer reloaded.

### I + G — binary transfer, decoded off the main thread
- The working copy is transferred in a compact binary format (`application/vnd.wcad.elements`, version 1, little-endian), not JSON.
- A Web Worker downloads and decodes it, so the main thread only builds map features.
- Circles and arcs travel as their definition (centre, radius, angles) plus their endpoints, never as their full outline (G).
- JSON stays available for tools and tests.

### J — local spatial index (also covers D)
- Snapping searches the working copy's own spatial index (the OpenLayers source index) around the cursor. It makes **no network request**.
- Snapping meets the architecture budget: under 16 ms, zero network.

### K — storage in map order
- Every object gets a `space_key`: a Morton (Z-order) code of the centre of its bounding box, at 1 cm cells. Objects close on the map get close keys.
- Each project partition is indexed on it, and the rows are physically re-ordered by it:
  - automatically after an import, since the project isn't in use yet;
  - on demand with `.\wcad.ps1 optimize -Project <id>`, which locks that project's objects while it runs.
- An area search then reads a few neighbouring disk pages instead of pages scattered across the disk.
- Splitting a single project into several partitions ("spatial blocks") is **deferred**. Map order gives most of the benefit at 10–30M objects, and splitting needs data migration.

### L — zoomed-out tiles are prepared, not built on request
- After an import, and on demand, the tile service builds every tile from zoom 0 up to the level where the project needs at most **1,024 tiles** (`WARM_MAX_TILES`).
- These levels are served **stale-while-revalidate**. After an edit, the old tile is served at once and a fresh one is built in the background. A viewer never waits for a zoomed-out tile to be generated.
- Preparation runs under a service identity in the database, which may read geometry (never attributes) of every project. It is triggered only by the workers or an administrator, through an internal endpoint protected by a shared secret.

### M — tiles cached in the browser with a version
- The project has an edit counter (`edit_seq`, see O). Tile addresses include the counter value at the time the project was opened (`?v=`).
- Tiles are sent with `cache-control: private, max-age=31536000, immutable`. Reopening a project in which nothing has changed costs **zero** tile requests.
- After edits, the next open uses a new counter value. The tiles are then fetched again, mostly from the server cache, which already rebuilt only the changed tiles.
- Per-area versions, where only changed areas get new addresses, are a later refinement.

### N — read copies and connection pooling
- **Read-only copy.** The API and the tile service read from a read-only database copy when `DATABASE_URL_REPLICA` is set; saves always go to the primary. Right after your own save, the working copy already holds your change (P), so a copy that is a moment behind doesn't show stale data to the editor.
- **Connection pooling.** Every database identity setting is transaction-local (B), so the services can sit behind a transaction-pooling connection pooler (PgBouncer).
- **Production setup.** The replica and the pooler themselves are deployment configuration: see `knowledge/system-architecture.md` §7.

### O — change log split by time
- Every saved change gets a per-project sequence number. It is recorded in `element_changes` with: project, sequence, element, operation (create, update or delete), its bounding box and the time.
- The table is partitioned by month. Compaction drops whole months older than `CHANGE_RETENTION_DAYS` (default 30), which is cheap.
- `GET /projects/:id/changes?since=N&bbox=` returns the changes after N inside an area. A client whose N is older than what's retained is told to reload instead.
- The web client asks for changes every 30 seconds while the tab is visible, and applies colleagues' edits inside its loaded area. With sync (§3), this check moves into the sync call.

## 3. Local-first editing and offline sync (agreed, next round)

Decisions:

| Question | Decision |
|---|---|
| Conflicts | **The server wins.** Changes to objects nobody else touched are saved. Conflicting changes are not applied; the user gets a list and can re-apply theirs or keep the server version. |
| Where unsent changes live | **Only while the tab is open**, in memory. Closing or reloading the tab with unsent changes asks for confirmation first. |
| After 10 minutes without the server | A "Connection to the server lost" message and a **Send changes now** button. Editing continues and changes keep queueing. Automatic retries continue every minute. |
| Timing while online | Changes are sent **at once, in the background**, combined within about 1 second. Only the outbox is sent, never the whole project. |
| Confirmation | Each change leaves the outbox only once the server confirms it. A successful send after an outage shows "N changes saved to the server". |
| Duplicate protection | Every batch has an id. The server remembers recent batch ids for 10 minutes (in Valkey), so a resent batch is never applied twice. |

What still needs a connection:
- opening areas you haven't loaded yet;
- attributes of objects you haven't opened before;
- creating projects, managing members, imports, and signing in again.

## 4. Limits and budgets

| Name | Value |
|---|---|
| `WORKING_SET_LIMIT` | 20,000 objects (area `working-set` only; cells have none since Z2) |
| Prefetch margin | half a view on each side |
| Settle delay before loading | 0.5 s |
| Cell size | one zoom level coarser than the view (≈ 1,024 px) |
| Server cell cache | 10 minutes (Valkey) |
| `WARM_MAX_TILES` | 1,024 tiles per prepared zoom level |
| Rights cache | 30 s |
| Change poll | 30 s while visible |
| `CHANGE_RETENTION_DAYS` | 30 |
| Cell build batch (Z5) | 20,000 rows per cursor fetch, 1 MB encoder pieces |
| Cells built at once per API instance (Z5) | 2 |
| Draw-once dialog gives up waiting (Z4) | 120 s |

The architecture budgets (`docs/CAD-GIS-Web-App-Architecture.md` §1) are unchanged.

## 5. Round 3 — faster client, less server load (agreed 2026-11-27)

Agreed with the product owner after the review of 2026-11-27 (steps 0–8, in this order).

### Q — measure first (step 0)
- Tiles and API report their phases in `Server-Timing` (cache lookup, database, encoding, compression).
- The status bar's details count requests started, cancelled and served from a cache, and the slowest frames (p95 frame time).
- Numbers are reported from the product owner's stack; nothing is claimed as measured until then.

### R — load after the view settles; cancel stale loads (step 1)
- The editable copy loads only after the view has been still for **0.5 s**. A load still running when the view moves again is cancelled.
- Tiles: during a zoom (wheel or pinch) no new tile is requested until the zoom ends, so in-between zoom levels are skipped; the tiles already loaded are shown scaled meanwhile. Pans load tiles at once (otherwise the screen would be blank while dragging); OpenLayers already drops tiles no longer in view from its queue.

### S — the editable copy in fixed grid cells (step 2)
- Cells are tiles of the project's tile pyramid, one zoom level coarser than the view (a cell is about 1,024 screen pixels wide). A view needs the cells under it plus a ring of half a view around it.
- `GET /api/projects/:id/cells/:z/:x/:y?v=<edit counter>&e=<tile epoch>` returns every object touching the cell, in the binary format. A cell with more than `WORKING_SET_LIMIT` objects answers "too many" (and nothing else).
- `v` is the client's edit counter when it asks. The answer is at least that new; the client then applies changes after `v` through the change check, as today. The server caches cells in Valkey (10 minutes) under project, epoch, cell, level of detail and `v`, so users with the same counter share them. The browser keeps them under their address.
- Rights: a cell holds geometry only (no attributes) and is the same for everyone allowed to see the project's geometry; every request is still checked. If per-layer rights come later, the cache key must include them.
- Budget: at most `WORKING_SET_LIMIT` objects are held. View cells load first, ring cells while the budget allows. When the view's own cells hold too many, the map stays on tiles only, as today. **Replaced by Z2:** no budget; cells are built in a stream (Z5).

### T — no detailed tiles where cells are loaded (step 3)
*Without effect since Z1 (no tiles in the browser); kept for when tiles return.*
- A tile lying completely inside loaded cells is not requested: the editable copy already draws everything there.
- Block references count too: the editable copy draws their shape (block-management spec §4).

### U — simplified geometry when zoomed out, exact on demand (step 4)
- A cell carries the stored simplified geometry (`geom_lod1..3`) when its error is under half a screen pixel at that zoom, otherwise exact geometry. Arcs and circles always travel as their exact definition.
- Exact geometry is fetched automatically, before it is used, for: selecting, snapping (objects near the cursor), editing, measuring and Properties. The coordinate readout and every saved coordinate are always exact.

### V — keep cells between sessions (step 5)
- Loaded cells are stored in the browser (IndexedDB) per user, project and tile epoch. On reopen they are drawn at once, then only changes since they were stored are fetched; if too much changed (or an import happened), the cell is fetched again.
- Stored cells are deleted on sign-out and when the user's access to a project ends (the server then refuses the delta).
- Cells prepared in the worker (Z3) are **not** stored: storing would build every object's coordinates. Cells stored before are still used.

### W — dense points merged (step 6)
- In tiles, points closer than 2 pixels at that zoom are drawn as one dot. Nothing is merged in the editable copy.

### X — compression (step 7)
- Checked 2026-11-27: neither the API nor the tile service compressed responses.
- Tiles and cells are stored compressed (gzip) in the caches, so each is compressed once; other API answers over 2 KB are compressed when sent.

### Y — graphics card drawing (step 8)
- The editable copy is drawn with WebGL where available, with automatic fallback to the 2D canvas, and a setting to switch it off. Checked on an Android tablet before it is the default there.
- The "WebGL drew nothing" check (4 s) starts only once OpenLayers has finished building its buffers, and asks "is any object in view?" without listing them (a million-object list per frame was itself costly).

## 6. Round 4 — no tiles, every object editable (agreed 2026-12-01)

Started 2026-11-29 as an experiment to find where drawing lost its responsiveness: remove the tiles
and draw only the editable copy, at every zoom. The product owner accepted it on 2026-12-01 after
a 1,000,000-object project loaded and drew without problems in Chrome. Z3–Z6 were added during the
experiment to make that possible. The code still carries the experiment's switches and "EXPERIMENT"
notes (`apps/web/src/experiment.ts`, `apps/api/src/routes/cells.ts`); tidying them is an open item.

### Z1 — no tiles in the browser
- The grey backdrop and the OpenStreetMap basemap are not created; the map shows only the editable copy (the blue objects), at every zoom.
- Why: one representation instead of two (tiles plus editable objects, with masks between them), no tile requests, and every visible object can be selected and snapped to.
- Switch: `EXPERIMENT_NO_TILES` (`apps/web/src/experiment.ts`). The tile service, its caches and the tile preparation after imports still run; the browser just never asks for tiles.

### Z2 — no object limit
- The 20,000-object limit (H) is not applied to cells: in the browser (`viewLoader.ts`) and on the server (`CELL_LIMIT` 50,000,000 behind `EXPERIMENT_NO_LIMIT`, `routes/cells.ts`). "Zoom in to select, snap or edit" no longer appears.
- Cell addresses carry `&x=all` and the server cache key `:all`, so cells kept earlier as "too many" are never reused.
- Consequence: zoomed out, the browser holds the whole project. Estimate (not measured): about 1.2–1.8 KB of browser memory per object, mostly OpenLayers' own per-feature cost — 1.2–1.8 GB for 1M objects, against Chrome's ~4 GB per tab; 100–250 bytes per object to download before gzip.
- Attributes are never part of cells; Properties fetches one object's attributes when opened. Anything over the attributes of all objects (search, filters, colouring by value) must run in the database, never by loading attributes into the browser (30 key–value pairs for 1M objects would be 3–6 GB there).

### Z3 — cells prepared in the worker, in Rust (WebAssembly)
- The cell worker turns a downloaded cell (WCE1) into flat typed arrays (format WCP1, `data/cellPrep/format.ts`): kinds, versions, boxes, exact coordinates, **display coordinates** (arcs tessellated for the current zoom, circles as rings when WebGL draws), params and strings. The arrays move to the page without copying (transfer); the page builds features straight from them, and builds an object's exact coordinates only when something reads them (snapping, editing, Properties).
- Why: before, every object was decoded into a record, copied from the worker to the page (structured clone of hundreds of thousands of objects) and turned into a feature there.
- Two implementations writing the same bytes: Rust `apps/web/wasm/cellprep` (no dependencies; `.\wcad.ps1 build-wasm` builds it in the official Rust Docker image into `apps/web/public/cellprep.wasm`, which is not in git) and the JavaScript twin `data/cellPrep/prepareJs.ts`. The worker checks the Rust module against the twin on its first non-empty cell (display coordinates may differ in the last bits of sin/cos) and uses the twin when the module is missing, fails or disagrees. **Change both or neither**; the unit test compares them once the module is built.
- Mode: `EXPERIMENT_CELL_PREP` — `wasm` (default), `js`, or `off` (the previous path). `?prep=off|js|wasm` in the page address overrides it (read once when the page loads).
- Prepared cells are not kept in IndexedDB (see V).
- The browser console logs one line per cell (objects, prepare, records, worker-to-page and add times, JavaScript memory).

### Z4 — a new map is drawn once
- When: opening a project, and every rebuild of the map after an import or its undo — the user's own or a colleague's. Later loads (pans, zooms) are not affected.
- Sequence:
  1. the old map is freed first — its objects, layers and WebGL buffers — so old and new never sit in memory together;
  2. a dialog covers the whole page ("Opening …", or "Import of *file* finished — drawing it on the map"), with progress in areas; mouse and keyboard do not reach the map;
  3. cells load and are prepared while the editable copy's layers stay hidden;
  4. when the load ends the layers are shown, and OpenLayers builds its drawing buffers once;
  5. the dialog closes at the first complete frame (after 120 s at the latest), and the previous selection is restored for objects that are loaded again.
- Why: OpenLayers' WebGL layer rebuilds its buffers for all objects whenever objects are added, and keeps the old buffers until the new ones are ready. Adding cells four at a time made dozens of overlapping full rebuilds; at 1M objects the tab ran out of memory.
- Agreed with the product owner: an object still being drawn, a save still on its way, or a failed save at that moment may be lost; the redraw does not wait for them. Everything saved — before and during the import — comes back from the server.
- Not solved: after each pan or zoom OpenLayers still rebuilds all buffers, briefly holding old and new. Open item (rebuild only on large zoom changes, or free the old buffers first).

### Z5 — cells built in a stream on the server
- The API reads a cell's rows through a database cursor, 20,000 at a time (`PostgresStore.cellStream`), writes them into the format in 1 MB pieces (`ElementEncoder`) and compresses the pieces in sequence (`gzipChunks`). The finished cell is a Buffer, outside the JavaScript heap. The bytes are unchanged.
- A request for a cell that is being built waits for that build (after its own rights check); at most two cells are built at once per API instance.
- Why: building a cell of hundreds of thousands of objects as records in one go exceeded the API's ~2 GB heap and crashed it (2026-12-01).

### Z6 — the API restarts after a crash
- The `api` container runs `pnpm --filter @wcad/api start` with `restart: unless-stopped` instead of `node --watch`, which after a crash waited for a file change and left the API down.
- After API code changes run `docker compose restart api` (Windows never reloaded anyway; Linux and macOS no longer do).

