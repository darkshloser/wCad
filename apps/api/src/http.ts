// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * A deliberately small HTTP layer: a router, request/response shapes that are plain data, and the
 * mapping from database errors to HTTP answers. Plain data keeps every handler testable without a
 * socket. (The architecture doc names NestJS; a handful of routes do not justify it yet, and the
 * handlers do not depend on how they are served.)
 */

export interface ApiRequest {
  readonly method: string;
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
  /** Client address, for rate limiting. */
  readonly ip: string;
}

export interface ApiResponse {
  readonly status: number;
  /** JSON-serialisable, or raw bytes when `contentType` is set. */
  readonly body?: unknown;
  /** Set for non-JSON bodies (the binary element format); `body` is then a Uint8Array. */
  readonly contentType?: string;
  /** Extra headers (caching of cells, cache hit or miss). */
  readonly headers?: Readonly<Record<string, string>>;
  /** `body` is already gzip-compressed (cached cells, performance spec X). */
  readonly gzipped?: boolean;
}

export type Handler = (req: ApiRequest) => Promise<ApiResponse>;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

export const ok = (body: unknown, status = 200): ApiResponse => ({ status, body });

interface Route {
  readonly method: string;
  readonly parts: readonly string[];
  readonly handler: Handler;
}

export type Match =
  | { readonly kind: 'found'; readonly handler: Handler; readonly params: Record<string, string> }
  | { readonly kind: 'method-not-allowed' }
  | { readonly kind: 'not-found' };

export class Router {
  readonly #routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler): this {
    this.#routes.push({ method: method.toUpperCase(), parts: split(pattern), handler });
    return this;
  }

  match(method: string, path: string): Match {
    const parts = split(path);
    let pathMatched = false;
    for (const r of this.#routes) {
      const params = matchParts(r.parts, parts);
      if (!params) continue;
      pathMatched = true;
      if (r.method === method.toUpperCase()) return { kind: 'found', handler: r.handler, params };
    }
    return pathMatched ? { kind: 'method-not-allowed' } : { kind: 'not-found' };
  }
}

function split(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function matchParts(pattern: readonly string[], parts: readonly string[]): Record<string, string> | null {
  if (pattern.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]!;
    const v = parts[i]!;
    if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(v);
    else if (p !== v) return null;
  }
  return params;
}

/**
 * Database error → HTTP. The access-control functions raise SQLSTATE 42501 for "not allowed",
 * P0001 "last_owner…" for the owner rule; row-level security raises 42501 too.
 */
export function fromDatabaseError(err: unknown): HttpError | null {
  const e = err as { code?: string; message?: string };
  if (!e || typeof e.code !== 'string') return null;
  const msg = e.message ?? '';
  if (e.code === 'P0001' && msg.startsWith('last_owner')) {
    return new HttpError(409, 'last_owner', 'A project must keep at least one owner. Make another member an owner first.');
  }
  if (e.code === '42501') return new HttpError(403, 'forbidden', 'You do not have permission to do that.');
  if (e.code === '23505') return new HttpError(409, 'conflict', 'That already exists.');
  if (e.code === '22023' || e.code === '22P02') return new HttpError(400, 'bad_request', msg);
  return null;
}

/** Narrowing helpers for request bodies. */
export function obj(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'bad_request', 'Expected a JSON object.');
  }
  return body as Record<string, unknown>;
}

export function str(v: unknown, field: string, opts: { min?: number; max?: number } = {}): string {
  if (typeof v !== 'string') throw new HttpError(400, 'bad_request', `${field} is required.`);
  const t = v.trim();
  if (t.length < (opts.min ?? 1)) throw new HttpError(400, 'bad_request', `${field} is required.`);
  if (t.length > (opts.max ?? 500)) throw new HttpError(400, 'bad_request', `${field} is too long.`);
  return t;
}

export function bbox(v: unknown): [number, number, number, number] {
  if (!Array.isArray(v) || v.length !== 4 || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new HttpError(400, 'bad_request', 'bbox must be [minX, minY, maxX, maxY].');
  }
  const [a, b, c, d] = v as number[];
  if (a! > c! || b! > d!) throw new HttpError(400, 'bad_request', 'bbox min must not exceed max.');
  return [a!, b!, c!, d!];
}

export function idParam(v: string | undefined, field = 'id'): string {
  if (!v || !/^\d{1,18}$/.test(v)) throw new HttpError(400, 'bad_request', `Invalid ${field}.`);
  return v;
}
