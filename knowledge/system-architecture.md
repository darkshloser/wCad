# wCAD — system architecture (as built)

Status: **living document, last updated 2026-12-02.** It describes what is actually running today:
containers, ports, data stores, request flows and configuration. The design rationale (principles
P1–P6, guardrails G1–G4, budgets) stays in
[docs/CAD-GIS-Web-App-Architecture.md](../docs/CAD-GIS-Web-App-Architecture.md); this file is the
map of the system as it is.

> **Keep it current.** Update this file in the same change whenever you add, remove or rename a
> container, port, volume, database, database role, proxy path, environment variable or
> service-to-service call. The checklist in §9 lists what to touch.

---

## 1. Overview

```mermaid
flowchart LR
  B["Browser<br/>(React + OpenLayers)"]

  subgraph docker["Docker Compose project: wcad"]
    W["web<br/>Vite dev server :5173<br/>(proxy /api /tile-service /idp)"]
    A["api<br/>Node :3000"]
    T["tiles<br/>Node :3001"]
    K["keycloak<br/>:8080 (mgmt :9000)"]
    WK["workers<br/>Python"]
    P[("postgis :5432<br/>db wcad + db keycloak")]
    V[("valkey :6379")]
    O[("objectstore volume")]
  end

  B -- "pages, /api, /tile-service, /idp" --> W
  B -- "sign-in / sign-out pages (navigation)" --> K
  W -- "/api" --> A
  W -- "/tile-service" --> T
  W -- "/idp (token call)" --> K
  A -- "SQL as wcad_app (RLS)" --> P
  T -- "SQL as wcad_app (RLS)" --> P
  A -- "admin REST (service account)" --> K
  A -- "JWKS" --> K
  T -- "JWKS" --> K
  K -- "JDBC" --> P
  WK -- "SQL as owner (jobs, imports, migrations)" --> P
  WK -- "POST /admin/refresh" --> T
  T -- "hot tile cache" --> V
  T -- "cold tile cache" --> O
  A --- O
  WK --- O
```

Since 2026-12-01 the browser draws no tiles (performance spec Z1): the `tiles` container and its
caches still run and are refreshed after imports, but nothing in the browser requests them.

The browser talks to **one origin** (the web container). The only exception is the Keycloak
sign-in and sign-out pages, which are page navigations, not fetches. See §4 for why.

## 2. Containers

| Service | Image / build | Host port | Internal address | Purpose | Depends on |
|---|---|---|---|---|---|
| `postgis` | `postgis/postgis:16-3.4` | 5432 | `postgis:5432` | PostgreSQL + PostGIS. Holds database `wcad` (drawings, rights, jobs, audit) and database `keycloak` (identity) | — |
| `valkey` | `valkey/valkey:8.1-alpine` | 6379 | `valkey:6379` | Hot tile cache, and the API's cache of built cells of the editable copy (BSD fork of Redis; Redis itself is not used for licence reasons) | — |
| `keycloak` | `quay.io/keycloak/keycloak:26.0.7`, `start-dev --import-realm` | 8080 | `keycloak:8080`, management `:9000` | Identity provider (OIDC). Realm `wcad` imported from `docker/keycloak/realm/` on first start | postgis healthy |
| `web` | `docker/web.Dockerfile` target `dev` | 5173 | `web:5173` | Vite dev server for `apps/web`; **reverse proxy** for `/api`, `/tile-service`, `/idp` | — |
| `api` | `docker/api.Dockerfile` target `dev` | 3000 | `api:3000` | API: registration, projects, members, objects, GDPR (`apps/api`). Runs `pnpm --filter @wcad/api start` with `restart: unless-stopped`: a crash restarts it (performance spec Z6) | postgis, valkey |
| `tiles` | `docker/tiles.Dockerfile` target `dev` | 3001 | `tiles:3001` | Vector tile (MVT) service, private: token + project permission (`apps/tiles`) | postgis, valkey |
| `workers` | `docker/workers.Dockerfile` target `dev` | — | — | Python import workers: PostgreSQL job queue, streaming DXF import, migrations (`apps/workers`). The image also holds the Rust geometry module `wcad_geom`, built in the Dockerfile's `geom` stage (Rust toolchain copied from `rust:1-slim-bookworm`, wheel by maturin) | postgis, valkey |
| `test` *(profile `tools`)* | `docker/node.Dockerfile` | — | — | One-shot unit / integration tests; mounts the Docker socket for Testcontainers | postgis |
| `e2e` *(profile `tools`)* | `mcr.microsoft.com/playwright:v1.48.2-jammy` | — | — | Playwright against the running stack; `tools/e2e/forward.mjs` forwards localhost ports to the services | web, api, tiles, keycloak |

Health checks:
- `postgis`: `pg_isready` **and** ensures database `keycloak` exists (creates it if missing).
- `valkey`: `valkey-cli ping`.
- `keycloak`: `GET /health/ready` on port 9000.

Host ports are the defaults; each can be overridden in `.env` (`WEB_PORT`, `API_PORT`,
`TILES_PORT`, `KEYCLOAK_PORT`, `POSTGRES_PORT`, `VALKEY_PORT`). Only `web` needs to be reachable by
users. The other ports are published for development and debugging.

## 3. Data stores

### Volumes

| Volume | Mounted in | Contents |
|---|---|---|
| `pgdata` | postgis | All PostgreSQL data (both databases). **Back this up.** |
| `valkeydata` | valkey | Hot tile cache and cell cache (`cell:*`, 10-minute TTL) (append-only file); disposable |
| `objectstore` | api, tiles, workers at `/var/lib/wcad/objects` | Cold tile cache (`tiles/`, keys tagged with the tile grid) and uploaded import files (`uploads/<project>/<upload>.dxf` or `.csv`, plus `<upload>.errors.csv` for a CSV check; chunks in `uploads/<project>/<upload>/` while uploading). Upload files are deleted as soon as their import succeeded or was cancelled; failed ones after 5 days; never-completed uploads after 4 hours |
| `*_node_modules` | web, api, tiles, test, e2e | Installed packages per container. Disposable: delete when a dependency changes and the container can't find it |

Bind mounts of the `workers` container (development): `./apps/workers` at `/app`, `./fixtures` at
`/fixtures`, `./docker/postgis/migrations` at `/migrations` (read-only) and
`./packages/store-contract` at `/store-contract` (read-only; the test cases shared with the
TypeScript tests in `test-data/`, and `src/kinds.ts` for the kind-code test, used by
`wcad.ps1 test-workers`) and `./docker/postgis/init.sql` at `/init.sql`
(read-only; the baseline for the test database).

### Databases and roles

| Database | Used by | Connects as | Notes |
|---|---|---|---|
| `wcad` | api, tiles | **`wcad_app`** (restricted) | Row-level security on every project table; `elements.metadata` readable only via `element_metadata()` |
| `wcad` | workers, migrations, `test` | owner (`POSTGRES_USER`, default `wcad`) | Never on behalf of a user |
| `keycloak` | keycloak | owner | Keycloak's own tables; reset with `.\wcad.ps1 keycloak-reset` |
| `wcad_test` | worker test suites | owner | Dropped and rebuilt (init.sql + every migration) by `python -m wcad_workers.testdb` at the start of each `.\wcad.ps1 test-workers`; the suites never touch `wcad`. Disposable |

Schema:
- `docker/postgis/init.sql` runs once, on an empty data directory.
- Migrations live in `docker/postgis/migrations/` (`001_block_geometry.sql`, `002_access_control.sql`, `003_repair_drawn_curves.sql`, `004_scale.sql`, `005_imports.sql`, `006_release_import_file.sql`, `007_data_extent.sql`, `008_tile_epoch.sql`, `009_csv_import.sql`, `010_text.sql`, `011_blocks.sql`).
- Migration 004 (`knowledge/performance-and-sync-spec.md`) adds:
  - `projects.edit_seq` and `projects.changes_floor`;
  - `element_changes`, partitioned by month and maintained daily by the API;
  - `elements.space_key` (map order) with its index;
  - the `tile-prep` service identity.
- Migration 007 adds `projects.data_extent`: the bounding box of all objects, for Zoom to data
  (`knowledge/selection-spec.md` §4.3).
  - It grows on every save (`app_log_changes`) and is recomputed exactly after imports and undos.
  - It is separate from `projects.extent`, which anchors the tile grid and must not move on every save.
  - The API returns it as `dataExtent` in `GET /projects/:id`.
- Migration 005 (`knowledge/import-into-project-spec.md`) adds:
  - `uploads` and `imports` (RLS: imports readable with *view*, uploads with *edit*);
  - `elements.import_id`, which is what makes undo possible without the file;
  - definer functions `app_create_upload`, `app_complete_upload`, `app_start_import`, `app_cancel_import`, `app_undo_preview`, `app_undo_import`, `app_import_rows`, `app_expire_files`;
  - a claim rule allowing one import or undo at a time per project.
- The workers apply them and record them in `schema_migrations`: on every worker start (under an advisory lock, so scaled workers don't collide), and on `wcad.ps1 up` / `wcad.ps1 migrate`. A worker whose migration fails exits instead of taking jobs.
- Main tables:
  - drawing data: `projects`, `layers`, `styles`, `block_definitions`, `elements` (partitioned per project), `element_history`, `dirty_tiles`;
  - import queue: `import_jobs`, `job_events`;
  - import into a project: `uploads`, `imports`;
  - access control: `users`, `project_members`, `audit_log`.

## 4. Request flows

### Same-origin routing (web container)

| Browser path | Forwarded to | Rewrite |
|---|---|---|
| `/api/…` | `api:3000` | strips `/api` |
| `/tile-service/…` | `tiles:3001` | strips `/tile-service` |
| `/idp/…` | `keycloak:8080` | strips `/idp`; used only for the token endpoint |
| everything else | Vite (the single-page app) | — |

Why: the page originally called ports 3000/3001/8080 directly. Several browsers and shields (Brave,
the Claude built-in browser) block cross-port fetches even when CORS is correct, so registration
and sign-in failed with "Failed to fetch". Same-origin also matches how production is served.
Configured in `apps/web/vite.config.ts` (targets from `API_PROXY_TARGET`, `TILES_PROXY_TARGET`,
`IDP_PROXY_TARGET`).

### Registration
1. The browser sends `POST /api/register` to `api`.
2. `api` validates the form: first and family name, email, password of 12 or more characters, consent. It allows at most 5 attempts per IP per 10 minutes, keyed on the last `X-Forwarded-For` hop when `TRUST_PROXY=1`.
3. `api` gets a service-account token from Keycloak (client `wcad-api`) and creates the Keycloak user with `POST /admin/realms/wcad/users`.
4. `api` records the user with `app_register_user()` in `wcad`, storing the consent version.
5. The browser is sent to the Keycloak sign-in page with the email filled in.

### Sign-in (OIDC Authorization Code + PKCE)
1. The browser navigates to `http://localhost:8080/realms/wcad/protocol/openid-connect/auth`, and Keycloak shows its sign-in page.
2. Keycloak redirects back to `/app?code=…&state=…`.
3. The page checks `state`, then exchanges the code at **`/idp/realms/wcad/protocol/openid-connect/token`**, which the proxy forwards to Keycloak.
4. Tokens are held in memory only. A reload signs in again silently while the Keycloak session cookie is valid.
5. Issuer is always `http://localhost:8080/realms/wcad`, pinned by `KC_HOSTNAME`.
6. `api` and `tiles` verify signatures with keys fetched from `keycloak:8080` (JWKS over the internal network), and check issuer, audience `wcad-api` and expiry.

### API request (e.g. commit edits)
1. The browser sends `/api/projects/:id/…` with `Authorization: Bearer`.
2. `api` verifies the token and upserts the user (cached for 5 minutes).
3. `api` runs everything in **one transaction** as `wcad_app`:
   - BEGIN and the transaction-local `app.user_id`, `app.user_groups` and `app.user_admin` go in one round trip;
   - then the project rights check (cached 30 s), the queries, the change log and the audit entry;
   - read routes use `BEGIN READ ONLY` and the replica when `DATABASE_URL_REPLICA` is set.
4. RLS policies decide what is visible or writable. Attributes come only through `element_metadata()`, which checks the permission and writes an audit entry.
5. Every response carries `Server-Timing` (`db`, `total`).

### Working copy (objects the user can select, snap to and edit) — in cells (performance spec R–V, Z)
1. **When:** the engine loads 0.5 s after the view stops moving, and cancels a load still running when it moves again (`SettledLoader`, `apps/web/src/map/rules/loadRules.ts`).
2. **What:** cells, which are tiles of the project's own pyramid one zoom coarser than the view. View cells come first, nearest the centre, then a ring of half a view (`cellPlan.ts`). A coarser cell already held answers for its finer cells; cells outside the ring are let go.
3. **Request:** `GET /api/projects/:id/cells/:z/:x/:y?v=<edit counter>&e=<tile epoch>`, made from a Web Worker (cancellable) with `Accept: application/vnd.wcad.elements`.
   - `api` checks the rights, then looks in Valkey (`cell:<project>:<epoch>:<z/x/y>:<lod>:<v>:f<format>:all`, 10 minutes). On a miss it builds the cell as `wcad_app`: a bounded count first (the limit is 50,000,000 since spec Z2; above it → `truncated`), then the rows through a cursor, 20,000 at a time, at the level of detail the zoom can show (`geom_lod1..3`, exact for curves), written into WCE1 in 1 MB pieces and gzipped piece by piece (spec Z5). It stores the compressed bytes.
   - A request for a cell already being built waits for that build; at most two cells are built at once per API instance.
   - The address carries `&x=all` (spec Z2), so cells kept from the 20,000-limit days are not reused.
   - The answer is sent compressed (`content-encoding: gzip`) with `cache-control: private, max-age=31536000, immutable` and `x-wcad-cache: hit|miss`.
   - A read copy that has not reached `v` is not used for building; the primary is.
   - A wrong `e` (an import or undo since) answers 409 `stale_epoch`; the client re-reads the project.
4. **Prepared in the worker (spec Z3):** the worker turns the cell into flat typed arrays with display coordinates, using the Rust module `/cellprep.wasm` (built by `.\wcad.ps1 build-wasm` into `apps/web/public/`) or its JavaScript twin, and transfers them to the page without copying. `?prep=off|js|wasm` chooses the path.
5. **Kept between sessions:** each cell is also stored in the browser's IndexedDB (`wcad-cells-<user id>`, at most 3,000 cells). On reopen a kept cell is used after `GET /changes?since=<its version>&bbox=<cell>` brings it up to date; if too much changed, it is fetched again. Sign-out deletes the database. A 403/404 deletes the project's cells. Cells prepared in the worker are not stored (spec V, Z3).
6. **No limit:** every cell of the view and its ring loads, at every zoom (spec Z2); the "too many" state no longer occurs for cells.
7. **A new map draws once (spec Z4):** on opening a project and after an import or undo, the old map is freed, a blocking dialog shows progress, cells load with the layers hidden, and the layers are shown in one step when the load ends.
8. **Exact geometry:** objects from simplified cells are fetched exact (`POST /exact`) before selecting or snapping to them.
9. **Hit testing** is done from geometry and the source's spatial index (`hitTest.ts`), whichever renderer draws.
10. **Drawing:** WebGL (`WebGLVectorLayer`) where available. Touch devices use the 2D canvas by default until checked. If WebGL draws nothing within 4 s, the engine switches to canvas, and the automatic setting avoids WebGL for 7 days in that browser. Selection highlights are drawn on a canvas overlay. The setting is in the View menu.
11. **Snapping** searches the working copy locally. Own saves are added from the commit reply. Every 30 s, `GET /changes?since=<edit_seq>&bbox=` brings in colleagues' edits.

`POST /api/projects/:id/working-set` (area-based) stays for stores without cells and for tools.

**Texts** (`knowledge/text-spec.md`) are part of the working copy only, never of tiles:
- Content is stored in `elements.text` (readable by `wcad_app`, so Geometry viewers see it), and height, rotation, alignment and width factor in `params`. The stored `bbox` is the text's box.
- The binary element format carries the content (element flag bit 2, format version 2). Cell addresses carry `&f=<format version>`, and the cell cache key and the browser's kept cells include it, so cells in an older format are never reused.
- The browser draws texts on their own canvas layer (also when WebGL draws the rest).

**Blocks** (`knowledge/block-management-spec.md`):
- Data: `block_definitions.definition` (exact, complete; everyone) and `.attribute_defaults` (ATTDEF prompts and defaults; Owners only); `elements.block_ref` (placement, Z scale, display properties; everyone) and `.block_attributes` (ATTRIB values; Owners only). The Owner-only columns are not selectable by `wcad_app`; they are read through `app_block_attributes()` / `app_block_attribute_defaults()`, which check the Owner role (`app_is_owner()` = the "delete" permission) and audit. The attribute JSON holds no block data.
- Tiles draw one hollow-diamond marker per block reference (no `ST_Affine` per reference any more); `TILE_RENDER_VERSION` 3.
- The binary element format carries a reference's block id and transform (flag bit 3, format version 3). The browser fetches each definition once (`POST /api/projects/:id/block-definitions`) and draws references from it; tiles inside loaded cells are skipped also where block references are.
- `GET /api/projects/:id/blocks` lists definitions with reference counts; `GET /api/projects/:id/elements/:eid/block-attributes` returns ATTRIB values to Owners only.

### Tiles
*Not requested by the browser since 2026-12-01 (performance spec Z1); the service is kept and refreshed after imports.*

1. The browser (OpenLayers) requests `/tile-service/tiles/:project/{z}/{x}/{y}.mvt` with the bearer token.
2. `tiles` verifies the token, then checks that the user may see geometry in that project (cached 30 seconds per user and project).
3. `tiles` serves the tile from the cache tiers: Valkey (hot), then the object store (cold), then PostGIS, which generates it as `wcad_app` under the same RLS.
4. Tile addresses carry `?v=<edit_seq when the project was opened>`.
   - Versioned tiles are sent with `cache-control: private, max-age=31536000, immutable`, so reopening an unchanged project costs no tile requests.
   - Unversioned tiles are sent with `private, no-cache` plus an `ETag`, so the browser revalidates every time.
   - Tiles are display-only: never hit-tested or edited (P1).
5. Zoomed-out tiles (every level with at most 1,024 tiles over the project) are prepared in the background under the `tile-prep` identity:
   - after an import, via `POST /admin/prepare` with the shared `TILES_ADMIN_SECRET`;
   - after edits, by stale-while-revalidate: the old tile is served while a new one is built.

   Detailed tiles are evicted after edits and rebuilt on the next request.
6. **Cache keys:** `<gridTag>-<tile_epoch>r<TILE_RENDER_VERSION>:<project>/<z>/<x>/<y>[?l=layers]`. Stored gzip-compressed (spec X) and sent as `content-encoding: gzip`; `Server-Timing` reports `dirty`, `cache` (hit/miss, with its time) and `total`.
   - The browser does not request a tile that lies completely inside loaded editable cells without block references (spec T). During a zoom, only the final level's tiles are queued (spec R).
   - Points: one per 2-pixel cell at each zoom (spec W).
   - `TILE_RENDER_VERSION` (`packages/tiling`) is raised whenever tile content changes for existing data; addresses also carry it as `&r=`, so neither the server cache nor browsers reuse older tiles.
   - Points: their own branch of the tile query, without the small-feature cull (a point has no size), drawn at a fixed 2 px radius at every zoom; above the per-layer cap a tile keeps an even sample (ordered by `hashint8(id)`).
   - `gridTag` fingerprints the grid (origin, zoom-0 size), so a grown extent never reuses old tiles.
   - `projects.tile_epoch` (migration 008) is bumped by `wcad_log_bulk_change` — every import, cancel and undo. A bulk change therefore starts a fresh key space instead of evicting tiles one by one; old entries are never looked up again and age out of Valkey (`flush-tiles` removes them at once).
   - A tile that is still being rebuilt in the background is not sent as immutable, so the browser never pins a stale tile under a new `?v=`.
   - Tile addresses also carry `&e=<tile_epoch>` (from `GET /projects/:id`), so tiles the browser keeps are never reused across an epoch.
   - A request whose `?v=` is newer than the tile service's cached copy of the project (60 s cache) makes it re-read the project first; a `?v=` it has not seen committed is never sent as immutable.
5. What a tile draws is the stored path in `geom` and the LOD columns. For circles and arcs, the store tessellates that path from `params` at a 0.01-unit tolerance, the same as the importer, whatever coordinates the client sent.

### Import into the current project (`knowledge/import-into-project-spec.md`)
1. **Upload:** the browser uploads the DXF to `api` in parts addressed by byte offset.
   - Route: `PUT /api/projects/:id/uploads/:uid/parts?offset=N`, raw `application/octet-stream`, with the part's SHA-256 in `x-chunk-sha256`.
   - Parts are adaptive: they start at 1 MB, grow to 8 MB while fast, and shrink to 256 KB after a stall (60 s with no progress). Three are in flight at a time.
   - `api` writes each part to the object store as `part-<offset>-<length>`. `…/complete` joins them, tolerating overlaps from re-sent parts, and records the file's SHA-256.
2. **Quick scan:** `app_complete_upload` creates the `imports` row and queues a `dxf-analyse` job.
   - `workers` scans the file's group codes (types, layers, extent, attribute fields) and plans the layers.
   - The import is then `ready`.
3. **Start:** the user picks the file's CRS and the attributes option; `app_start_import` queues a `dxf-import` job.
4. **Import:** `workers` streams the file into `elements`:
   - with `import_id` set;
   - layers merged by name;
   - transformed with PROJ when the CRS differs;
   - each row's binary geometry, LODs and bounds built by the Rust module when it passed its check, else by Python (same bytes);
   - checking `cancel_requested` after every batch.
5. **Finish:**
   - one bulk change in the change log;
   - `tiles` `POST /admin/after-change?project` with the shared secret: it re-reads the project (extent and the new `tile_epoch`) and prepares the zoomed-out levels under the new keys; detailed tiles are built on request;
   - the report is written to `imports.report`;
   - the uploaded file is deleted (also after a cancel; a failed import keeps it 5 days for a retry).
6. **Clients:** they poll `GET /imports` while one runs (the top-bar chip). When it finishes they re-read the project and rebuild the map if the extent or tile version changed — drawn once, behind the "drawing it on the map" dialog (performance spec Z4). Colleagues get the same through the change check.
7. **CSV / TXT points (spec §8):** one **Import** button opens a format chooser; DXF follows steps 1–6.
   - A `.csv`/`.txt`/`.tsv` upload (`imports.format = 'csv'`) is `ready` without a scan. The browser reads the first 512 KB itself for detection and the live preview, while the file uploads.
   - `POST /api/projects/:id/imports/:iid/analyse {sourceCrs, options}` (options checked by `apps/api/src/csvOptions.ts`) → `app_analyse_import` queues `csv-analyse`; `workers` checks every row and writes `analysis` plus the error report, served by `GET …/imports/:iid/error-report`.
   - Start queues `csv-import` (one import per project, like `dxf-import`): points with `import_id`, attributes from the other columns, then step 5.
   - `GET /api/projects/:id/layers` lists the project's layers for the target layer.
8. **Undo:** `app_undo_import` queues an `import-undo` job, which soft-deletes the import's objects in batches of 50,000 (optionally keeping edited ones, `version > 1`), logs a bulk change and refreshes the tiles.

### Import as a new project (operators)
1. `.\wcad.ps1 import -File …` adds a `dxf` job; `workers` claims it.
2. `workers` streams the DXF into a new project's `elements` as owner, committing checkpoints in the same transaction as the data.
3. `workers` logs one bulk change, then runs `wcad_optimize_project` (map order, statistics).
4. `workers` calls `tiles`: first `/admin/refresh`, then `/admin/prepare`.
5. These projects have **no members** until an administrator adds an owner.

## 5. Configuration

Defaults are in `docker-compose.yml`; overrides go in `.env` (see `.env.example`).

| Variable | Used by | Meaning |
|---|---|---|
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | postgis, keycloak, workers, test | Owner credentials |
| `WCAD_APP_DB_PASSWORD` | api, tiles, workers | Password of `wcad_app`; workers apply it at migration time |
| `KEYCLOAK_ADMIN`, `KEYCLOAK_ADMIN_PASSWORD` | keycloak | Bootstrap admin of the admin console (`master` realm) |
| `WCAD_API_CLIENT_SECRET` | keycloak, api | Secret of the `wcad-api` service account |
| `WCAD_BENCH_CLIENT_SECRET` | keycloak, test | Development-only benchmark client |
| `KC_HOSTNAME` | keycloak | Public Keycloak URL = token issuer |
| `OIDC_ISSUER`, `OIDC_JWKS_URL`, `OIDC_AUDIENCE` | api, tiles | Token verification |
| `KEYCLOAK_URL`, `KEYCLOAK_REALM`, `KEYCLOAK_CLIENT_ID`, `KEYCLOAK_CLIENT_SECRET` | api | Keycloak admin calls |
| `WEB_ORIGIN` | api, tiles | CORS origin (only matters for direct cross-origin calls) |
| `TRUST_PROXY` | api | `1` = take client IP from the last `X-Forwarded-For` hop |
| `AUDIT_RETENTION_DAYS` | api | Audit log retention (default 365) |
| `CHANGE_RETENTION_DAYS` | api | Change log retention (default 30); older months are dropped |
| `DATABASE_URL_REPLICA` | api, tiles | Optional read-only replica for read routes and tiles |
| `TILES_ADMIN_SECRET` | tiles, workers | Protects `/admin/prepare` and `/admin/after-change`; unset disables them |
| `IMPORT_DELETE_FILE_ON_SUCCESS` | api, workers | Delete an upload as soon as its import succeeded or was cancelled (default true) |
| `IMPORT_FILE_RETENTION_DAYS` | api | Days the file of a failed or never-started import is kept (default 5) |
| `UPLOAD_INCOMPLETE_HOURS` | api | Hours before an upload never completed is deleted (default 4) |
| `IMPORT_MAX_BYTES` | api | Largest import file (default 4 GB) |
| `VITE_API_URL`, `VITE_TILE_SERVICE_URL`, `VITE_OIDC_TOKEN_URL` | web (browser) | Same-origin paths `/api`, `/tile-service`, `/idp/…/token` |
| `VITE_OIDC_AUTHORITY`, `VITE_OIDC_CLIENT_ID` | web (browser) | Keycloak realm URL for sign-in navigation; client `wcad-web` |
| `API_PROXY_TARGET`, `TILES_PROXY_TARGET`, `IDP_PROXY_TARGET` | web (dev server) | Where the proxy forwards |
| `VALKEY_URL`, `TILE_CACHE_PATH`, `OBJECT_STORE_PATH` | api, tiles, workers | Caches and file storage; the API keeps built cells in Valkey (in memory when unset) |
| `PROJECT_SRID` | tiles, workers | Default SRID (32635) |
| `WCAD_RUST_GEOMETRY` | workers | Import geometry helpers: `auto` (Rust when installed and identical to Python; default), `off`, `check` (import spec §5.3). Not set in compose |
| `TILES_URL`, `WEB_URL` | workers | Tile refresh call; links |

Keycloak realm (`docker/keycloak/realm/wcad-realm.json`):

| Item | Details |
|---|---|
| `wcad-web` | Public client, PKCE. Redirect `http://localhost:5173/*`, web origin `http://localhost:5173` |
| `wcad-api` | Confidential client, service account that manages users and groups |
| `wcad-bench` | Development only |
| Realm role | `wcad-admin` |
| Groups | Survey team, GIS team |
| Development users | `admin@`, `owner@`, `editor@`, `viewer@`, `geometry@wcad.local` |

## 6. Code map

| Path | Role |
|---|---|
| `apps/web` | React + OpenLayers client. `src/map/engine.ts` owns the map, with its parts in `src/map/engine/` (incl. `drawOnce.ts`); `src/map/rules/` DOM-free rules; `src/data/` API client, stores, binary decode worker, cell preparation (`cellPrep/`), upload; `wasm/cellprep/` the Rust cell module (built to `public/cellprep.wasm`); `src/experiment.ts` the switches of performance spec Z; `src/auth/` OIDC; `src/settings/` per-browser settings; `src/shell/` sign-in gate, project picker, top bar, panels, import; `src/landing/` landing and register pages |
| `apps/api` | `src/main.ts` HTTP server, CORS, body limits, compression; `src/app.ts` sign-in, rights and route wiring; `src/routes/` routes per area; `src/keycloak.ts` admin calls; `src/registration.ts` validation and rate limiter |
| `apps/tiles` | `src/main.ts` server; `src/access.ts` token and permission check; `src/tiers.ts` Valkey and object-store cache tiers |
| `apps/workers` | Python: job queue, DXF import, migrations (`wcad_workers/`) |
| `packages/access` | Roles and permissions, token verifier, user-scoped database access (`withUser`, `asService`) |
| `packages/geo-core`, `store-contract`, `store-postgis`, `tiling` | Geometry, storage contract (and `test-data/` shared with Python), PostGIS store and project registry, tile maths (and `@wcad/tiling/compress`, gzip for API and tiles, Node only) |
| `docker/` | Dockerfiles, `postgis/` schema and migrations, `keycloak/` realm, `nginx/` production web config |
| `tools/` | Seed loader, fixtures, benchmarks, e2e port forwarder |
| `wcad.ps1` / `Makefile` | All commands (`up`, `test`, `e2e`, `keycloak-reset`, `projects`, `build-wasm`, …). `build-wasm` runs the `rust:1-slim` image with volumes `wcad-rustup` and `wcad-cellprep-target` (toolchain and build cache) |

## 7. Development vs production

| Concern | Development (today) | Production (planned) |
|---|---|---|
| Web | Vite dev server, hot reload, proxies | Static build served by nginx (`web.Dockerfile` target `prod`, `docker/nginx/web.conf`) |
| Same-origin paths | Vite proxy | Reverse proxy with the **same** paths `/api`, `/tile-service`, `/idp` |
| Keycloak | `start-dev`, HTTP, issuer `http://localhost:8080` | `start`, TLS, real hostname; client redirect URIs and web origins updated |
| Secrets | Development defaults in compose | All changed in `.env`; development users and `wcad-bench` deleted |
| TLS / disks | None | TLS everywhere; database disk and backups encrypted |
| Scaling | One of each | `tiles` scaled by replica count; PgBouncer; read replica for tiles (design doc §11) |

## 8. Known gaps / drift

- **`docker/nginx/web.conf` is out of date.** It forwards `/tiles/` to `api` and caches tiles
  publicly. It must forward `/tile-service/` to `tiles` without public caching (tiles are now
  private), and add `/idp/`. It must also enable HTTP/2 and gzip/brotli for `/api/`, and must not
  expose `/tile-service/admin/`. Fix this before any production build.
- The `docker-compose.yml` header refers to `docker-compose.prod.yml`, which does not exist yet.
- The `/ws` path in `web.conf` is for future real-time collaboration (Phase 7); nothing serves it today.
- `import` and `seed` do not assign project owners yet.
- Not done yet from the performance spec:
  - one area-specific tile address per changed area (today any edit changes every tile address once per reopen);
  - splitting a single huge project into several partitions;
  - the PgBouncer and replica containers themselves (the code is ready for both).
- **One worker container** runs jobs one at a time. A quick scan waits behind a running import, so
  for busy installations run more: `docker compose up -d --scale workers=2`. Imports into the same
  project are serialised by the queue in any case.
- **The API does not reload code changes in development.** It runs without `--watch` since
  2026-12-01 (so a crash restarts it instead of waiting; `--watch` never saw Windows host changes
  anyway). After changing `apps/api` or `packages/*`, run `docker compose restart api` (and `tiles`).
- **`cellprep.wasm` is built, not checked in.** Without it the browser uses the JavaScript twin
  (same result, slower); run `.\wcad.ps1 build-wasm` after changing `apps/web/wasm/cellprep`.
- **The browser holds the whole project when zoomed out** (performance spec Z2). Estimated 1.2–1.8
  GB for 1M objects; pans and zooms at that size still make OpenLayers rebuild all buffers (Z4).
- Uploads are joined into one file by the API process (streamed). A 4 GB file therefore takes
  the API a few seconds of disk time on `…/complete`.
- The `tools/seed` bulk loader does not log a bulk change or optimise map order. Run `.\wcad.ps1 optimize -Project <id>` after seeding.

## 9. Checklist when changing the topology

When you add or change a **container or service**:
1. Update `docker-compose.yml`: service, health check, `depends_on`, volumes, environment.
2. If it is a Node workspace package, add a `COPY <pkg>/package.json` line to **every** Dockerfile `deps` stage.
3. If the browser must reach it, add a same-origin path to `apps/web/vite.config.ts` **and** `docker/nginx/web.conf`. Do not make the page call another port.
4. If it reads user data, connect it as `wcad_app` (RLS), never as the owner role.
5. Add new variables to `.env.example`.
6. Add commands to `wcad.ps1` **and** `Makefile` where useful.
7. Update this file:
   - §1 diagram;
   - §2 containers;
   - §3 data stores, for a new volume, database or role;
   - §4 flows, for a new call between services;
   - §5 configuration;
   - §8 known gaps, when something is left unfinished.
8. Check new images and dependencies against `THIRD-PARTY-LICENSES.md` (no AGPL/GPL/SSPL linked into wCAD).
9. Add a dated entry to `knowledge/changelog.md`.
