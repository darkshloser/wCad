# wCAD — system architecture (as built)

Status: **living document, last updated 2026-11-19.** It describes what is actually running today:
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

The browser talks to **one origin** (the web container). The only exception is the Keycloak
sign-in and sign-out pages, which are page navigations, not fetches. See §4 for why.

## 2. Containers

| Service | Image / build | Host port | Internal address | Purpose | Depends on |
|---|---|---|---|---|---|
| `postgis` | `postgis/postgis:16-3.4` | 5432 | `postgis:5432` | PostgreSQL + PostGIS. Holds database `wcad` (drawings, rights, jobs, audit) and database `keycloak` (identity) | — |
| `valkey` | `valkey/valkey:8.1-alpine` | 6379 | `valkey:6379` | Hot tile cache (BSD fork of Redis; Redis itself is not used for licence reasons) | — |
| `keycloak` | `quay.io/keycloak/keycloak:26.0.7`, `start-dev --import-realm` | 8080 | `keycloak:8080`, management `:9000` | Identity provider (OIDC). Realm `wcad` imported from `docker/keycloak/realm/` on first start | postgis healthy |
| `web` | `docker/web.Dockerfile` target `dev` | 5173 | `web:5173` | Vite dev server for `apps/web`; **reverse proxy** for `/api`, `/tile-service`, `/idp` | — |
| `api` | `docker/api.Dockerfile` target `dev` | 3000 | `api:3000` | API: registration, projects, members, objects, GDPR (`apps/api`) | postgis, valkey |
| `tiles` | `docker/tiles.Dockerfile` target `dev` | 3001 | `tiles:3001` | Vector tile (MVT) service, private: token + project permission (`apps/tiles`) | postgis, valkey |
| `workers` | `docker/workers.Dockerfile` target `dev` | — | — | Python import workers: PostgreSQL job queue, streaming DXF import, migrations (`apps/workers`) | postgis, valkey |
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
| `valkeydata` | valkey | Hot tile cache (append-only file); disposable |
| `objectstore` | api, tiles, workers at `/var/lib/wcad/objects` | Cold tile cache (`tiles/`) and uploaded/imported files |
| `*_node_modules` | web, api, tiles, test, e2e | Installed packages per container. Disposable: delete when a dependency changes and the container can't find it |

### Databases and roles

| Database | Used by | Connects as | Notes |
|---|---|---|---|
| `wcad` | api, tiles | **`wcad_app`** (restricted) | Row-level security on every project table; `elements.metadata` readable only via `element_metadata()` |
| `wcad` | workers, migrations, `test` | owner (`POSTGRES_USER`, default `wcad`) | Never on behalf of a user |
| `keycloak` | keycloak | owner | Keycloak's own tables; reset with `.\wcad.ps1 keycloak-reset` |

Schema:
- `docker/postgis/init.sql` runs once, on an empty data directory.
- Migrations live in `docker/postgis/migrations/` (`001_block_geometry.sql`, `002_access_control.sql`, `003_repair_drawn_curves.sql`, `004_scale.sql`).
- Migration 004 (`knowledge/performance-and-sync-spec.md`) adds:
  - `projects.edit_seq` and `projects.changes_floor`;
  - `element_changes`, partitioned by month and maintained daily by the API;
  - `elements.space_key` (map order) with its index;
  - the `tile-prep` service identity.
- The workers apply them (`python -m wcad_workers.migrate`) and record them in `schema_migrations`.
- Main tables:
  - drawing data: `projects`, `layers`, `styles`, `block_definitions`, `elements` (partitioned per project), `element_history`, `dirty_tiles`;
  - import queue: `import_jobs`, `job_events`;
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

### Working copy (exact objects the user can select, snap to and edit)
1. The engine asks `POST /api/projects/:id/working-set` for the view plus half a view on every side, excluding the area it already holds.
2. The request is made from a Web Worker with `Accept: application/vnd.wcad.elements`. The binary reply is decoded in the worker.
3. The API counts first and stops at 20,001. If the area holds more, it answers `truncated` and the map shows tiles only.
4. Panning or zooming inside the loaded area makes no request.
5. Snapping searches the working copy's spatial index locally.
6. Own saves are added to the working copy from the commit reply, with no reload.
7. Every 30 s, `GET /changes?since=<edit_seq>&bbox=` brings in colleagues' edits.

### Tiles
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
5. What a tile draws is the stored path in `geom` and the LOD columns. For circles and arcs, the store tessellates that path from `params` at a 0.01-unit tolerance, the same as the importer, whatever coordinates the client sent.

### Import
1. A job row is added to `import_jobs`; `workers` claims it.
2. `workers` streams the DXF into `elements` as owner, committing checkpoints in the same transaction as the data.
3. `workers` logs one bulk change, so open clients reload. It then runs `wcad_optimize_project`, which rewrites the rows in map order and refreshes the statistics.
4. `workers` calls `tiles`: first `/admin/refresh`, so new project extents are picked up, then `/admin/prepare`, which builds the zoomed-out tiles.
4. Imported projects have **no members** until an administrator or owner adds them (open item).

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
| `TILES_ADMIN_SECRET` | tiles, workers | Protects `/admin/prepare`; unset disables it |
| `VITE_API_URL`, `VITE_TILE_SERVICE_URL`, `VITE_OIDC_TOKEN_URL` | web (browser) | Same-origin paths `/api`, `/tile-service`, `/idp/…/token` |
| `VITE_OIDC_AUTHORITY`, `VITE_OIDC_CLIENT_ID` | web (browser) | Keycloak realm URL for sign-in navigation; client `wcad-web` |
| `API_PROXY_TARGET`, `TILES_PROXY_TARGET`, `IDP_PROXY_TARGET` | web (dev server) | Where the proxy forwards |
| `VALKEY_URL`, `TILE_CACHE_PATH`, `OBJECT_STORE_PATH` | api, tiles, workers | Caches and file storage |
| `PROJECT_SRID` | tiles, workers | Default SRID (32635) |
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
| `apps/web` | React + OpenLayers client. `src/map/engine.ts` owns the map; `src/auth/` OIDC and API client; `src/shell/` sign-in gate, project picker, top bar, members; `src/landing/` landing and register pages |
| `apps/api` | `src/main.ts` HTTP server, CORS, body limits; `src/app.ts` routes; `src/keycloak.ts` admin calls; `src/registration.ts` validation and rate limiter |
| `apps/tiles` | `src/main.ts` server; `src/access.ts` token and permission check; `src/tiers.ts` Valkey and object-store cache tiers |
| `apps/workers` | Python: job queue, DXF import, migrations (`wcad_workers/`) |
| `packages/access` | Roles and permissions, token verifier, user-scoped database access (`withUser`, `asService`) |
| `packages/geo-core`, `store-contract`, `store-postgis`, `tiling` | Geometry, storage contract, PostGIS store and project registry, tile maths |
| `docker/` | Dockerfiles, `postgis/` schema and migrations, `keycloak/` realm, `nginx/` production web config |
| `tools/` | Seed loader, fixtures, benchmarks, e2e port forwarder |
| `wcad.ps1` / `Makefile` | All commands (`up`, `test`, `e2e`, `keycloak-reset`, `projects`, …) |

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
9. Add a line to the session log in `knowledge/project-status.md`.
