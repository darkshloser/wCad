# Import into the current project — specification and implementation plan

Status: **proposed 2026-11-23, awaiting the product owner's approval.** Becomes the agreed spec
once approved; until then nothing here is implemented.

Decisions already taken by the product owner:

| Question | Decision |
|---|---|
| Formats in the first version | **DXF only.** Other formats are later, separate steps. |
| File CRS differs from the project's | **The user picks the file's CRS** (we suggest one) and wCAD **reprojects** into the project's CRS during import. |
| Layers | **Match by name, create the missing ones.** The dialog shows which layers are merged and which are new. |
| Undo | **The importer or any Owner** may undo an import **at any time**. Objects someone has edited since are listed, and the user decides whether to keep them. |

Related specs: `access-control-spec.md` (rights), `performance-and-sync-spec.md` (change log,
tiles, working copy), `system-architecture.md` (containers, flows).

---

## 1. What the user sees

### 1.1 Starting an import
- **Where:**
  - A **Project ▸ Import into this project…** menu item, shown to Owners and Editors (the people with *Create, edit and delete objects*).
  - Dragging a `.dxf` file onto the map opens the same dialog.
- **Step 1 — Upload:**
  - A progress bar shows MB sent, speed and time left.
  - The upload survives a dropped connection or a laptop going to sleep, and resumes where it stopped.
  - Cancel stops it and deletes what was uploaded.
- **Step 2 — Checking the file:** a quick scan of the file shows:
  - number of objects by type, and the types that won't be imported, with counts;
  - the file's layers with object counts, each marked **merged** (the name already exists in the project) or **new**;
  - whether the objects carry attributes, and how many fields;
  - the file's extent.
- **Step 3 — Options:**
  - **Coordinate system of the file:**
    - The dialog proposes one: the systems whose area contains the file's extent, best match first.
    - When several fit (EPSG:32635 and EPSG:7801 both contain 500,000 / 4,650,000), the user has to confirm; no import starts on a guess.
    - When the file's CRS differs from the project's, the dialog says the data will be transformed and shows the largest expected distortion, e.g. "circles change by at most 0.8 mm".
  - **Attributes:** import them or not (on by default when the file has them).
  - **Layers:** the merged/new list from step 2, read-only in this version.
- **Step 4 — Import:**
  - Runs in the background. The dialog can be closed, and the user keeps working.
  - A progress chip in the top bar shows "Importing survey-0412.dxf — 34 %". Clicking it reopens the progress view: stage, objects done, time left, and a **Cancel** button.

### 1.2 When it finishes
- **A report:**
  - imported / skipped (by type) / failed (with the first 100 reasons);
  - objects with attributes;
  - the transformation used;
  - duration.
- **For everyone in the project:** the new objects appear without a reload, both for the importer and for colleagues who have the project open (the change check picks them up).
- **A history:** each project keeps a list of its imports (Project ▸ Imports): file, size, who, when, counts, status, with **Undo import** next to each.

### 1.3 Undo import
- **Who:** the person who ran the import, or any Owner.
- **When:** at any time.
- **If some imported objects were edited since** (moved, re-attributed), the dialog says so before removing anything, e.g. "1,204 of these objects have been edited since the import". The user then chooses:
  - **Remove all**;
  - or **Remove only unedited objects, keep the 1,204 edited**.
- **What it does:** objects are removed the same way as a delete (soft delete with change history), so it is audited and shows up for colleagues like any other change.
- **After an undo:** the import shows as *Undone* in the history and can't be undone twice. Cancelling a running import undoes whatever part had already been written.

## 2. Rules

1. **Rights:**
   - Uploading and importing need *edit* in the project.
   - Undo needs to be the importer or have *manage* (Owner).
   - Enforced in the database (RLS and definer functions), as everywhere else.
2. **One import at a time per project.** A second one waits in the queue, and the dialog shows "waiting for the current import".
3. **Size limit:** `IMPORT_MAX_BYTES`, default 4 GB. Above it, the user is asked to split the file.
4. **Reconciliation:** imported + skipped + failed = objects in the file, exactly as today. An import that doesn't add up fails instead of reporting success.
5. **Attributes:** read from XDATA `WCAD`, as today. With "do not import attributes", they're dropped.
6. **Layers:**
   - Matching is by name, ignoring case and surrounding spaces.
   - The file's layer `0` goes onto the project's default layer.
   - New layers are created with the project's default style.
7. **Uploaded files:**
   - Kept for **30 days** after the import (`IMPORT_FILE_RETENTION_DAYS`), so a failed import can be retried and the source can be checked, then deleted.
   - Uploads never completed are deleted after 24 hours.
   - The files hold the customer's data and are covered by the same GDPR erasure as the project.
8. **Audit entries:** `import.started`, `import.completed`, `import.failed`, `import.undone`.

## 3. Coordinate transformation

- **Points, lines, polylines and polygons:** every vertex is transformed with PROJ (pyproj, already in the workers) at full float64.
- **Circles and arcs:**
  - The centre is transformed; the radius is scaled by the local scale factor; the angles are rotated by the local grid convergence.
  - If the transformation distorts the curve by more than **1 mm** (checked at 8 points around it), it is stored as a polyline instead, and the report counts these.
- **Block insertions:** the insertion point is transformed. Rotation and scale are adjusted by convergence and scale factor at that point; block definitions themselves are unchanged.
- **Texts:** the position is transformed and the rotation adjusted.
- **No transformation:** when the file's CRS equals the project's, coordinates are taken as they are, bit-exactly (G2).
- **Tested against PROJ:** transformed coordinates agree to within 1 mm on the existing `crs-points.json` parity fixture.

## 4. Behaviour of the rest of the system

- **Visibility while importing:**
  - Objects appear progressively as batches are written. In the usual case they arrive in a new area or on new layers, and a "being imported" state costs a second write of every row.
  - Tiles and colleagues' screens are refreshed once, at the end, so nobody sees a half-drawn tile pyramid flicker.
  - *(Alternative if preferred: keep them hidden until the end — slower, see §7.)*
- **Change log:**
  - One bulk change at the end, so open clients reload their working copy.
  - An undo is also one bulk change.
- **Project extent and tile grid:**
  - The tile grid is anchored on the project extent. An import that grows the extent therefore changes the grid.
  - In that case the project's tiles are rebuilt: zoomed-out levels are prepared in the background, detailed ones are built on request.
  - Open clients get a **"project extent changed — reload"** signal in the change check and rebuild their map without the user reloading the page.
  - An import inside the existing extent only refreshes the tiles it touches.
- **Map order (performance item K):** the CLUSTER rewrite is **not** run automatically after an import into a live project, because it locks the project. The report suggests `wcad.ps1 optimize` when the import added more than 20 % to the project.
- **Prepared tiles (item L):** re-prepared for the import's extent at the end.

## 5. Technical design

### 5.1 Data model (migration 005)
- **`imports` table:** one row per import.
  - Identity: `id`, `project_id`, `job_id`.
  - File: `file_name`, `file_bytes`, `file_sha256`, `upload_path`.
  - Transformation: `source_crs`, `target_crs`.
  - `options` (jsonb: attributes on/off, layer plan).
  - Status: `status` (uploading, analysing, ready, queued, running, succeeded, failed, cancelled, undone) and `report` (jsonb).
  - Who and when: `created_by`, `created_at`, `finished_at`, `undone_by`, `undone_at`.
  - RLS: readable with *view*; created and changed only through definer functions that check the rules above.
- **`elements.import_id bigint`:**
  - Set by the importer.
  - Partial index `WHERE import_id IS NOT NULL`, so undo finds an import's objects without a scan.
  - Edited since import = `version > 1`.
- **`uploads` table** (resumable upload state):
  - `id` (random), `project_id`, `created_by`;
  - `size`, `sha256` expected, `received` (bitmap of chunks or byte count), `expires_at`.

### 5.2 API (all under `/api/projects/:id`)

| Method | Path | Purpose |
|---|---|---|
| POST | `/uploads` | Start an upload: name, size, sha256 → upload id, chunk size (8 MB) |
| PUT | `/uploads/:uid/chunks/:n` | One chunk, raw bytes (not JSON; the 10 MB JSON limit stays) |
| GET | `/uploads/:uid` | Which chunks the server has, so a client can resume |
| POST | `/uploads/:uid/complete` | Server checks size + sha256, moves the file to the object store, starts the analysis → import id |
| GET | `/imports` | Project import history |
| GET | `/imports/:iid` | Status, progress, analysis result, report |
| POST | `/imports/:iid/start` | Options (source CRS, attributes) → queued |
| POST | `/imports/:iid/cancel` | Cancel a queued or running import |
| GET | `/imports/:iid/undo-preview` | How many objects, how many edited since |
| POST | `/imports/:iid/undo` | `{ keepEdited: boolean }` → queued undo |

- **Progress:** read by polling `GET /imports/:iid` every 2 s while the dialog or chip is visible; push notifications are left for real-time collaboration (Phase 7).
- **Files:** stored on the `objectstore` volume under `uploads/<project>/<upload-id>.dxf`. That volume is already mounted in api, tiles and workers.

### 5.3 Workers
- **New job kinds:**
  - **`dxf-analyse`:** a fast tag-level scan with no geometry building. It counts types and layers, finds the extent, samples the attribute fields and suggests CRSs.
  - **`dxf-import`** (existing): extended with `import_id`, the source and target CRS (a reprojection step in the mapper), the layer plan, and attributes on/off.
  - **`import-undo`:** soft-deletes the import's objects in batches of 50,000, optionally keeping edited ones, then logs one bulk change.
- **At the end of every job:**
  - a bulk change in the change log;
  - tiles refreshed over the affected extent;
  - extent recomputed, with a grid-change signal when it changed;
  - the report written to `imports`.
- **Already in place:** resume after a worker crash (checkpoints), and one import per project at a time (a claim check in the queue).

### 5.4 Web client
- **New modules:**
  - `shell/ImportDialog.tsx` (the four steps);
  - `shell/ImportsPanel.tsx` (history, undo);
  - `auth/upload.ts` (chunked, resumable upload with SHA-256 computed in a worker; three chunks in flight);
  - `import/importRules.ts` (pure: CRS suggestion ranking, layer match, size checks — unit tested).
- **Top bar:** a progress chip.
- **Engine:** "extent changed" handling (rebuild the backdrop with the new grid).

### 5.5 Command line
`.\wcad.ps1 import -File … -Project <id> -Crs EPSG:xxxx` imports into an existing project through the same job, for administrators and scripted loads. Without `-Project` it still creates a new project, as today.

## 6. Implementation steps

Each step ends with its tests passing and `system-architecture.md` / `project-status.md` updated.

| # | Step | Contents | Tests |
|---|---|---|---|
| 1 | Data model and rights | Migration 005: `imports`, `uploads`, `elements.import_id`, definer functions, RLS, audit actions | RLS matrix: editor may import, viewer may not; undo by importer/owner only |
| 2 | Resumable upload | API endpoints, raw-body chunk route, sha256 check, expiry clean-up; `upload.ts` in the browser | Unit: chunk plan and resume. Integration: interrupted upload resumes; wrong hash rejected; size limit |
| 3 | Analysis | `dxf-analyse` job, fast scan, CRS suggestion (geo-core registry areas) | Python: counts match the full importer on fixtures. Unit: suggestion ranking for overlapping systems |
| 4 | Import into an existing project | Job extended: `import_id`, layer plan, attributes switch, one import per project | Python: layer merge/create, attributes off, reconciliation unchanged, resume mid-import |
| 5 | Reprojection | Transform step for vertices, curves (scale and convergence, 1 mm rule), inserts, texts | Python: agreement with PROJ ≤ 1 mm on the parity fixture; curve fallback counted |
| 6 | Finishing | Bulk change, tile refresh over the extent, extent-change signal, prepared levels, report | Integration: change check reports reload; the client rebuilds the grid on extent change |
| 7 | Dialog and progress | `ImportDialog`, top-bar chip, report view | Playwright: import `tiny.dxf` into a project end to end; cancel during upload |
| 8 | History and undo | `ImportsPanel`, undo preview, undo job, cancel = undo | Integration: undo all / keep edited; can't undo twice. Playwright: undo removes the objects |
| 9 | Command line and docs | `wcad.ps1 import -Project -Crs`, Makefile, README, architecture | — |
| 10 | Measurement | Import `attributes-1m.dxf` into an existing project with editors working; record time, peak memory, tile refresh | Numbers in the session log, never assumed |

Steps 1–4 and 7 give a usable feature (same-CRS import into a project). Steps 5, 6 and 8
complete it as agreed.

## 7. Still open (small, can be decided during implementation)

1. **Visibility while importing:** progressive (proposed) or all at once at the end. All-at-once
   writes every row twice and roughly doubles import time.
2. **Upload size limit:** 4 GB proposed.
3. **Keeping uploaded files:** 30 days proposed. Shorter means less disk and less personal data
   held; longer allows re-running an import later.
4. **Layer plan:** read-only in this version (match by name, as decided). A per-layer "skip this
   layer" option could be added cheaply in step 7 if wanted.
