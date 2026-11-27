// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { PoolClient } from 'pg';
import type { Permission } from '@wcad/access';
import { sanitizeCsvOptions } from './csvOptions.ts';
import { type ApiRequest, type ApiResponse, HttpError, type Router, idParam, obj, ok } from './http.ts';

/**
 * Import into the current project (knowledge/import-into-project-spec.md): resumable upload,
 * analysis, start, progress, cancel, history and undo. The database functions of migration 005
 * check "edit" themselves; the routes check first for a clear 403/404.
 */

export interface ImportSettings {
  /** Root of the object store volume; uploads live under `uploads/<project>/`. */
  readonly objectStore: string;
  /** Largest accepted file (spec §2.3), default 4 GB. */
  readonly maxBytes: number;
  readonly chunkBytes: number;
  /** Delete the uploaded file once its import succeeded or was cancelled (spec §2.7; default on). */
  readonly deleteWhenDone?: boolean;
}

export const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024;

type InProject = <T>(
  auth: unknown,
  projectId: string,
  perm: Permission,
  fn: (c: PoolClient) => Promise<T>,
  opts?: { readOnly?: boolean },
) => Promise<T>;
type Authed = (h: (req: ApiRequest, auth: unknown) => Promise<ApiResponse>) => (req: ApiRequest) => Promise<ApiResponse>;

const UPLOAD_ID = /^[A-Za-z0-9_-]{16,64}$/;

export function uploadDir(store: string, projectId: string, uploadId: string): string {
  return join(store, 'uploads', projectId, uploadId);
}
/** The joined file: `<upload>.dxf` or `<upload>.csv` by import format (spec §8.3). */
export function uploadFile(store: string, projectId: string, uploadId: string, format: ImportFormat = 'dxf'): string {
  return join(store, 'uploads', projectId, `${uploadId}.${format}`);
}
/** A CSV check's full error report, written by the worker next to the upload. */
export function errorReportFile(store: string, projectId: string, uploadId: string): string {
  return join(store, 'uploads', projectId, `${uploadId}.errors.csv`);
}

export type ImportFormat = 'dxf' | 'csv';
/** .csv, .txt and .tsv are point files (import spec §8); the database applies the same rule. */
export function importFormat(fileName: string): ImportFormat {
  return /\.(csv|txt|tsv)$/i.test(fileName) ? 'csv' : 'dxf';
}
const PART = /^part-(\d{13})-(\d{9})$/;
const partName = (offset: number, length: number) => `part-${String(offset).padStart(13, '0')}-${String(length).padStart(9, '0')}`;

/** A received piece of an upload: `length` bytes starting at byte `offset` of the file. */
export interface Part {
  readonly offset: number;
  readonly length: number;
}

/**
 * How the received parts make up the file (import spec §5.2): parts are addressed by byte offset
 * and may have any size up to the limit, so the browser can change the part size during an upload
 * (smaller when a connection stalls). Parts may overlap — a part that was given up on can still
 * arrive after its range was re-sent in smaller pieces; the bytes are the same file either way.
 *
 * Returns the pieces to copy, in order, or the first gap when something is missing.
 */
export function joinPlan(
  parts: readonly Part[],
  fileBytes: number,
): { ok: true; pieces: Array<Part & { skip: number }> } | { ok: false; gapAt: number } {
  const sorted = [...parts].sort((a, b) => a.offset - b.offset || b.length - a.length);
  const pieces: Array<Part & { skip: number }> = [];
  let pos = 0;
  for (const p of sorted) {
    if (pos >= fileBytes) break;
    const end = p.offset + p.length;
    if (end <= pos) continue; // entirely covered already
    if (p.offset > pos) return { ok: false, gapAt: pos };
    pieces.push({ ...p, skip: pos - p.offset });
    pos = end;
  }
  return pos >= fileBytes ? { ok: true, pieces } : { ok: false, gapAt: pos };
}

/** A safe display name: the base name only, no control characters, a supported extension. */
export function cleanFileName(raw: unknown): string {
  const name = String(raw ?? '')
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!name || name.length > 255) throw new HttpError(400, 'bad_request', 'A file name is required.');
  if (!/\.(dxf|csv|txt|tsv)$/i.test(name)) throw new HttpError(400, 'bad_request', 'DXF, CSV, TXT and TSV files can be imported.');
  return name;
}

const IMPORT_COLUMNS = (r: Record<string, unknown>) => ({
  id: String(r['id']),
  fileName: r['file_name'],
  fileBytes: Number(r['file_bytes']),
  status: r['status'],
  analysis: r['analysis'] ?? null,
  options: r['options'] ?? {},
  sourceCrs: r['source_crs'] ?? null,
  targetCrs: r['target_crs'],
  report: r['report'] ?? null,
  cancelRequested: r['cancel_requested'] === true,
  fileKept: r['file_kept'] === true,
  createdBy: String(r['created_by']),
  createdByName: r['created_by_name'] ?? null,
  createdAt: r['created_at'],
  startedAt: r['started_at'] ?? null,
  finishedAt: r['finished_at'] ?? null,
  undoneByName: r['undone_by_name'] ?? null,
  undoneAt: r['undone_at'] ?? null,
  progress: { stage: r['stage'] ?? null, done: Number(r['done'] ?? 0), total: Number(r['total'] ?? 0) },
  format: r['format'] === 'csv' ? 'csv' : 'dxf',
});

export function addImportRoutes(router: Router, authed: Authed, inProject: InProject, settings: ImportSettings): void {
  const store = settings.objectStore;

  async function uploadRow(auth: unknown, projectId: string, uploadId: string) {
    if (!UPLOAD_ID.test(uploadId)) throw new HttpError(404, 'not_found', 'Upload not found.');
    const row = await inProject(auth, projectId, 'edit', async (c) =>
      (await c.query('SELECT file_name, file_bytes, chunk_bytes, status FROM uploads WHERE id = $1 AND project_id = $2', [uploadId, projectId])).rows[0],
    );
    if (!row) throw new HttpError(404, 'not_found', 'Upload not found.');
    return {
      fileBytes: Number(row.file_bytes),
      chunkBytes: Number(row.chunk_bytes),
      status: String(row.status),
      format: importFormat(String(row.file_name)),
    };
  }

  async function receivedParts(projectId: string, uploadId: string): Promise<Part[]> {
    try {
      return (await readdir(uploadDir(store, projectId, uploadId)))
        .map((f) => PART.exec(f))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => ({ offset: Number(m[1]), length: Number(m[2]) }))
        .sort((a, b) => a.offset - b.offset);
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------------------- upload

  router.add('POST', '/projects/:id/uploads', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const b = obj(req.body);
    const name = cleanFileName(b['name']);
    const size = Number(b['size']);
    if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, 'bad_request', 'size must be the file size in bytes.');
    if (size > settings.maxBytes) {
      throw new HttpError(413, 'too_large', `The file is larger than ${Math.round(settings.maxBytes / 1024 ** 3)} GB. Split it into smaller files.`);
    }
    const uploadId = randomBytes(18).toString('base64url');
    await inProject(auth, projectId, 'edit', (c) =>
      c.query('SELECT app_create_upload($1, $2, $3, $4, $5)', [projectId, uploadId, name, size, settings.chunkBytes]),
    );
    await mkdir(uploadDir(store, projectId, uploadId), { recursive: true });
    return ok({ id: uploadId, maxPartBytes: settings.chunkBytes }, 201);
  }));

  router.add('GET', '/projects/:id/uploads/:uid', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const uploadId = req.params['uid']!;
    const u = await uploadRow(auth, projectId, uploadId);
    return ok({
      status: u.status,
      size: u.fileBytes,
      maxPartBytes: u.chunkBytes,
      parts: (await receivedParts(projectId, uploadId)).map((p) => [p.offset, p.length]),
    });
  }));

  // One part, raw bytes, at byte `offset` of the file; any size up to the limit, so the browser can
  // adapt it to the connection. Its SHA-256 (hex) comes in x-chunk-sha256 and must match, so a
  // part damaged on the way is refused and sent again instead of corrupting the file.
  router.add('PUT', '/projects/:id/uploads/:uid/parts', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const uploadId = req.params['uid']!;
    const offset = Number(req.query.get('offset'));
    const u = await uploadRow(auth, projectId, uploadId);
    if (u.status !== 'uploading') throw new HttpError(409, 'conflict', `This upload is ${u.status}.`);
    const body = req.body;
    if (!(body instanceof Uint8Array) || body.length === 0) throw new HttpError(400, 'bad_request', 'Send the part as application/octet-stream.');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + body.length > u.fileBytes) {
      throw new HttpError(400, 'bad_request', 'The part lies outside the file.');
    }
    if (body.length > u.chunkBytes) throw new HttpError(413, 'too_large', `A part may be at most ${u.chunkBytes} bytes.`);
    const expected = String(req.headers['x-chunk-sha256'] ?? '').toLowerCase();
    const actual = createHash('sha256').update(body).digest('hex');
    if (expected !== actual) throw new HttpError(422, 'checksum', `The part at ${offset} arrived damaged; send it again.`);
    const dir = uploadDir(store, projectId, uploadId);
    const name = partName(offset, body.length);
    await writeFile(join(dir, `${name}.tmp`), body);
    await rename(join(dir, `${name}.tmp`), join(dir, name));
    return ok({ offset, length: body.length });
  }));

  router.add('POST', '/projects/:id/uploads/:uid/complete', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const uploadId = req.params['uid']!;
    const u = await uploadRow(auth, projectId, uploadId);
    if (u.status !== 'uploading') throw new HttpError(409, 'conflict', `This upload is ${u.status}.`);
    const plan = joinPlan(await receivedParts(projectId, uploadId), u.fileBytes);
    if (!plan.ok) throw new HttpError(409, 'incomplete', `Data from byte ${plan.gapAt} on is still missing.`);

    // Join the parts into the file, hashing it on the way.
    const dir = uploadDir(store, projectId, uploadId);
    const target = uploadFile(store, projectId, uploadId, u.format);
    const hash = createHash('sha256');
    const out = createWriteStream(`${target}.part`);
    for (const piece of plan.pieces) {
      await pipeline(
        createReadStream(join(dir, partName(piece.offset, piece.length)), { start: piece.skip }),
        async function* (source) {
          for await (const chunk of source) {
            hash.update(chunk as Buffer);
            yield chunk;
          }
        },
        out,
        { end: false },
      );
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    if ((await stat(`${target}.part`)).size !== u.fileBytes) {
      await rm(`${target}.part`, { force: true });
      throw new HttpError(409, 'incomplete', 'The joined file has the wrong size; upload it again.');
    }
    await rename(`${target}.part`, target);
    const sha256 = hash.digest('hex');
    const importId = await inProject(auth, projectId, 'edit', async (c) =>
      String((await c.query('SELECT app_complete_upload($1, $2, $3) AS id', [uploadId, target, sha256])).rows[0].id),
    );
    await rm(dir, { recursive: true, force: true });
    return ok({ importId, sha256 }, 201);
  }));

  // ---------------------------------------------------------------------------- imports

  router.add('GET', '/projects/:id/imports', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const rows = await inProject(auth, projectId, 'view', async (c) => (await c.query('SELECT * FROM app_import_rows($1)', [projectId])).rows, {
      readOnly: true,
    });
    return ok({ imports: rows.map(IMPORT_COLUMNS) });
  }));

  router.add('GET', '/projects/:id/imports/:iid', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const importId = idParam(req.params['iid'], 'import id');
    const row = await inProject(auth, projectId, 'view', async (c) => (await c.query('SELECT * FROM app_import_rows($1, $2)', [projectId, importId])).rows[0], {
      readOnly: true,
    });
    if (!row) throw new HttpError(404, 'not_found', 'Import not found.');
    return ok(IMPORT_COLUMNS(row));
  }));

  // The project's layers, for choosing an import's target layer (spec §8.1 step 3).
  router.add('GET', '/projects/:id/layers', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const rows = await inProject(
      auth,
      projectId,
      'view',
      async (c) => (await c.query('SELECT id::text AS id, name FROM layers WHERE project_id = $1 ORDER BY lower(name)', [projectId])).rows,
      { readOnly: true },
    );
    return ok({ layers: rows });
  }));

  // CSV: check the whole file with the user's options (spec §8.1 step 4); again with other
  // options until the import starts.
  router.add('POST', '/projects/:id/imports/:iid/analyse', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const importId = idParam(req.params['iid'], 'import id');
    const b = obj(req.body);
    const crs = String(b['sourceCrs'] ?? '');
    if (!/^EPSG:\d{4,6}$/.test(crs)) throw new HttpError(400, 'bad_request', 'Choose the coordinate system of the file.');
    const options = sanitizeCsvOptions(b['options']);
    await inProject(auth, projectId, 'edit', async (c) => {
      await own(c, projectId, importId);
      await c.query('SELECT app_analyse_import($1, $2, $3)', [importId, crs, JSON.stringify(options)]);
    });
    return ok({ status: 'analysing' });
  }));

  // The full list of invalid rows of a CSV check, as CSV (row, reason, original line).
  router.add('GET', '/projects/:id/imports/:iid/error-report', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const importId = idParam(req.params['iid'], 'import id');
    const uploadId = await inProject(auth, projectId, 'edit', async (c) => {
      await own(c, projectId, importId);
      return (await c.query('SELECT upload_id FROM imports WHERE id = $1', [importId])).rows[0]?.upload_id as string | null;
    });
    if (!uploadId || !UPLOAD_ID.test(uploadId)) throw new HttpError(404, 'not_found', 'There is no error report for this import.');
    try {
      const body = new Uint8Array(await readFile(errorReportFile(store, projectId, uploadId)));
      return { status: 200, body, contentType: 'text/csv; charset=utf-8' };
    } catch {
      throw new HttpError(404, 'not_found', 'There is no error report for this import (it is deleted with the uploaded file).');
    }
  }));

  router.add('POST', '/projects/:id/imports/:iid/start', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const importId = idParam(req.params['iid'], 'import id');
    const b = obj(req.body);
    const crs = String(b['sourceCrs'] ?? '');
    if (!/^EPSG:\d{4,6}$/.test(crs)) throw new HttpError(400, 'bad_request', 'Choose the coordinate system of the file.');
    await inProject(auth, projectId, 'edit', async (c) => {
      await own(c, projectId, importId);
      await c.query('SELECT app_start_import($1, $2, $3)', [importId, crs, b['attributes'] !== false]);
    });
    return ok({ status: 'queued' });
  }));

  router.add('POST', '/projects/:id/imports/:iid/cancel', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const importId = idParam(req.params['iid'], 'import id');
    const { status, path } = await inProject(auth, projectId, 'edit', async (c) => {
      await own(c, projectId, importId);
      const path = (await c.query('SELECT file_path FROM imports WHERE id = $1', [importId])).rows[0]?.file_path as string | null;
      return { status: String((await c.query('SELECT app_cancel_import($1) AS s', [importId])).rows[0].s), path };
    });
    // Cancelled before it ran: the file is not needed any more (spec §2.7). A running import is
    // stopped by the worker, which deletes the file itself.
    if (status === 'cancelled' && settings.deleteWhenDone !== false && path) {
      await releaseFile(store, projectId, importId, path, (fn) => inProject(auth, projectId, 'edit', fn));
    }
    return ok({ status });
  }));

  router.add('GET', '/projects/:id/imports/:iid/undo-preview', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const importId = idParam(req.params['iid'], 'import id');
    const r = await inProject(auth, projectId, 'edit', async (c) => {
      await own(c, projectId, importId);
      return (await c.query('SELECT objects, edited FROM app_undo_preview($1)', [importId])).rows[0];
    });
    return ok({ objects: Number(r?.objects ?? 0), edited: Number(r?.edited ?? 0) });
  }));

  router.add('POST', '/projects/:id/imports/:iid/undo', authed(async (req, auth) => {
    const projectId = idParam(req.params['id']);
    const importId = idParam(req.params['iid'], 'import id');
    const keepEdited = obj(req.body)['keepEdited'] === true;
    await inProject(auth, projectId, 'edit', async (c) => {
      await own(c, projectId, importId);
      await c.query('SELECT app_undo_import($1, $2)', [importId, keepEdited]);
    });
    return ok({ status: 'undoing' });
  }));
}

/**
 * Deletes an import's uploaded file, then records it (migration 006). In that order so a file is
 * never orphaned: if removing fails, the record keeps the path and the hourly clean-up retries.
 * Only paths inside this project's upload folder are ever touched.
 */
async function releaseFile(
  store: string,
  projectId: string,
  importId: string,
  path: string,
  inTx: <T>(fn: (c: PoolClient) => Promise<T>) => Promise<T>,
): Promise<void> {
  const folder = join(store, 'uploads', projectId) + '/';
  if (!path.startsWith(folder) || path.includes('..')) return;
  try {
    await rm(path, { force: true });
    await rm(path.replace(/\.(dxf|csv)$/, '.errors.csv'), { force: true });
  } catch (err) {
    console.warn(`[api] could not delete the upload of import ${importId}; retention will: ${(err as Error).message}`);
    return;
  }
  await inTx((c) => c.query('SELECT app_release_import_file($1)', [importId]));
}

/** The import must belong to the project in the URL. */
async function own(c: PoolClient, projectId: string, importId: string): Promise<void> {
  const r = await c.query('SELECT 1 FROM imports WHERE id = $1 AND project_id = $2', [importId, projectId]);
  if (r.rowCount === 0) throw new HttpError(404, 'not_found', 'Import not found.');
}

/**
 * Retention (spec §2.7): deletes uploads never completed after `incompleteHours` and the files of
 * imports finished more than `retentionDays` ago. Undo never needs the file.
 */
export async function expireImportFiles(
  db: { query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> },
  store: string,
  retentionDays: number,
  incompleteHours: number,
): Promise<number> {
  const { rows } = await db.query('SELECT project_id::text AS p, upload_id AS u, incomplete FROM app_expire_files($1, $2)', [
    retentionDays,
    incompleteHours,
  ]);
  for (const r of rows) {
    const p = String(r['p']);
    const u = String(r['u']);
    if (!UPLOAD_ID.test(u) || !/^\d+$/.test(p)) continue;
    await rm(uploadDir(store, p, u), { recursive: true, force: true });
    if (!r['incomplete']) {
      for (const f of [uploadFile(store, p, u, 'dxf'), uploadFile(store, p, u, 'csv'), errorReportFile(store, p, u)]) await rm(f, { force: true });
    }
  }
  return rows.length;
}

/** All uploaded files of a project, when the project is deleted (GDPR). */
export async function removeProjectUploads(store: string, projectId: string): Promise<void> {
  if (!/^\d+$/.test(projectId)) return;
  await rm(join(store, 'uploads', projectId), { recursive: true, force: true });
}
