// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { promisify } from 'node:util';
import { createGzip, gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';

/**
 * Compression shared by the tile service and the API (performance spec X): tiles and cells are
 * stored compressed once and sent as they are. Node only — imported as `@wcad/tiling/compress`,
 * never from the package index, so the browser bundle does not pull in `node:zlib`.
 */

export const gzip = promisify(gzipCb) as (data: Uint8Array, opts?: { level?: number }) => Promise<Buffer>;
export const gunzip = promisify(gunzipCb) as (data: Uint8Array) => Promise<Buffer>;

/**
 * gzip of data held in pieces (a large cell, ElementEncoder), without joining them first. The
 * result is one Buffer: Buffers live outside the JavaScript heap.
 */
export function gzipChunks(chunks: readonly Uint8Array[], opts: { level?: number } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const z = createGzip({ level: opts.level ?? 6 });
    const out: Buffer[] = [];
    z.on('data', (b: Buffer) => out.push(b));
    z.on('error', reject);
    z.on('end', () => resolve(Buffer.concat(out)));
    let i = 0;
    // Respects back-pressure: the next piece goes in when zlib has room.
    const write = () => {
      while (i < chunks.length) {
        if (!z.write(chunks[i++]!)) {
          z.once('drain', write);
          return;
        }
      }
      z.end();
    };
    write();
  });
}

/** Whether `b` starts with the gzip magic bytes. */
export const isGzip = (b: Uint8Array): boolean => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** Whether a request's `Accept-Encoding` header accepts gzip. */
export const acceptsGzip = (acceptEncoding: string | string[] | undefined): boolean =>
  /\bgzip\b/.test(String(acceptEncoding ?? ''));
