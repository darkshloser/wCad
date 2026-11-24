# Performance at scale and background sync — specification

Status: **agreed with the product owner 2026-11-23.**
- Items B and H–P are approved for implementation.
- The local-first editing and offline sync design (§3) is agreed in principle; it is implemented after this round.
- 100M-object tests are **not** run. A 20–30M dummy import file may be prepared later.

Measured numbers belong in the session log of `knowledge/project-status.md`. Never report an
unmeasured budget as passing.

---

## 1. Measuring

- Every API and tile response carries a `Server-Timing` header with two values: `db` (time spent in the database) and `total` (time spent in the service). Tile responses also say whether the tile came from cache.
- The status bar shows, next to the existing fps and tile figures:
  - the last working-copy load: objects, size, total time and the server's share;
  - the 95th-percentile time of API calls.
- The same numbers are in the browser console when F12 is open.

## 2. Items in this round

### B — fewer database round trips
- **One transaction per request.** The rights check and the data query share one transaction, and setting the user's identity costs no extra round trip.
- **Transaction-local identity everywhere.** Saves included, the identity settings never outlive a transaction. This is a prerequisite for a connection pooler (N).
- **Rights cached briefly.** Each user's project rights are remembered for 30 seconds per API instance. The database still enforces rights on every query, so the cache only shortens the friendly 403/404 check.

### H — editing zoom threshold
- Exact objects (the working copy) are loaded only when the area holds at most **20,000 objects** (`WORKING_SET_LIMIT`).
- Above that, the map shows tiles only. The status bar says *"Zoom in to select, snap or edit (more than 20,000 objects in view)"*.
- At that zoom, Select finds nothing and snapping is inactive. Drawing still works, without snapping.
- The server checks the limit with a bounded count that stops at 20,001, so the cost never grows with project size.

### P — prefetch ring (also covers C)
- The working copy covers the view **plus half a view on every side**.
- Panning and zooming inside that area cost no requests.
- When the view leaves the area, only objects in the new area that were **not** in the old one are requested. Objects that are now far away are dropped.
- If the larger area exceeds the limit, just the view is loaded. If even the view exceeds it, the map shows tiles only (H).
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
| `WORKING_SET_LIMIT` | 20,000 objects |
| Prefetch margin | half a view on each side |
| `WARM_MAX_TILES` | 1,024 tiles per prepared zoom level |
| Rights cache | 30 s |
| Change poll | 30 s while visible |
| `CHANGE_RETENTION_DAYS` | 30 |

The architecture budgets (`docs/CAD-GIS-Web-App-Architecture.md` §1) are unchanged.
