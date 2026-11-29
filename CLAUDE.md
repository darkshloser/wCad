# CLAUDE.md

Guidance for Claude when working in this repository.

## Project

**wCAD** — a browser-based CAD/GIS application (OpenLayers client, PostGIS backend, Python import
workers), designed for millions of CAD objects and 50–500 users. Delivered as a hosted service (SaaS) by
Geosoftware Ltd. **Proprietary and confidential — all rights reserved** (see `LICENSE`); free to use
during the current phase, paid subscription later.

## Specifications (read before changing related code)

**Start every session by reading [knowledge/project-status.md](knowledge/project-status.md)** —
current phase, open items, known limitations and a session log. Update it before ending a session
that changed any of those.

| Topic | File |
|---|---|
| Project status, open items, handoff | [knowledge/project-status.md](knowledge/project-status.md) |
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

- `apps/web` — React + OpenLayers client. `src/map/engine.ts` owns the map; `src/map/toolRules.ts`
  holds DOM-free tool rules (unit-tested).
- `apps/tiles` — MVT tile service (private: token + project permission). `apps/api` — API (auth,
  projects, members, objects, registration, GDPR). `packages/access` — permissions, token checks,
  user-scoped DB access. `docker/keycloak` — identity provider realm.
- `apps/workers` — Python import workers (PostgreSQL job queue, streaming DXF import).
- `packages/geo-core`, `store-contract`, `store-postgis`, `tiling` — shared libraries.
- `tools/` — fixtures, seed loader, benchmarks. `docker/` — images, schema and migrations.

## Commands (Windows PowerShell; everything runs in Docker)

```powershell
.\wcad.ps1 up            # start the stack, apply migrations
.\wcad.ps1 test          # unit/property/contract tests
.\wcad.ps1 typecheck
.\wcad.ps1 test-workers  # Python tests against PostGIS
.\wcad.ps1 e2e           # Playwright against the running stack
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
- No TypeScript parameter properties; use `#private` fields (tools run under
  `node --experimental-strip-types`).
- Authoritative geometry is float64 and travels as EWKB, never WKT (G2). The backdrop (tiles) is
  display-only and is never hit-tested or edited (P1).
- Keep non-DOM logic in pure modules with unit tests; cover interaction with Playwright specs in
  `apps/web/e2e`.
- Never report an unmeasured budget as passing.
- Rights are enforced in the database (row-level security as `wcad_app`); never add a code path
  that reads `elements.metadata` or user data as the owner role on behalf of a user.
