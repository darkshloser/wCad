// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import Redis from 'ioredis';
import pg from 'pg';
import { asService, createTokenVerifier } from '@wcad/access';
import { fallbackExtentFromEnv } from '@wcad/store-postgis';
import { createApi } from './app.ts';
import { acceptsGzip, gunzip, gzip } from '@wcad/tiling/compress';
import { type CellCache, MemoryCellCache, ValkeyCellCache } from './cells.ts';
import { DEFAULT_CHUNK_BYTES, DEFAULT_MAX_BYTES, expireImportFiles } from './routes/imports.ts';
import { KeycloakAdmin } from './keycloak.ts';
import { type RequestTiming, instrumentPool, requestTiming, serverTimingHeader } from './timing.ts';

/**
 * wCAD API server (knowledge/access-control-spec.md). Configuration comes from the environment
 * (docker-compose.yml). It connects to PostgreSQL as the restricted `wcad_app` role.
 */

const env = process.env;
const required = (name: string): string => {
  const v = env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
};

const PORT = Number(env['PORT'] ?? 3000);
const WEB_ORIGIN = env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const TRUST_PROXY = env['TRUST_PROXY'] === '1';
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const AUDIT_RETENTION_DAYS = Number(env['AUDIT_RETENTION_DAYS'] ?? 365);

const pool = instrumentPool(new pg.Pool({ connectionString: required('DATABASE_URL'), max: 20 }));
// Read-only replica for read routes when configured (performance spec N).
const readPool = env['DATABASE_URL_REPLICA']
  ? instrumentPool(new pg.Pool({ connectionString: env['DATABASE_URL_REPLICA'], max: 20 }))
  : pool;
const CHANGE_RETENTION_DAYS = Number(env['CHANGE_RETENTION_DAYS'] ?? 30);

// Import into the current project (knowledge/import-into-project-spec.md §2.7).
const OBJECT_STORE = env['OBJECT_STORE_PATH'] ?? '/var/lib/wcad/objects';
const IMPORT_FILE_RETENTION_DAYS = Number(env['IMPORT_FILE_RETENTION_DAYS'] ?? 5);
const UPLOAD_INCOMPLETE_HOURS = Number(env['UPLOAD_INCOMPLETE_HOURS'] ?? 4);
const IMPORT_MAX_BYTES = Number(env['IMPORT_MAX_BYTES'] ?? DEFAULT_MAX_BYTES);
const IMPORT_DELETE_FILE_ON_SUCCESS = !/^(false|0|no|off)$/i.test(env['IMPORT_DELETE_FILE_ON_SUCCESS'] ?? 'true');

// Built cells of the editable copy (performance spec S): shared in Valkey like tiles; in memory
// when no Valkey is configured.
const cellCache: CellCache = env['VALKEY_URL']
  ? new ValkeyCellCache(new Redis(env['VALKEY_URL'], { lazyConnect: false, maxRetriesPerRequest: 1, enableOfflineQueue: false }))
  : new MemoryCellCache();

const handle = createApi({
  cellCache,
  imports: {
    objectStore: OBJECT_STORE,
    maxBytes: IMPORT_MAX_BYTES,
    chunkBytes: DEFAULT_CHUNK_BYTES,
    deleteWhenDone: IMPORT_DELETE_FILE_ON_SUCCESS,
  },
  pool,
  readPool,
  verify: createTokenVerifier({
    issuer: required('OIDC_ISSUER'),
    jwksUrl: required('OIDC_JWKS_URL'),
    audience: env['OIDC_AUDIENCE'] ?? 'wcad-api',
  }),
  directory: new KeycloakAdmin({
    baseUrl: required('KEYCLOAK_URL'),
    realm: env['KEYCLOAK_REALM'] ?? 'wcad',
    clientId: env['KEYCLOAK_CLIENT_ID'] ?? 'wcad-api',
    clientSecret: required('KEYCLOAK_CLIENT_SECRET'),
  }),
  fallbackExtent: fallbackExtentFromEnv(env),
});

const server = createServer((req, res) => {
  const timing = { db: 0, queries: 0 };
  void requestTiming.run(timing, () => serve(req, res, timing, performance.now()));
});

async function serve(req: IncomingMessage, res: ServerResponse, timing: RequestTiming, started: number): Promise<void> {
  // CORS: only the wCAD web app may call the API from a browser.
  res.setHeader('access-control-allow-origin', WEB_ORIGIN);
  res.setHeader('access-control-expose-headers', 'server-timing, x-wcad-cache');
  res.setHeader('vary', 'origin');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type, x-chunk-sha256',
      'access-control-max-age': '600',
    });
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');
  let body: unknown;
  try {
    body = await readJson(req);
  } catch (err) {
    void send(res, (err as { status?: number }).status ?? 400, { error: 'bad_request', message: (err as Error).message });
    return;
  }

  const response = await handle({
    method: req.method ?? 'GET',
    path: url.pathname,
    params: {},
    query: url.searchParams,
    headers: req.headers as Record<string, string | undefined>,
    body,
    ip: clientAddress(req),
  });
  res.setHeader('server-timing', serverTimingHeader(timing, performance.now() - started));
  const accepts = acceptsGzip(req.headers['accept-encoding']);
  if (response.contentType && response.body instanceof Uint8Array) {
    // Cached cells are stored compressed (performance spec X): sent as they are, or unpacked for
    // the rare client that does not accept gzip.
    let body = Buffer.from(response.body.buffer, response.body.byteOffset, response.body.byteLength);
    const encoded = response.gzipped === true && accepts;
    if (response.gzipped === true && !accepts) body = await gunzip(body);
    res.writeHead(response.status, {
      'content-type': response.contentType,
      'content-length': String(body.length),
      'cache-control': 'no-store',
      vary: 'origin, accept-encoding',
      ...(encoded ? { 'content-encoding': 'gzip' } : {}),
      ...(response.headers ?? {}),
    });
    res.end(body);
    return;
  }
  await send(res, response.status, response.body, accepts);
}

/**
 * The caller's address for rate limiting. With TRUST_PROXY=1 (the API sits behind the web dev
 * server or a reverse proxy) it is the last X-Forwarded-For entry — the one our proxy appended;
 * earlier entries are client-supplied and not trusted.
 */
function clientAddress(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (TRUST_PROXY && typeof forwarded === 'string') {
    const last = forwarded.split(',').pop()?.trim();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** JSON answers over this size are compressed when the client accepts it (performance spec X). */
const COMPRESS_FROM_BYTES = 2048;

async function send(res: ServerResponse, status: number, body: unknown, gzipOk = false): Promise<void> {
  const text = body === undefined ? '' : JSON.stringify(body);
  const raw = Buffer.from(text);
  const compress = gzipOk && raw.length >= COMPRESS_FROM_BYTES;
  // Level 4: most of the size win for a fraction of the CPU of the default.
  const out = compress ? await gzip(raw, { level: 4 }) : raw;
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(out.length),
    'cache-control': 'no-store',
    vary: 'origin, accept-encoding',
    ...(compress ? { 'content-encoding': 'gzip' } : {}),
  });
  res.end(out);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large.'), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return undefined;
  // Upload chunks (import spec §5.2) arrive as raw bytes.
  if ((req.headers['content-type'] ?? '').startsWith('application/octet-stream')) {
    const buf = Buffer.concat(chunks);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Body must be valid JSON.'), { status: 400 });
  }
}

// Audit retention (spec §5): purge once at start and then daily.
async function purgeAudit(): Promise<void> {
  try {
    const n = await asService(pool, async (c) => (await c.query('SELECT app_purge_audit($1) AS n', [AUDIT_RETENTION_DAYS])).rows[0].n);
    if (n > 0) console.log(`[api] purged ${n} audit entries older than ${AUDIT_RETENTION_DAYS} days`);
  } catch (err) {
    // Before migration 002 has run the function does not exist yet; try again tomorrow.
    console.warn('[api] audit purge skipped:', (err as Error).message);
  }
}
// Change log (performance spec O): keep monthly partitions ahead, compact old months.
async function maintainChanges(): Promise<void> {
  try {
    const n = await asService(pool, async (c) => (await c.query('SELECT app_maintain_changes($1) AS n', [CHANGE_RETENTION_DAYS])).rows[0].n);
    if (n > 0) console.log(`[api] compacted ${n} month(s) of the change log`);
  } catch (err) {
    console.warn('[api] change log maintenance skipped:', (err as Error).message);
  }
}

// Uploaded import files (import spec §2.7): every hour.
async function expireUploads(): Promise<void> {
  try {
    const n = await asService(pool, (c) => expireImportFiles(c, OBJECT_STORE, IMPORT_FILE_RETENTION_DAYS, UPLOAD_INCOMPLETE_HOURS));
    if (n > 0) console.log(`[api] removed ${n} expired upload(s)`);
  } catch (err) {
    console.warn('[api] upload clean-up skipped:', (err as Error).message);
  }
}
setTimeout(() => void expireUploads(), 40_000);
setInterval(() => void expireUploads(), 60 * 60_000);

setTimeout(() => void purgeAudit(), 30_000);
setTimeout(() => void maintainChanges(), 35_000);
setInterval(() => {
  void purgeAudit();
  void maintainChanges();
}, 24 * 60 * 60_000);

server.listen(PORT, () => {
  console.log(`[api] listening on :${PORT} (web origin ${WEB_ORIGIN})`);
});
