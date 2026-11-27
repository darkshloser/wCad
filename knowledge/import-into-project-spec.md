# Import into the current project — specification and implementation plan

Status: **agreed with the product owner 2026-11-24** (after review of the 2026-11-23 proposal).

Decisions already taken by the product owner:

| Question | Decision |
|---|---|
| Formats in the first version | **DXF only.** Other formats are later, separate steps. **CSV/TXT points added 2026-11-27** (§8). |
| File CRS differs from the project's | **The user picks the file's CRS** (we suggest one) and wCAD **reprojects** into the project's CRS during import. |
| Layers | **Match by name, create the missing ones.** The dialog shows which layers are merged and which are new. |
| Undo | **Everyone with edit permission, or any Owner**, may undo an import **at any time**. Objects someone has edited since are listed, and the user decides whether to keep them. Undo does **not** need the uploaded file: imported objects carry their import's id in the database. |
| Visibility while importing | **Progressive**: objects appear as batches are written. |
| Upload size limit | **4 GB** (configurable). |
| Keeping uploaded files | **Deleted at once** when the import succeeded or was cancelled (decision of 2026-11-24, replacing "5 days"). A **failed** import keeps its file **5 days** for a retry; uploads never completed are deleted after **4 hours**. All configurable. |
| Command line | **None** for importing into a project: an import must know the signed-in user and their rights. (The existing `wcad.ps1 import`, which creates a new project for operators, is unchanged.) |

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
- **Who:** everyone with edit permission in the project (Editors), or any Owner.
- **When:** at any time.
- **If some imported objects were edited since** (moved, re-attributed), the dialog says so before removing anything, e.g. "1,204 of these objects have been edited since the import". The user then chooses:
  - **Remove all**;
  - or **Remove only unedited objects, keep the 1,204 edited**.
- **What it does:** objects are removed the same way as a delete (soft delete with change history), so it is audited and shows up for colleagues like any other change.
- **After an undo:** the import shows as *Undone* in the history and can't be undone twice. Cancelling a running import undoes whatever part had already been written.
- **No file needed:** undo works from the import id stored with every imported object, even after the uploaded file has been deleted.

## 2. Rules

1. **Rights:**
   - Uploading, importing, cancelling and undoing need *edit* in the project; Owners have it.
   - Enforced in the database (RLS and definer functions), as everywhere else.
2. **One import at a time per project.** A second one waits in the queue, and the dialog shows "waiting for the current import".
3. **Size limit:** `IMPORT_MAX_BYTES`, default 4 GB. Above it, the user is asked to split the file.
4. **Reconciliation:** imported + skipped + failed = objects in the file, exactly as today. An import that doesn't add up fails instead of reporting success.
5. **Attributes:** read from XDATA `WCAD`, as today. With "do not import attributes", they're dropped.
6. **Layers:**
   - Matching is by name, ignoring case and surrounding spaces.
   - The file's layer `0` goes onto the project's default layer.
   - New layers are created with the project's default style.
7. **Uploaded files** (settings of the API and workers, see `.env.example`):

   | Outcome | File |
   |---|---|
   | Import succeeded | **Deleted at once**, after the result is saved |
   | Import cancelled | **Deleted at once** |
   | Import failed | Kept `IMPORT_FILE_RETENTION_DAYS` (5) for a retry, then deleted |
   | Checked but never started | Kept `IMPORT_FILE_RETENTION_DAYS` (5) after the check, then deleted |
   | Upload never completed | Deleted after `UPLOAD_INCOMPLETE_HOURS` (4) |
   | Project deleted | Deleted with it |

   | Setting | Default | Meaning |
   |---|---|---|
   | `IMPORT_DELETE_FILE_ON_SUCCESS` | true | Delete the file as soon as the import succeeded or was cancelled |
   | `IMPORT_FILE_RETENTION_DAYS` | 5 | Days the file of a failed (or never started) import is kept |
   | `UPLOAD_INCOMPLETE_HOURS` | 4 | Hours after which an upload that was never completed is deleted |
   | `IMPORT_MAX_BYTES` | 4 GB | Largest file accepted |

   - **Deleting is two steps:** the file is removed first, then the record is updated. If removing fails, the record keeps the path and the hourly clean-up deletes the file, so no file is ever left behind untracked.
   - **Undo never needs the file.**
   - **Data protection:** the files hold the customer's data and are covered by the same GDPR erasure as the project.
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
| POST | `/uploads` | Start an upload: name, size → upload id, largest part allowed (8 MB) |
| PUT | `/uploads/:uid/parts?offset=N` | One part, raw bytes, of any size up to the limit, at byte `N`; its SHA-256 in `x-chunk-sha256`. The server refuses a damaged part. |
| GET | `/uploads/:uid` | The byte ranges the server has (`parts`), so a client can resume |
| POST | `/uploads/:uid/complete` | Server checks every chunk is present and the size, joins them into the file (recording the whole file's SHA-256), starts the analysis → import id |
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
  - `auth/upload.ts` and `auth/uploadPlan.ts`: resumable, **adaptive** upload (2026-11-26).
    - Three parts in flight, sent with XMLHttpRequest for live progress.
    - Parts start at 1 MB and double, up to 8 MB, while each arrives within 2 s.
    - A part with no progress for 60 s is cancelled and sent again at half the size, down to 256 KB.
    - Each part's SHA-256 is checked by the server.
    - Speed is averaged over the last 5 s; the dialog shows "measuring speed…" until it is known.
    - Why: in a Brave setup on Windows, 8 MB request bodies stalled while small ones passed.
  - `import/importRules.ts` (pure: CRS suggestion ranking, layer match, size checks — unit tested).
- **Top bar:** a progress chip.
- **Engine:** "extent changed" handling (rebuild the backdrop with the new grid).

### 5.5 Command line
None for importing into a project (decision of 2026-11-24): the import must run for a signed-in
user whose rights are checked.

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
| 9 | Docs | README, architecture, `.env.example` | — |
| 10 | Measurement | Import `attributes-1m.dxf` into an existing project with editors working; record time, peak memory, tile refresh | Numbers in the session log, never assumed |

Steps 1–4 and 7 give a usable feature (same-CRS import into a project). Steps 5, 6 and 8
complete it as agreed.

## 7. Settled and still open

Settled on 2026-11-24:
- visibility while importing is progressive;
- the upload size limit is 4 GB;
- uploaded files are kept for 5 days.

Still open: a per-layer "skip this layer" option. Not in this version; the layer plan is
read-only (match by name).

---

## 8. CSV / TXT point import (agreed 2026-11-27)

Proposal by the product owner (screenshots of 2026-11-27) with these decisions:

| Question | Decision |
|---|---|
| Entry point | **One Import button** for every format. The user first picks the format (DXF, CSV/TXT; later LandXML, GeoPackage, …), then that format's dialog opens. DXF keeps everything it does today. |
| What a row becomes | **A point only.** Every other column (ID, description, code, …) becomes an **attribute** of the point, named after its column. No text labels. |
| Duplicates | **Same coordinates** within a tolerance (default **1 mm**, in the project's units, after transformation). The user chooses: **keep all**, **keep the first**, or **skip all** points of a duplicate group. |
| Invalid rows | Default **skip and report**: valid rows are imported, invalid ones listed with row number and reason, with a downloadable error report. The user may switch to **reject the whole file**. |
| Value formats | Plain decimals, **decimal comma** (`468250,50`) and, for longitude/latitude, **degrees-minutes-seconds** (`24°44'42.4"E`, `24 44 42.4`, `N42.1352`). Thousands separators are not accepted. |

### 8.1 The wizard
1. **File and format:**
   - separator: auto-detected (comma, semicolon, tab, pipe, spaces) or chosen, including a custom character;
   - text qualifier: `"`, `'` or none;
   - encoding: auto-detected (byte-order mark, then valid UTF-8, else Windows-1251), or chosen: UTF-8, Windows-1251, Windows-1252, ISO-8859-1, ISO-8859-5, UTF-16;
   - decimal separator: `.` or `,` (auto-detected);
   - first row contains headers (auto-detected); skip empty rows (on).
   - The preview (first 20 rows) updates at once when any option changes. It is read in the browser from the start of the file while the file uploads in the background.
2. **Columns:** each column gets a role: **X**, **Y**, **Z**, **Point ID**, **Description**, **Attribute** or **Skip**.
   - Roles are suggested from column names (X/East/Easting/E, Y/North/Northing/N, Z/H/Elevation/Height, Lon/Long/Longitude, Lat/Latitude, ID/PointID/Name/No, Description/Code, and Bulgarian equivalents). The user can always change them.
   - Names never decide what the numbers mean: **X is not assumed to be longitude, nor Y latitude.** In Bulgarian practice X is often the northing. When the sample falls outside the chosen CRS's area but would fit with X and Y swapped, the wizard says so and offers **Swap X and Y**.
3. **Coordinates and target:**
   - **Source CRS:** chosen by the user, from the registry or any EPSG code. A Lon/Lat column pair suggests EPSG:4326, but nothing is assumed from the numbers alone.
   - **Destination:** always the project's CRS (one CRS per project); the import transforms when they differ. The source CRS is recorded with the import.
   - **Layer:** an existing layer, or a new one (default: the file name).
   - Duplicates (mode and tolerance), invalid rows (skip and report / reject the file).
4. **Validation:** a full pass over the whole file on the server, with the options above, before anything is written:
   - total, valid, invalid and duplicate records; the points' extent; points outside the source CRS's area of use;
   - the first 100 invalid rows with reasons, and the **full error report** (CSV: row, reason, original line) to download.
   - Changing an option and validating again is allowed until the import starts.
5. **Import:** the valid records are imported as points, in the background, with the same progress chip, history, cancel and **Undo** as DXF. The view then shows the imported points.

### 8.2 What makes a row invalid
- a row too short to have its X or Y column; X or Y empty or not a number (in the chosen decimal format / DMS);
- longitude outside ±180 or latitude outside ±90 for a geographic source CRS;
- a point that cannot be transformed into the project's CRS.
- An empty Z is allowed (the point has no height); a Z that is present but not a number makes the row invalid.

### 8.3 Technical notes
- `imports.format` (`dxf` | `csv`) and the CSV options in `imports.options` (migration 009). `.csv`, `.txt` and `.tsv` files are CSV imports.
- A CSV upload is `ready` without a scan; `POST …/imports/:iid/analyse` with the options queues a `csv-analyse` job (status *analysing*, then *ready* with the validation summary in `analysis`). Start queues `csv-import`, which counts as an import for "one import per project".
- The worker writes the error report next to the upload (`<upload>.errors.csv`); `GET …/imports/:iid/error-report` downloads it. It is deleted with the upload.
- The browser preview (`apps/web/src/import/csv.ts`) and the worker (`csv_import.py`) parse with the same rules; both run the shared cases in `apps/workers/tests/data/csv_cases.json`.
- Not in this version: point symbol choice (points use the layer's point style), building lines from point codes, thousands separators.

