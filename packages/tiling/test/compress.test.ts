// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { acceptsGzip, gunzip, gzip, gzipChunks, isGzip } from '../src/compress.ts';

describe('compression shared by tiles and cells (performance spec X)', () => {
  it('round-trips and recognises gzip data', async () => {
    const raw = new TextEncoder().encode('wcad '.repeat(100));
    const packed = new Uint8Array(await gzip(raw, { level: 6 }));
    expect(isGzip(packed)).toBe(true);
    expect(isGzip(raw)).toBe(false);
    expect(new Uint8Array(await gunzip(packed))).toEqual(raw);
  });

  it('reads Accept-Encoding', () => {
    expect(acceptsGzip('gzip, deflate, br')).toBe(true);
    expect(acceptsGzip(['br', 'gzip'])).toBe(true);
    expect(acceptsGzip('br')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });

  it('compresses data held in pieces without joining it first', async () => {
    const pieces = Array.from({ length: 300 }, (_, i) => new TextEncoder().encode(`piece ${i} `.repeat(500)));
    const packed = await gzipChunks(pieces, { level: 1 });
    expect(Buffer.from(await gunzip(packed)).toString()).toBe(pieces.map((p) => new TextDecoder().decode(p)).join(''));
  });
});
