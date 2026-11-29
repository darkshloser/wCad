# @wcad/tiles — tile service

Node, port 3001, behind `/tile-service`. Serves the grey backdrop as MVT tiles in the project's
CRS; private (token + project permission). Display only — never hit-tested or edited (P1).

| File | What is in it |
|---|---|
| `src/main.ts` | Server: tile requests, cache keys (grid tag, tile epoch, render version), admin endpoints (`/admin/refresh`, `/admin/after-change`, `/admin/prepare`), `Server-Timing`. |
| `src/access.ts` | Token and project permission check per request. |
| `src/cache.ts`, `src/tiers.ts` | Tile cache: Valkey (hot), files (cold), PostGIS on a miss. Tiles are stored gzip-compressed. |
| `src/projects.ts` | Re-exports the project registry from `@wcad/store-postgis`. |

The tile SQL is `packages/store-postgis/src/tileQuery.ts`; the tile scheme is `packages/tiling`.
