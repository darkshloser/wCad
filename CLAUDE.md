# CLAUDE.md

Guidance for Claude when working in this repository.

## Project

**wCAD** — a browser-based CAD/GIS application (OpenLayers client, PostGIS backend, Python import
workers), designed for millions of CAD objects and 50–500 users. Delivered as a hosted service (SaaS) by
Geosoftware Ltd. **Proprietary and confidential — all rights reserved** (see `LICENSE`); free to use
during the current phase, paid subscription later.

## Specifications (read before changing related code)

**Start every session by reading [knowledge/project-status.md](knowledge/project-status.md)** —
current phase, open items, known limitations. Update it before ending a session that changed any
of those, and add a dated entry to [knowledge/changelog.md](knowledge/changelog.md).

**Reading order for a task** (read no more than the task needs):
1. project-status.md;
2. the task's row in **Where to find X** below;
3. that row's spec section;
4. the code and tests it names, and the package README if you need the module map.

The large documents (`docs/IMPLEMENTATION-PLAN.md`, `docs/CAD-GIS-Web-App-Architecture.md`,
`README.md`, `knowledge/changelog.md`) are for when a task needs them, not for every session.

| Topic | File |
|---|---|
| Project status, open items, handoff | [knowledge/project-status.md](knowledge/project-status.md) |
| History of changes and fixes (newest first) | [knowledge/changelog.md](knowledge/changelog.md) |
| Selection, Pan tool, right-click menu, keyboard | [knowledge/selection-spec.md](knowledge/selection-spec.md) |
| Snapping while drawing | [knowledge/snapping-spec.md](knowledge/snapping-spec.md) |
| Line tool | [knowledge/line-tool-spec.md](knowledge/line-tool-spec.md) |
| Style of objects while being drawn | [knowledge/drawing-style-spec.md](knowledge/drawing-style-spec.md) |
| Authentication, project rights, GDPR | [knowledge/access-control-spec.md](knowledge/access-control-spec.md) |
| **System architecture as built** — containers, ports, data stores, request flows, config | [knowledge/system-architecture.md](knowledge/system-architecture.md) |
| Performance at scale, working copy, change log, offline sync | [knowledge/performance-and-sync-spec.md](knowledge/performance-and-sync-spec.md) |
| Import into a project: DXF, CSV/TXT points (§8), undo, retention | [knowledge/import-into-project-spec.md](knowledge/import-into-project-spec.md) |
| Text: import, drawing, Text tool, editing | [knowledge/text-spec.md](knowledge/text-spec.md) |
| Block management: definitions, references, ATTRIB, rights, phases | [knowledge/block-management-spec.md](knowledge/block-management-spec.md) |
| Architecture and principles P1–P6, guardrails G1–G4 | [docs/CAD-GIS-Web-App-Architecture.md](docs/CAD-GIS-Web-App-Architecture.md) |
| Phases, exit criteria, budgets | [docs/IMPLEMENTATION-PLAN.md](docs/IMPLEMENTATION-PLAN.md) |

A spec in `knowledge/` is agreed with the product owner. If code and spec disagree, the code is
wrong unless the spec is updated first. Do not change agreed behaviour without asking.

## Layout

Each app and package has a short `README.md` with its module map.

- `apps/web` — React + OpenLayers client. `src/map/engine.ts` (`CadEngine`) owns the map and wires
  the parts in `src/map/engine/` (working copy, view loading/cells, snapping, Line/Arc tools, change
  polling, styles); `src/map/rules/` holds
  the DOM-free, unit-tested rules; `src/data/` the API client, stores and fetching; `src/auth/`
  OIDC sign-in only; `src/settings/` per-browser settings; `src/shell/` and `src/components/` the UI.
  Tests in `test/` mirror `src/`.
- `apps/api` — API. `src/app.ts` signs in, checks rights and wires routes; routes per area in
  `src/routes/` (account, projects, members, objects, cells, blocks, gdpr, imports).
- `apps/tiles` — MVT tile service (private: token + project permission).
- `apps/workers` — Python import workers (PostgreSQL job queue, streaming DXF and CSV import).
- `packages/geo-core`, `store-contract`, `store-postgis`, `tiling`, `access` — shared libraries.
  Test cases shared between TypeScript and Python are in `packages/store-contract/test-data/`.
- `tools/` — fixtures, seed loader, benchmarks. `docker/` — images, schema and migrations
  (`docker/postgis/migrations`). `docker/keycloak` — identity provider realm.

## Where to find X

| Feature | Spec | Code | Tests |
|---|---|---|---|
| Sign-in, rights, GDPR | access-control | `packages/access`, `apps/api/src/app.ts`, `routes/{account,members,gdpr}.ts`, `web/src/auth/oidc.ts`, migration 002 | `packages/access/test`, `apps/api/test`, `e2e/access.spec.ts` |
| Projects, members UI | access-control | `routes/projects.ts`, `routes/members.ts`, `web/src/shell/{AuthGate,MembersPanel,TopBar}.tsx` | `apps/api/test` |
| Tiles (grey backdrop; not drawn in the browser since 2026-12-01, Z1) | performance-and-sync (M, T, X, Z1) | `apps/tiles/src`, `store-postgis/src/tileQuery.ts`, `tiling/src`, `web/src/map/backdrop.ts` | `store-postgis/test/tileQuery.test.ts`, `tiling/test` |
| Editable copy: cells, loading, IndexedDB | performance-and-sync (R, S, U, Z2, Z5) | `routes/cells.ts`, `api/src/cells.ts`, `store-postgis` `cellStream`, `web/src/map/rules/{cellPlan,loadRules,workingSetPlan}.ts`, `web/src/data/{RemoteStore,cellStore,elementFetch}.ts`, `web/src/map/engine/{viewLoader,workingCopy}.ts`, `web/src/experiment.ts` | `web/test/map/rules/cellPlan.test.ts`, `web/test/data`, `e2e/cells.spec.ts` |
| Cell preparation (Rust/WASM + JS twin) | performance-and-sync Z3 | `web/wasm/cellprep/src/lib.rs`, `web/src/data/cellPrep/` | `web/test/data/cellPrep.test.ts` |
| Draw once (new map, after import) | performance-and-sync Z4 | `web/src/map/engine/drawOnce.ts`, `web/src/components/DrawingOverlay.tsx`, `App.tsx` | `web/test/map/drawOnce.test.ts` |
| Wire format, store contract | performance-and-sync (G, I) | `store-contract/src/{wireFormat,GeometryStore}.ts`, `store-postgis/src/PostgresStore.ts` | `store-contract/test`, `store-postgis/test` |
| Selection, Pan, menus, keyboard | selection | `web/src/map/rules/{selection,toolRules}.ts`, `web/src/map/hitTest.ts`, `web/src/map/engine.ts` | `web/test/map/rules`, `e2e/tools.spec.ts` |
| Snapping | snapping | `web/src/map/rules/snapping.ts`, `web/src/map/engine/snapper.ts`, `web/src/components/SnapMenu.tsx`, `web/src/settings/snapSettings.ts` | `web/test/map/rules/snapping.test.ts` |
| Drawing tools, Line tool, sketch style | line-tool, drawing-style | `web/src/map/rules/{lineChain,sketchGeometry}.ts`, `web/src/map/engine/clickTools.ts` (Line, Arc), `web/src/map/sketchStyle.ts`, `web/src/map/engine.ts` (Draw) | `web/test/map/rules` |
| Texts | text | `store-contract/src/text.ts`, `web/src/map/rules/textRules.ts`, `web/src/map/engine/texts.ts`, `web/src/components/TextPlacer.tsx`, `workers/text.py`, migration 010 | `store-contract/test/text.test.ts`, `workers/tests/test_text.py`, `e2e/text.spec.ts` |
| Blocks | block-management | `routes/blocks.ts`, `web/src/map/rules/blockDraw.ts`, `web/src/map/engine/workingCopy.ts`, `web/src/shell/BlocksPanel.tsx`, `workers/blocks.py`, `workers/entities/blocks.py`, migration 011 | `workers/tests/test_block*.py`, `web/test/map/rules/blockDraw.test.ts`, `e2e/blocks.spec.ts` |
| Import geometry in Rust (WKB, LODs, arcs) | import-into-project §5.3 | `workers/rust/geom/src/lib.rs`, `workers/native.py`, `workers/importer.py` (`geometry_row`), `workers/entities/geometry.py` | `workers/tests/test_native.py`, `workers/tests/test_simplify_parity.py` |
| DXF import | import-into-project | `routes/imports.ts`, `workers/{analyse,importer,project_import,reproject}.py`, `workers/entities/`, `web/src/shell/import/{ImportDialog,importParts,ImportsPanel}.tsx`, `web/src/data/upload.ts` | `workers/tests`, `e2e/import.spec.ts` |
| CSV/TXT point import | import-into-project §8 | `workers/csv_import/`, `web/src/import/csv.ts`, `web/src/shell/import/CsvImportWizard.tsx` (+ `csv/` steps), `api/src/csvOptions.ts` | shared cases in `store-contract/test-data/csv_cases.json`, `web/test/import/csv.test.ts`, `workers/tests/test_csv_import.py` |
| Properties, attributes | access-control (attributes), text, block-management §6 | `web/src/components/PropertiesPanel.tsx`, `routes/objects.ts` (metadata, commit) | `apps/api/test` |
| Colleagues' edits, change log | performance-and-sync (O) | `routes/objects.ts` (changes), `web/src/map/engine/changePoller.ts`, migration 004 | `apps/api/test` |
| Containers, ports, config | system-architecture | `docker-compose.yml`, `docker/`, `wcad.ps1`, `Makefile` | — |

## Commands (Windows PowerShell; everything runs in Docker)

```powershell
.\wcad.ps1 up            # start the stack, apply migrations
.\wcad.ps1 test          # unit/property/contract tests
.\wcad.ps1 typecheck
.\wcad.ps1 test-workers  # Python tests against PostGIS
.\wcad.ps1 e2e           # Playwright against the running stack
.\wcad.ps1 build-wasm    # Rust cell module -> apps/web/public/cellprep.wasm
.\wcad.ps1 help          # everything else
```

The `Makefile` has the same targets for Linux/macOS.

## Conventions

- **Keep `knowledge/system-architecture.md` current**: any change to containers, ports, volumes,
  databases/roles, proxy paths, environment variables or service-to-service calls updates it in the
  same change (its §9 is the checklist).

- Every source file starts with the proprietary header (`Copyright (C) 2026 Geosoftware Ltd. All
  rights reserved.`, `SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary`). Never add
  copyleft (GPL/AGPL/SSPL) code or dependencies that would link into wCAD; check
  `THIRD-PARTY-LICENSES.md` before adding a dependency.
- No TypeScript parameter properties; use `#private` fields: services and tools run under
  `node --experimental-strip-types`, which erases types but cannot generate the assignment a
  parameter property needs. (This is the one place it is explained; do not repeat it in files.)
- **File size:** keep a file under ~500 lines; `pnpm lint` warns over 600 (blank lines and
  comments not counted). Split a large file along its sections, keeping its public API.
- **Comments:** one header comment per module — what it does, the spec section it follows, what it
  must not do. Then short comments only where the code is not obvious. Refer to specs as
  `spec-name §N` instead of repeating their text, so `grep` finds every place a section is
  implemented.
- **Checks before handing over:** `pnpm typecheck` (packages, tools, tiles, web, API), `pnpm test`,
  `pnpm lint`, `pnpm depcruise`, and the worker tests.
- Authoritative geometry is float64 and travels as EWKB, never WKT (G2). The backdrop (tiles) is
  display-only and is never hit-tested or edited (P1).
- The Rust cell module (`apps/web/wasm/cellprep`) and its JavaScript twin
  (`apps/web/src/data/cellPrep/prepareJs.ts`) write the same bytes: change both or neither, then
  `.\wcad.ps1 build-wasm` and the unit tests.
- The workers' Rust geometry module (`apps/workers/rust/geom`) mirrors `to_wkb`, `lod_geometries`,
  `bounds`, `simplify`, `tessellate_arc` (and Python's `math.hypot`) bit for bit: change both or
  neither; `tests/test_native.py` runs in the workers container.
- Keep non-DOM logic in pure modules with unit tests; cover interaction with Playwright specs in
  `apps/web/e2e`.
- Never report an unmeasured budget as passing.
- Rights are enforced in the database (row-level security as `wcad_app`); never add a code path
  that reads `elements.metadata` or user data as the owner role on behalf of a user.
