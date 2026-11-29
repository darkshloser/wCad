// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ELEMENTS_MEDIA_TYPE, type ElementRecord, encodeElements } from '@wcad/store-contract';
import { Api } from '../../src/data/api.ts';
import { CellStore, MemoryCellKv, mergeDelta, storedCellKey } from '../../src/data/cellStore.ts';
import { RemoteStore } from '../../src/data/RemoteStore.ts';

const rec = (id: string, x: number, version = 1): ElementRecord => ({
  id,
  projectId: '7',
  layerId: '1',
  kind: 'point',
  crs: 'EPSG:7801',
  coords: [[x, 0, 0]],
  version,
  bbox: [x, 0, x, 0],
});
const CELL: [number, number, number, number] = [0, -10, 100, 10];

/** Answers API calls by path; records what was asked. */
function fakeServer(routes: Record<string, (body: unknown) => { status?: number; json?: unknown; bytes?: Uint8Array }>) {
  const asked: string[] = [];
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const path = String(url).replace(/^(https?:\/\/[^/]+)?\/api/, '').split('?')[0]!;
    asked.push(path);
    const route = Object.entries(routes).find(([p]) => path.startsWith(p));
    if (!route) return new Response('{}', { status: 404 });
    const r = route[1](init?.body ? JSON.parse(String(init.body)) : undefined);
    if (r.bytes) return new Response(r.bytes, { status: 200, headers: { 'content-type': ELEMENTS_MEDIA_TYPE } });
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return asked;
}

afterEach(() => vi.unstubAllGlobals());

describe('cells kept between sessions (performance spec V)', () => {
  it('merges the changes since: deletes leave, changed objects come back exact', () => {
    const merged = mergeDelta(
      [rec('a', 1), rec('b', 2), rec('c', 3)],
      [
        { id: 'a', op: 'delete' },
        { id: 'b', op: 'update' },
        { id: 'd', op: 'create' },
      ],
      [rec('b', 20, 2), rec('d', 4)],
    );
    expect(merged.map((e) => `${e.id}@${e.version}`).sort()).toEqual(['b@2', 'c@1', 'd@1']);
  });

  it('keeps the newest cells and forgets a project', async () => {
    const store = new CellStore(new MemoryCellKv());
    for (let i = 0; i < 5; i++) await store.put({ key: `k${i}`, projectId: i < 3 ? '7' : '8', v: '1', elements: [] });
    await store.trim(4);
    expect(await store.get('k0')).toBeUndefined();
    await store.forgetProject('7');
    expect(await store.get('k1')).toBeUndefined();
    expect(await store.get('k4')).toBeDefined();
  });

  it('a kept cell at the same version is used without asking the server', async () => {
    const asked = fakeServer({});
    const cells = new CellStore(new MemoryCellKv());
    await cells.put({ key: storedCellKey('7', '0', 9, 1, 2, 0), projectId: '7', v: '12', elements: [rec('a', 1)] });
    const store = new RemoteStore(new Api('/api', async () => 't'), '7', cells);
    const r = await store.cell(9, 1, 2, { v: '12', e: '0', lod: 0, bbox: CELL });
    expect(r?.elements.map((e) => e.id)).toEqual(['a']);
    expect(r?.stats?.browserCache).toBe(true);
    expect(asked).toEqual([]);
  });

  it('an older kept cell is brought up to date with the changes since, then kept again', async () => {
    const asked = fakeServer({
      '/projects/7/changes': () => ({ json: { seq: '15', reload: false, changes: [{ id: 'a', op: 'delete' }, { id: 'b', op: 'update' }, { id: 'c', op: 'update' }] } }),
      // b moved within the cell, c moved out of it.
      '/projects/7/exact': () => ({ json: { elements: [rec('b', 50, 2), rec('c', 500, 2)] } }),
    });
    const cells = new CellStore(new MemoryCellKv());
    const key = storedCellKey('7', '0', 9, 1, 2, 0);
    await cells.put({ key, projectId: '7', v: '12', elements: [rec('a', 1), rec('b', 2), rec('c', 3), rec('d', 4)] });
    const store = new RemoteStore(new Api('/api', async () => 't'), '7', cells);
    const r = await store.cell(9, 1, 2, { v: '15', e: '0', lod: 0, bbox: CELL });
    expect(r?.elements.map((e) => e.id).sort()).toEqual(['b', 'd']);
    expect(asked).toEqual(['/projects/7/changes', '/projects/7/exact']);
    await new Promise((res) => setTimeout(res, 0));
    expect((await cells.get(key))?.v).toBe('15');
  });

  it('too much changed: the cell comes from the server and is kept; no access: the project is forgotten', async () => {
    const fresh = encodeElements({ truncated: false, elements: [rec('z', 9)] });
    fakeServer({
      '/projects/7/changes': () => ({ json: { seq: '99', reload: true, changes: [] } }),
      '/projects/7/cells/9/1/2': () => ({ bytes: fresh }),
      '/projects/8/changes': () => ({ status: 404, json: { error: 'not_found' } }),
      '/projects/8/cells': () => ({ status: 404, json: { error: 'not_found', message: 'Project not found.' } }),
    });
    const cells = new CellStore(new MemoryCellKv());
    const key = storedCellKey('7', '0', 9, 1, 2, 0);
    await cells.put({ key, projectId: '7', v: '12', elements: [rec('a', 1)] });
    const r = await new RemoteStore(new Api('/api', async () => 't'), '7', cells).cell(9, 1, 2, { v: '99', e: '0', lod: 0, bbox: CELL });
    expect(r?.elements.map((e) => e.id)).toEqual(['z']);
    await new Promise((res) => setTimeout(res, 0));
    expect((await cells.get(key))?.v).toBe('99');

    await cells.put({ key: storedCellKey('8', '0', 9, 1, 2, 0), projectId: '8', v: '1', elements: [rec('s', 1)] });
    await expect(new RemoteStore(new Api('/api', async () => 't'), '8', cells).cell(9, 1, 2, { v: '5', e: '0', lod: 0, bbox: CELL })).rejects.toThrow(
      /not found/i,
    );
    expect(await cells.get(storedCellKey('8', '0', 9, 1, 2, 0))).toBeUndefined();
  });
});
