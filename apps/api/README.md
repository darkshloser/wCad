# @wcad/api — API service

Node (`--experimental-strip-types`), port 3000, behind `/api`. Every request runs as the user
under row-level security (knowledge/access-control-spec.md).

| File | What is in it |
|---|---|
| `src/main.ts` | Server: configuration from the environment, HTTP, compression, Valkey cell cache, hourly import-file clean-up. |
| `src/app.ts` | `createApi`: sign-in, project rights cache, `inProject` / `withStore`, route wiring, error mapping. |
| `src/routes/context.ts` | `ApiDeps`, `Auth`, `RouteContext` — what every route module receives. |
| `src/routes/account.ts` | `/register`, `/me`, own-data export and erase. |
| `src/routes/projects.ts` | Projects: list, create, open, rename, delete. |
| `src/routes/members.ts` | Members and groups. |
| `src/routes/objects.ts` | Query, working set, exact geometry, snap, count, changes, attributes, commit. |
| `src/routes/cells.ts` | Cells of the editable copy (performance spec S, U, X, Z2, Z5): built in a stream, a cell being built is shared, at most 2 builds at once. |
| `src/routes/blocks.ts` | Block list, definitions, ATTRIB values (Owners). |
| `src/routes/gdpr.ts` | Audit log, personal-data search and erase. |
| `src/routes/imports.ts` | Upload, analysis, start, progress, cancel, undo, file retention. |
| `src/http.ts` | Router, request/response shapes, input checks. |
| `src/cells.ts` | Cell cache (memory / Valkey) and cache keys. |
| `src/csvOptions.ts`, `registration.ts`, `keycloak.ts`, `timing.ts` | CSV options, registration checks, Keycloak admin calls, `Server-Timing`. |

To add a route: put it in the matching `routes/*.ts` (or a new one wired in `app.ts`); use
`ctx.inProject` / `ctx.withStore` with the permission it needs; pass `READ` for read-only work.

Tests: `test/*.test.ts` (unit) and `test/api.integration.test.ts` (PostGIS). Typecheck:
`pnpm --filter @wcad/api typecheck`. The container runs without `--watch` and restarts after a
crash (performance spec Z6): `docker compose restart api` after code changes.
