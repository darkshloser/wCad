// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import VectorTileLayer from 'ol/layer/VectorTile';
import VectorTileSource from 'ol/source/VectorTile';
import MVT from 'ol/format/MVT';
import type VectorTile from 'ol/VectorTile';
import type { FeatureLike } from 'ol/Feature';
import { Fill, RegularShape, Stroke, Style } from 'ol/style';
import CircleStyle from 'ol/style/Circle';
import CanvasVectorTileLayerRenderer from 'ol/renderer/canvas/VectorTileLayer';
import type { FrameState } from 'ol/Map';
import type { TileCoord as OlTileCoord } from 'ol/tilecoord';
import { TILE_RENDER_VERSION, type TileScheme } from '@wcad/tiling';
import { fromBrowserCache } from '../data/elementFetch.ts';
import { type ZoomState, mayRequestTiles } from './rules/loadRules.ts';
import { createTileGrid } from './tileGrid.ts';

/**
 * The backdrop layer (architecture doc sections 3 and 5).
 *
 * This is where the millions of objects live. It is read-only by construction: MVT features
 * carry quantized tile coordinates, never authoritative geometry, so there is nothing here for
 * editing code to consume even by accident (principle P1). Anything the user interacts with is
 * promoted into the working-set layer through the exact-geometry API first.
 *
 * `renderMode: 'hybrid'` rasterizes lines and polygons while keeping text and symbols as
 * vectors. Full vector mode is more accurate but measurably slower, and OpenLayers' WebGL vector
 * tile renderer is not yet a clear win over canvas — so the backdrop uses canvas hybrid and the
 * working set uses WebGL.
 */

export interface BackdropOptions {
  readonly scheme: TileScheme;
  readonly projectId: string;
  readonly tileServiceUrl: string;
  readonly layerIds?: readonly string[];
  /**
   * The project's edit counter when it was opened (performance spec M). Part of every tile
   * address, so the browser may keep tiles indefinitely: a changed project gets new addresses.
   */
  readonly version?: string;
  /**
   * The project's tile epoch (migration 008). Also part of the address: a tile the browser was told
   * to keep under an earlier address is never reused once the epoch moves.
   */
  readonly epoch?: string;
  onTileLoad?(ms: number): void;
  onTileError?(error: TileError): void;
  /** Counts requests (performance spec Q): started, answered by the browser's cache, not needed. */
  onTileRequest?(outcome: 'started' | 'cached' | 'skipped'): void;
  /**
   * True when the editable copy already draws everything in tile z/x/y (spec T): the tile is not
   * requested. Change it, then call `refreshTileMask` with a new key.
   */
  drawnByCells?(z: number, x: number, y: number): boolean;
  /** Access token for the Authorization header; tiles are private (access-control spec §4). */
  getToken?(): Promise<string | null>;
}

/** Why a tile failed: enough to diagnose it without opening DevTools. */
export interface TileError {
  readonly url: string;
  /** HTTP status, or 0 when the request never got a response (service down, network). */
  readonly status: number;
  readonly message: string;
}

export { createTileGrid };

/** The backdrop layer, with a way to re-apply `drawnByCells` after the editable cells changed. */
export type BackdropLayer = VectorTileLayer & { refreshTileMask(key: string): void };

export function createBackdropLayer(opts: BackdropOptions): BackdropLayer {
  const query = new URLSearchParams();
  if (opts.layerIds?.length) query.set('layers', opts.layerIds.join(','));
  if (opts.version !== undefined) query.set('v', opts.version);
  if (opts.epoch !== undefined) query.set('e', opts.epoch);
  // What the tile contains (TILE_RENDER_VERSION): a new version never reuses a tile the browser kept.
  query.set('r', String(TILE_RENDER_VERSION));
  const layerQuery = query.size > 0 ? `?${query.toString().replace(/%2C/g, ',')}` : '';
  const format = new MVT();

  const base = `${opts.tileServiceUrl}/tiles/${opts.projectId}`;
  // Tiles the editable copy draws completely are not requested at all (spec T); each is counted
  // once per mask.
  let skippedInMask = new Set<string>();
  const tileUrl = (coord: OlTileCoord): string | undefined => {
    const [z, x, y] = coord as [number, number, number];
    if (opts.drawnByCells?.(z, x, y)) {
      const k = `${z}/${x}/${y}`;
      if (!skippedInMask.has(k)) {
        skippedInMask.add(k);
        opts.onTileRequest?.('skipped');
      }
      return undefined;
    }
    return `${base}/${z}/${x}/${y}.mvt${layerQuery}`;
  };
  const source = new VectorTileSource({
    format,
    projection: opts.scheme.crs,
    tileGrid: createTileGrid(opts.scheme),
    tileUrlFunction: tileUrl,
    // The backdrop is a cache-friendly read path; letting OpenLayers retry aggressively just
    // multiplies load during a pan.
    cacheSize: 512,
    // Own loader rather than OpenLayers' default, for one reason: the default reports a failed
    // tile with no URL, status or server message, which left "25 tile errors" in the status bar
    // and nothing to diagnose it with. Decoding is unchanged — the same MVT format, same options.
    tileLoadFunction: (tile, url) => {
      const vt = tile as VectorTile<FeatureLike>;
      // Not an async function: OpenLayers ignores the loader's return value, and its type wants
      // void. The work runs in a promise the loader starts.
      vt.setLoader((extent, _resolution, projection) => void (async () => {
        try {
          const token = opts.getToken ? await opts.getToken() : null;
          const res = await fetch(url, token ? { headers: { authorization: `Bearer ${token}` } } : undefined);
          if (!res.ok) {
            opts.onTileError?.({ url, status: res.status, message: await errorMessage(res) });
            vt.onError();
            return;
          }
          const data = await res.arrayBuffer();
          if (fromBrowserCache(res.url || url)) opts.onTileRequest?.('cached');
          vt.setFeatures(format.readFeatures(data, { extent, featureProjection: projection }) as FeatureLike[]);
        } catch (err) {
          opts.onTileError?.({ url, status: 0, message: (err as Error).message || 'request failed' });
          vt.onError();
        }
      })());
    },
  });

  source.on('tileloadstart', () => opts.onTileRequest?.('started'));
  if (opts.onTileLoad) {
    const started = new WeakMap<object, number>();
    source.on('tileloadstart', (e) => started.set(e.tile, performance.now()));
    source.on('tileloadend', (e) => {
      const t0 = started.get(e.tile);
      if (t0 !== undefined) opts.onTileLoad?.(performance.now() - t0);
    });
  }

  const layer = new ZoomGatedTileLayer({
    source,
    renderMode: 'hybrid',
    declutter: false,
    style: backdropStyle,
    // Drawn beneath the working set so edited geometry is always visually on top.
    zIndex: 0,
  }) as unknown as BackdropLayer;
  let maskKey = '';
  layer.refreshTileMask = (key: string) => {
    if (key === maskKey) return;
    maskKey = key;
    skippedInMask = new Set();
    // A new key makes OpenLayers rebuild its rendered tiles from the source tiles it already has
    // (kept by address), so tiles that are needed again come back without a request.
    source.setTileUrlFunction(tileUrl, `mask:${key}`);
  };
  return layer;
}

/**
 * During a zoom, tiles of the in-between levels are not requested (spec R): the renderer still
 * draws what it has (scaled), but only the level the zoom ends on enters the load queue. While
 * pinching, nothing is requested until the fingers lift. Pans are unaffected.
 */
class ZoomGatedTileLayer extends VectorTileLayer {
  override createRenderer(): CanvasVectorTileLayerRenderer {
    // Same options as OpenLayers' own layer passes (its private render-tile cache size).
    return new ZoomGatedRenderer(this, { cacheSize: (this as unknown as { cacheSize_?: number }).cacheSize_ ?? 512 });
  }
}

const ANIMATING = 0;
const INTERACTING = 1;

class ZoomGatedRenderer extends CanvasVectorTileLayerRenderer {
  #gestureStart: number | undefined;

  override enqueueTiles(frameState: FrameState, extent: number[], initialZ: number, tilesByZ: never, preload: number): void {
    const vs = frameState.viewState as FrameState['viewState'] & { nextResolution?: number };
    const hints = frameState.viewHints;
    if (hints[INTERACTING]) this.#gestureStart ??= vs.resolution;
    else this.#gestureStart = undefined;
    const grid = this.getLayer().getSource()?.getTileGrid();
    const state: ZoomState = {
      animating: (hints[ANIMATING] ?? 0) > 0,
      interacting: (hints[INTERACTING] ?? 0) > 0,
      resolution: vs.resolution,
      nextResolution: vs.nextResolution,
      gestureStartResolution: this.#gestureStart,
    };
    if (!grid || mayRequestTiles(state, initialZ, (r) => grid.getZForResolution(r, 1))) {
      super.enqueueTiles(frameState, extent, initialZ, tilesByZ, preload);
      return;
    }
    // Let the renderer find what it already has, without queueing new loads.
    const queue = frameState.tileQueue;
    const enqueue = queue.enqueue;
    queue.enqueue = () => false;
    try {
      super.enqueueTiles(frameState, extent, initialZ, tilesByZ, preload);
    } finally {
      queue.enqueue = enqueue;
    }
  }
}

/** The tile service answers errors as JSON { error, detail }; fall back to the raw text. */
async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const body = JSON.parse(text) as { error?: string; detail?: string };
    return [body.error, body.detail].filter(Boolean).join(': ') || res.statusText;
  } catch {
    return text.slice(0, 200) || res.statusText;
  }
}

const BACKDROP_STROKE = new Stroke({ color: 'rgba(120, 150, 190, 0.75)', width: 1 });
const BACKDROP_FILL = new Fill({ color: 'rgba(90, 120, 160, 0.10)' });

const styleCache = new Map<string, Style>();

/**
 * Styling reads a numeric style id carried in the tile rather than a per-element style object.
 * A million elements share a few hundred styles, so shipping style JSON per feature would
 * dominate tile size for no benefit.
 */
/** A block reference in tiles: a small hollow diamond at its insertion point (block-management spec §1). */
const BLOCK_MARKER = new Style({
  image: new RegularShape({ points: 4, radius: 5, angle: 0, stroke: new Stroke({ color: 'rgba(150, 180, 220, 0.95)', width: 1.25 }) }),
});

function backdropStyle(feature: { get(key: string): unknown }): Style {
  if (Number(feature.get('kind')) === 8) return BLOCK_MARKER;
  const key = String(feature.get('style_id') ?? 'default');
  let style = styleCache.get(key);
  if (!style) {
    style = new Style({
      stroke: BACKDROP_STROKE,
      fill: BACKDROP_FILL,
      image: new CircleStyle({ radius: 2, fill: new Fill({ color: 'rgba(120, 150, 190, 0.9)' }) }),
    });
    styleCache.set(key, style);
  }
  return style;
}
