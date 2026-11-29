// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { Feature, Map as OlMap, View } from 'ol';
import type { FeatureLike } from 'ol/Feature';
import type MapBrowserEvent from 'ol/MapBrowserEvent';
import { Circle as CircleGeom, LineString, MultiLineString, MultiPoint, Point, Polygon } from 'ol/geom';
import { DoubleClickZoom, DragPan, Draw } from 'ol/interaction';
import Interaction from 'ol/interaction/Interaction';
import PointerInteraction from 'ol/interaction/Pointer';
import { Vector as VectorLayer } from 'ol/layer';
import WebGLVectorLayer from 'ol/layer/WebGLVector';
import { fromCircle } from 'ol/geom/Polygon';
import TileLayer from 'ol/layer/Tile';
import { Vector as VectorSource } from 'ol/source';
import OSM from 'ol/source/OSM';
import { Circle as CircleStyle, Fill, RegularShape, Stroke, Style, Text as TextStyle } from 'ol/style';
import { get as getProjection } from 'ol/proj';
import { register } from 'ol/proj/proj4';
import proj4 from 'proj4';

import {
  type Arc,
  type Coord3,
  type ElementKind,
  arcFrom3Points,
  defaultRegistry,
  tessellate,
} from '@wcad/geo-core';
import type { BBox } from '@wcad/geo-core';
import { type Change, type ElementRecord, type GeometryStore, WORKING_SET_LIMIT, textBBox, textCorners, textParams } from '@wcad/store-contract';
import {
  type Coverage,
  type LoadStats,
  StaleProjectError,
  type WorkingSetResult,
  type WorkingSetSource,
  intersects,
  isWorkingSetSource,
  nextLoad,
} from './workingSetPlan.ts';
import { type TileCoord, type TileScheme, cellLod, cellZoomForResolution, createTileScheme, tileBBox } from '@wcad/tiling';
import { type BackdropLayer, createBackdropLayer } from './backdrop.ts';
import {
  type HeldCell,
  cellKeyOf,
  cellsToDrop,
  coveringCell,
  heldArea,
  missing,
  planCells,
  tileDrawnByCells,
  tileMaskKey,
} from './cellPlan.ts';
import { SettledLoader } from './loadRules.ts';
import { circleSegments, pickNearest } from './hitTest.ts';
import { type BlockDefinitionData, placeBlock } from './blockDraw.ts';
import { olTextPlacement, textFont, textVisible } from './textRules.ts';
import { PerfMonitor, type PerfSnapshot } from './instrumentation.ts';
import {
  type Extent,
  type RectMode,
  type SelectionModifier,
  applySelection,
  clickSelection,
  extentContains,
  isDrag,
  modifierFrom,
  normalizeRect,
  rectMode,
  rightClickDecision,
  sameSelection,
} from './selection.ts';
import {
  type ToolName,
  DEFAULT_TOOL,
  TOOL_GUIDE,
  dedupeConsecutive,
  drawnShapeProblem,
  isDrawingTool,
  keyAction,
  selectionVertices,
} from './toolRules.ts';
import {
  CACHE_RADIUS_PX,
  CACHE_REFRESH_MARGIN_PX,
  DEFAULT_SNAP_MODES,
  SNAP_DISTANCE_PX,
  type SnapGeom,
  type SnapMode,
  type SnapTarget,
  cacheCovers,
  findSnap,
  perpendicularAvailable,
  snapActive,
  snapGeomFrom,
  snapStatusLabel,
} from './snapping.ts';
import { type SketchContext, SketchStyles } from './sketchStyle.ts';
import type { Background } from './sketchGeometry.ts';
import { EMPTY_CHAIN, type LineChain, chainActive, lineClick, lineUndo, segmentRejected, segmentStored } from './lineChain.ts';

export type { ToolName } from './toolRules.ts';

export interface EngineEvents {
  onPointerMove(coord: Coord3): void;
  /**
   * A menu should open (spec §4, §4.1): the object menu for a right-clicked object, or the view menu
   * for empty space. Null asks the shell to close any open menu.
   */
  onContextMenu(payload: ContextMenuRequest | null): void;
  /** The Text tool's click (text spec §5): the shell asks for the content at this point. */
  onTextPlace?(at: readonly [number, number], pixel: readonly [number, number]): void;
  /** The set of selected objects changed. */
  onSelectionChanged(elementIds: readonly string[]): void;
  /** Objects were deleted, so any panel showing them should close. */
  onElementsDeleted(elementIds: readonly string[]): void;
  /** The engine asks the shell to switch tool, e.g. Esc with nothing in progress returns to Select. */
  onRequestTool(tool: ToolName): void;
  onElementsChanged(): void;
  onStatus(message: string): void;
  /**
   * The project changed wholesale (an import or its undo, possibly by a colleague): the shell
   * re-reads the project, whose extent and tile version may have changed (import spec §4).
   */
  onRemoteReload?(): void;
  /** Home key: the shell fetches the project's extent and calls fitTo (selection spec §4.3). */
  onZoomToData?(): void;
  /** The view settled after a pan or zoom (to remember it per project). */
  onViewChanged?(view: ViewState): void;
  /** WebGL drew nothing and the editable copy fell back to the 2D canvas (performance spec Y). */
  onGraphicsFallback?(): void;
  /** Snapping on/off and the status-bar text (snapping spec §5, §8). */
  onSnapState(state: SnapState): void;
}

export interface EngineOptions {
  /** The project's edit counter when opened: tile version (spec M) and change-check start (O). */
  readonly editSeq?: string;
  /** The project's tile epoch: part of tile addresses (migration 008). */
  readonly tileEpoch?: string;
  /** Where to start (a map rebuilt after an import keeps the user's view). */
  readonly view?: ViewState;
  /** Draw the editable copy with the graphics card (performance spec Y); falls back when WebGL fails. */
  readonly webgl?: boolean;
}

export interface ViewState {
  readonly center: readonly [number, number];
  readonly resolution: number;
}

export interface SnapState {
  readonly enabled: boolean;
  /** `SNAP`, `SNAP OFF` or `SNAP · <mode>`. */
  readonly label: string;
}

export type ContextMenuRequest =
  | { readonly kind: 'object'; readonly elementId: string; readonly pixel: [number, number] }
  | { readonly kind: 'view'; readonly pixel: [number, number] };

/**
 * Backdrop configuration (Phase 2). When absent the map runs working-set only, which is what
 * the Phase 1 demo did and what local-file mode does before its tiles are built.
 */
export interface BackdropConfig {
  readonly tileServiceUrl: string;
  readonly projectExtent: readonly [number, number, number, number];
  /** The signed-in user's access token, sent with every tile request (access-control spec §4). */
  readonly getToken?: () => Promise<string | null>;
}

// ------------------------------------------------------------------------------------ styles

const WORKING_STYLE = new Style({
  stroke: new Stroke({ color: '#2b6cb0', width: 2 }),
  fill: new Fill({ color: 'rgba(43, 108, 176, 0.12)' }),
  image: new CircleStyle({ radius: 4, fill: new Fill({ color: '#2b6cb0' }) }),
});

/** How long WebGL may draw nothing for objects in view before falling back to the canvas. */
const WEBGL_CHECK_MS = 4000;

/** Whether a WebGL frame drew anything: a sparse sample of the frame buffer's alpha. */
function anyPixelDrawn(gl: WebGLRenderingContext): boolean {
  const w = gl.drawingBufferWidth;
  const h = gl.drawingBufferHeight;
  if (w === 0 || h === 0) return false;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  for (let i = 3; i < px.length; i += 16) if (px[i]! > 0) return true;
  return false;
}

/** WORKING_STYLE for the WebGL renderer (flat style; spec Y). */
const WORKING_FLAT_STYLE = {
  'stroke-color': '#2b6cb0',
  'stroke-width': 2,
  'fill-color': 'rgba(43, 108, 176, 0.12)',
  'circle-radius': 4,
  'circle-fill-color': '#2b6cb0',
} as const;

const HOVER_STYLE = new Style({
  stroke: new Stroke({ color: '#3b82f6', width: 3 }),
  fill: new Fill({ color: 'rgba(59, 130, 246, 0.20)' }),
  image: new CircleStyle({ radius: 5, fill: new Fill({ color: '#3b82f6' }) }),
});

const SELECT_COLOR = '#e8590c';

// Two passes: a wide white halo underneath, then the coloured stroke. The halo keeps the
// selection readable over the backdrop and the basemap, whatever colour is beneath it.
const SELECTED_HALO = new Style({
  stroke: new Stroke({ color: 'rgba(255, 255, 255, 0.95)', width: 7 }),
  image: new CircleStyle({ radius: 9, fill: new Fill({ color: 'rgba(255, 255, 255, 0.95)' }) }),
  zIndex: 1,
});

const SELECTED_MAIN = new Style({
  stroke: new Stroke({ color: SELECT_COLOR, width: 3 }),
  fill: new Fill({ color: 'rgba(232, 89, 12, 0.18)' }),
  image: new CircleStyle({
    radius: 6,
    fill: new Fill({ color: SELECT_COLOR }),
    stroke: new Stroke({ color: '#ffffff', width: 1.5 }),
  }),
  zIndex: 2,
});

// Vertex markers show WHERE the vertices are. They are not grips: Select is read-only, and there
// is no interaction on the map that could drag them.
const VERTEX_MARK = new RegularShape({
  points: 4,
  radius: 5,
  angle: Math.PI / 4,
  fill: new Fill({ color: '#ffffff' }),
  stroke: new Stroke({ color: SELECT_COLOR, width: 1.5 }),
});

const SNAP_COLOR = '#22c55e';

// The single active snap target (snapping spec §5): one marker shape per mode, AutoCAD-style. A
// snapped Point object is redrawn as a bigger dot instead of a square.
const SNAP_STROKE = new Stroke({ color: SNAP_COLOR, width: 2.5 });
const SNAP_FILL = new Fill({ color: 'rgba(34, 197, 94, 0.15)' });
const SNAP_POINT_STYLE = new Style({
  image: new CircleStyle({
    radius: 8,
    fill: new Fill({ color: SNAP_COLOR }),
    stroke: new Stroke({ color: '#ffffff', width: 2 }),
  }),
});
const SNAP_ENDPOINT_STYLE = new Style({
  image: new RegularShape({ points: 4, radius: 9, angle: Math.PI / 4, fill: SNAP_FILL, stroke: SNAP_STROKE }),
});
const SNAP_MIDPOINT_STYLE = new Style({
  image: new RegularShape({ points: 3, radius: 10, angle: 0, fill: SNAP_FILL, stroke: SNAP_STROKE }),
});
const SNAP_CENTRE_STYLE = [
  new Style({ image: new CircleStyle({ radius: 8, fill: SNAP_FILL, stroke: SNAP_STROKE }) }),
  new Style({ image: new CircleStyle({ radius: 2.5, fill: new Fill({ color: SNAP_COLOR }) }) }),
];
const SNAP_INTERSECTION_STYLE = new Style({
  image: new RegularShape({ points: 4, radius: 9, radius2: 0, angle: Math.PI / 4, stroke: SNAP_STROKE }),
});

const WORKING_Z = 10;

/** State of a left-button gesture in Select mode, from press to release. */
interface SelectGesture {
  readonly startPixel: [number, number];
  readonly modifier: SelectionModifier;
  dragging: boolean;
  cancelled: boolean;
  lastPixel: [number, number];
}

/**
 * Imperative OpenLayers wrapper.
 *
 * React owns the panels; this class owns the canvas. OpenLayers is imperative and fighting it
 * with a declarative re-render model produces subtle interaction bugs, so the boundary is kept
 * explicit and narrow: React calls methods, the engine calls back through EngineEvents.
 *
 * Two layers, deliberately separate (principle P1):
 *   backdrop    — MVT tiles, quantized, generalized, read-only. Holds the millions of objects.
 *   working set — authoritative float64 features. The only thing Draw, Snap and Select touch.
 *
 * Selection behaviour is specified in knowledge/selection-spec.md; the rules themselves live in
 * selection.ts and this class only feeds them events. Select is read-only: there is no Modify or
 * Translate interaction anywhere, so nothing on the map can move a vertex.
 */
export class CadEngine {
  #map: OlMap;
  #workingSource = new VectorSource<Feature>();
  #workingLayer: VectorLayer<VectorSource<Feature>> | WebGLVectorLayer<VectorSource<Feature>>;
  /** Drawing the editable copy with WebGL (spec Y). Highlights then go on a canvas overlay. */
  #webgl = false;
  readonly #highlightSource = new VectorSource<Feature>();
  /** Texts (text spec §4): their own canvas layer, above the rest, also when WebGL draws the rest. */
  readonly #textSource = new VectorSource<Feature>();
  /** Block definitions by id, loaded once (block-management spec §4), and those being loaded. */
  readonly #blockDefs = new Map<string, BlockDefinitionData>();
  readonly #blockDefsWanted = new Set<string>();
  /** Definitions the server did not return (deleted, or not visible): asked for once only. */
  readonly #blockDefsMissing = new Set<string>();
  #blockDefsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Extra features of a block reference: the texts inside its block. */
  readonly #blockExtras = new Map<string, Feature[]>();
  #textLayer: VectorLayer<VectorSource<Feature>>;
  #highlightLayer: VectorLayer<VectorSource<Feature>>;
  #sketchSource = new VectorSource<Feature>();
  #snapIndicatorSource = new VectorSource<Feature>();
  #draw: Draw | null = null;
  #sketching = false;
  #snapInteraction: Interaction;
  #snapEnabled = true;
  #altHeld = false;
  #snapTarget: SnapTarget | null = null;
  #snapCache: { window: [number, number, number, number]; geoms: SnapGeom[] } | null = null;
  #snapModes: Set<SnapMode> = new Set(DEFAULT_SNAP_MODES);
  /** The shape being drawn, for the Perpendicular reference point (spec §2). */
  #sketchFeature: Feature | null = null;
  #snapFetchSeq = 0;
  #snapFetching = false;
  #lastPixel: [number, number] | null = null;
  #dragPan: DragPan | undefined;
  #selectInteraction: PointerInteraction;
  #gesture: SelectGesture | null = null;
  #rectEl: HTMLDivElement;
  #arcClicks: Coord3[] = [];
  /** Line tool chain (knowledge/line-tool-spec.md). */
  #lineChain: LineChain = EMPTY_CHAIN;
  /** Viewer roles: no drawing, no deleting (the server refuses anyway; this avoids the attempt). */
  #readOnly = false;
  /** The one in-progress style for every drawing tool (knowledge/drawing-style-spec.md). */
  #sketchStyles = new SketchStyles('dark');
  #sketchLayer!: VectorLayer<VectorSource<Feature>>;
  /** Last (snapped) cursor position, for the circle radius guide. */
  #lastCursor: [number, number] | null = null;
  #doubleClickZoom: DoubleClickZoom | undefined;
  #tool: ToolName = DEFAULT_TOOL;
  #selectedIds: Set<string> = new Set();
  #hoverId: string | null = null;
  #menuTargetId: string | null = null;
  #basemap: TileLayer<OSM>;
  #perf = new PerfMonitor();
  #scheme: TileScheme | null = null;
  /** Working copy (performance spec H, P): what is loaded, and the records behind the features. */
  #coverage: Coverage = { kind: 'none' };
  readonly #records = new Map<string, ElementRecord>();
  #loadSeq = 0;
  #lastLoad: LoadStats | null = null;
  /** Cells of the editable copy (performance spec S), by "z/x/y". */
  readonly #cells = new Map<string, HeldCell>();
  /** Objects held in simplified geometry (spec U): exact geometry is fetched before use. */
  readonly #approx = new Set<string>();
  #tileEpoch: string | null = null;
  #backdropLayer: BackdropLayer | null = null;
  /** Loads after the view has been still for 0.5 s; cancels a load when it moves again (spec R). */
  readonly #loader = new SettledLoader((signal) => this.#syncViewport(signal));
  /** The project's edit counter as far as this client has applied changes (spec O); null = unknown. */
  #editSeq: string | null = null;
  #changeTimer: number | null = null;
  #polling = false;

  // Explicit fields, not constructor parameter properties. Vite's esbuild handles parameter
  // properties, but the rest of the codebase runs under `node --experimental-strip-types`, which
  // does not — keeping one style everywhere means this file stays safe to import from a tool.
  readonly #store: GeometryStore;
  #projectId: string;
  #crsCode: string;
  readonly #events: EngineEvents;

  constructor(
    target: HTMLElement,
    store: GeometryStore,
    projectId: string,
    crsCode: string,
    events: EngineEvents,
    backdrop?: BackdropConfig,
    options: EngineOptions = {},
  ) {
    this.#store = store;
    this.#projectId = projectId;
    this.#crsCode = crsCode;
    this.#events = events;
    this.#editSeq = options.editSeq ?? null;
    this.#tileEpoch = options.tileEpoch ?? null;
    registerProjections();

    this.#basemap = new TileLayer({ source: new OSM(), visible: false, opacity: 0.6 });

    // Style is a function of the selection, not baked into features: the working set is rebuilt
    // from the store on every pan, and a highlight stored on a feature would vanish with it.
    this.#webgl = options.webgl === true;
    this.#workingLayer = this.#createWorkingLayer();
    // Selected, hovered and menu-target objects, drawn on top when WebGL draws the rest (spec Y).
    this.#highlightLayer = new VectorLayer({ source: this.#highlightSource, style: this.#styleFor });
    this.#textLayer = new VectorLayer({ source: this.#textSource, style: this.#textStyle, declutter: false });
    const sketchLayer = new VectorLayer({
      source: this.#sketchSource,
      style: (feature) => this.#sketchStyles.forRole(feature, this.#sketchContext()),
    });
    this.#sketchLayer = sketchLayer;
    const snapLayer = new VectorLayer({ source: this.#snapIndicatorSource, style: snapIndicatorStyle });

    const projection = getProjection(this.#crsCode) ?? undefined;
    const def = defaultRegistry.get(this.#crsCode);
    const center: [number, number] = [
      (def.extent[0] + def.extent[2]) / 2,
      (def.extent[1] + def.extent[3]) / 2,
    ];

    const layers: Array<TileLayer<OSM> | VectorLayer<VectorSource<Feature>> | ReturnType<typeof createBackdropLayer>> =
      [this.#basemap];

    if (backdrop) {
      this.#scheme = createTileScheme(this.#crsCode, backdrop.projectExtent as [number, number, number, number], {
        maxZoom: 24,
      });
      this.#backdropLayer = createBackdropLayer({
          scheme: this.#scheme,
          projectId: this.#projectId,
          tileServiceUrl: backdrop.tileServiceUrl,
          ...(options.editSeq !== undefined ? { version: options.editSeq } : {}),
          ...(options.tileEpoch !== undefined ? { epoch: options.tileEpoch } : {}),
          ...(backdrop.getToken ? { getToken: backdrop.getToken } : {}),
          onTileLoad: (ms) => this.#perf.recordTileLoad(ms),
          onTileError: (e) => {
            // Every failure is logged in full, so "N tile errors" is never a dead end.
            console.warn(`[wcad] tile failed: HTTP ${e.status || 'no response'} ${e.url} — ${e.message}`);
            const tile = /\/(\d+\/\d+\/\d+)\.mvt/.exec(e.url)?.[1] ?? e.url;
            this.#perf.recordTileError(`${e.status || 'no response'} on tile ${tile}: ${e.message}`);
          },
          onTileRequest: (outcome) => this.#perf.countRequest('tile', outcome),
          // Tiles the editable cells already draw are not requested (spec T).
          drawnByCells: (z, x, y) => this.#coverage.kind === 'loaded' && tileDrawnByCells(this.#cells, { z, x, y }),
        });
      layers.push(this.#backdropLayer);
    }

    this.#workingLayer.setZIndex(WORKING_Z);
    this.#highlightLayer.setZIndex(WORKING_Z + 1);
    this.#textLayer.setZIndex(WORKING_Z + 2);
    sketchLayer.setZIndex(25);
    snapLayer.setZIndex(30);
    layers.push(this.#workingLayer as never, this.#highlightLayer, this.#textLayer, sketchLayer, snapLayer);

    this.#map = new OlMap({
      target,
      layers: layers as never,
      view: new View(
        options.view
          ? { projection, center: [options.view.center[0], options.view.center[1]], resolution: options.view.resolution }
          : { projection, center, zoom: 14 },
      ),
      controls: [],
    });

    this.#perf.start();

    // Left-drag pans in Pan and the drawing tools, and draws the selection rectangle in Select.
    this.#dragPan = this.#map
      .getInteractions()
      .getArray()
      .find((i): i is DragPan => i instanceof DragPan);
    this.#doubleClickZoom = this.#map
      .getInteractions()
      .getArray()
      .find((i): i is DoubleClickZoom => i instanceof DoubleClickZoom);

    // Our own snapping (knowledge/snapping-spec.md) instead of OpenLayers' Snap: the spec needs a
    // screen-pixel distance with a tie rule, exact stored coordinates, one visible target, F3/Alt,
    // and the Arc tool — which listens to map clicks — snapping the same way as Draw.
    // Like OpenLayers' Snap, it rewrites the event's coordinate before Draw sees it, so the point
    // Draw stores is the target's exact coordinate, not the mouse position.
    this.#snapInteraction = new Interaction({ handleEvent: this.#applySnap });
    this.#map.addInteraction(this.#snapInteraction);

    this.#selectInteraction = new PointerInteraction({
      handleDownEvent: this.#onSelectDown,
      handleDragEvent: this.#onSelectDrag,
      handleUpEvent: this.#onSelectUp,
    });
    this.#map.addInteraction(this.#selectInteraction);

    this.#rectEl = document.createElement('div');
    this.#rectEl.className = 'select-rect';
    this.#rectEl.hidden = true;
    this.#map.getViewport().appendChild(this.#rectEl);

    this.#map.on('pointermove', this.#onPointerMove);
    this.#map.on('click', this.#onClick);
    // Spec R: nothing loads while the view moves; 0.5 s after it stops, the editable copy loads.
    this.#map.on('movestart', () => this.#loader.moved());
    this.#map.on('moveend', () => {
      this.#loader.settled();
      const v = this.viewState();
      if (v) this.#events.onViewChanged?.(v);
    });
    const viewport = this.#map.getViewport();
    viewport.addEventListener('contextmenu', this.#onContextMenu);
    viewport.addEventListener('pointerdown', this.#onViewportDown);
    window.addEventListener('pointerup', this.#onViewportUp);
    document.addEventListener('keydown', this.#onKeyDown);
    document.addEventListener('keyup', this.#onKeyUp);
    window.addEventListener('blur', this.#onWindowBlur);

    this.setTool(DEFAULT_TOOL);
    this.#emitSnapState();
    void this.#loader.now();
    this.#startChangePolling();
  }

  /** The current view, to restore it in a rebuilt map. */
  viewState(): ViewState | null {
    const v = this.#map.getView();
    const c = v.getCenter();
    const r = v.getResolution();
    return c && r ? { center: [c[0]!, c[1]!], resolution: r } : null;
  }

  /** The last working-copy load, for the status bar (performance spec §1). */
  get lastLoad(): LoadStats | null {
    return this.#lastLoad;
  }

  /** Objects currently held in the working copy. */
  get workingCount(): number {
    return this.#records.size;
  }

  /** True when the view holds more objects than the working copy may (spec H). */
  get tooManyInView(): boolean {
    return this.#coverage.kind === 'too-many';
  }

  get map(): OlMap {
    return this.#map;
  }

  /** Live performance counters, matching the budgets in the architecture document. */
  perfSnapshot(): PerfSnapshot {
    return this.#perf.snapshot();
  }

  get tileScheme(): TileScheme | null {
    return this.#scheme;
  }

  get selectedIds(): readonly string[] {
    return [...this.#selectedIds];
  }

  setBasemapVisible(visible: boolean): void {
    this.#basemap.setVisible(visible);
  }

  /** Read-only roles (Viewer, Geometry viewer): drawing tools and deleting are unavailable. */
  setReadOnly(readOnly: boolean): void {
    this.#readOnly = readOnly;
    if (readOnly && isDrawingTool(this.#tool)) this.setTool('pan');
  }

  setTool(tool: ToolName): void {
    if (this.#readOnly && isDrawingTool(tool)) tool = 'pan';
    this.#tool = tool;
    this.#resetArc();
    this.#lineChain = EMPTY_CHAIN;
    this.#cancelGesture();
    this.#setHover(null);
    if (this.#draw) {
      this.#map.removeInteraction(this.#draw);
      this.#draw = null;
    }
    this.#sketching = false;

    const drawing = isDrawingTool(tool);
    // Spec §6: switching to a drawing tool clears the selection. Switching to Pan keeps it.
    if (drawing) this.clearSelection();

    this.#dragPan?.setActive(tool !== 'select');
    // Click-by-click tools: a double-click is two points, never a zoom (line spec §4).
    this.#doubleClickZoom?.setActive(tool !== 'line' && tool !== 'arc3');
    this.#selectInteraction.setActive(tool === 'select');
    this.#snapInteraction.setActive(drawing);
    this.#setSnapTarget(null);

    this.#setCursor(tool === 'pan' ? 'grab' : tool === 'select' ? 'default' : 'crosshair');
    this.#events.onStatus(TOOL_GUIDE[tool]);

    // Line and Arc place their points from map clicks themselves; the rest use OpenLayers' Draw.
    if (!drawing || tool === 'arc3' || tool === 'line' || tool === 'text') return;

    const type = { point: 'Point', polyline: 'LineString', polygon: 'Polygon', circle: 'Circle' }[
      tool as 'point' | 'polyline' | 'polygon' | 'circle'
    ] as 'Point' | 'LineString' | 'Polygon' | 'Circle';

    this.#draw = new Draw({
      source: this.#workingSource,
      type,
      stopClick: true,
      // Left button only. OpenLayers' default accepts ANY button, so a right-click meant to open
      // the object menu added a vertex instead (selection spec §4). Alt is allowed on purpose:
      // Alt+click is how the user places a point with snapping suspended (snapping spec §5).
      condition: (e) => {
        const o = e.originalEvent as PointerEvent;
        return o.button === 0 && !o.ctrlKey && !o.metaKey && !o.shiftKey;
      },
      // The shared in-progress style instead of OpenLayers' default (drawing-style spec §1). It
      // also hides the crosshair while a snap target is shown (spec §4).
      style: (feature) => this.#sketchStyles.forDraw(feature, this.#tool, this.#sketchContext()),
      ...(tool === 'polyline' ? { minPoints: 2 } : {}),
      ...(tool === 'polygon' ? { minPoints: 3 } : {}),
    });
    this.#draw.on('drawstart', (evt) => {
      this.#sketchFeature = evt.feature as Feature;
      this.#sketching = true;
    });
    this.#draw.on('drawabort', () => {
      this.#sketchFeature = null;
      this.#sketching = false;
    });
    this.#draw.on('drawend', (evt) => {
      this.#sketchFeature = null;
      this.#sketching = false;
      void this.#persistDrawn(evt.feature as Feature);
    });
    this.#map.addInteraction(this.#draw);
    // Snapping must be added after Draw: OpenLayers hands events to the most recently added
    // interaction first, so the coordinate is already snapped when Draw reads it.
    this.#map.removeInteraction(this.#snapInteraction);
    this.#map.addInteraction(this.#snapInteraction);
  }

  /**
   * Marks the object an open menu acts on with the hover highlight (spec §4), so it stays clear
   * which object the menu belongs to after the pointer moves onto the menu. Null when it closes.
   */
  setMenuTarget(id: string | null): void {
    if (id === this.#menuTargetId) return;
    this.#menuTargetId = id;
    this.#restyle();
  }

  /** Restyles drawing in progress for the drawing-area background (drawing-style spec §2). */
  setBackground(bg: Background): void {
    this.#sketchStyles = new SketchStyles(bg);
    this.#sketchLayer.changed();
    this.#draw?.getOverlay().changed();
  }

  #sketchContext(): SketchContext {
    return { snapped: this.#snapTarget !== null, cursor: this.#lastCursor };
  }

  /** Clears the selection and its highlight. */
  clearSelection(): void {
    this.#setSelection(new Set());
  }

  /** Reloads the working set from the store, e.g. after a change made outside the map. */
  refresh(): Promise<void> {
    return this.#reloadViewport();
  }

  /**
   * Deletes objects by id, using the store's current versions so a concurrent edit is reported as
   * a conflict rather than silently overwritten. Deleted ids leave the selection.
   */
  async deleteElements(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    if (this.#readOnly) {
      this.#events.onStatus('Your role in this project is read-only.');
      return 0;
    }
    // Versions come from the working copy; only objects not held locally are asked for.
    const local = ids.map((id) => this.#records.get(id)).filter((r): r is ElementRecord => r !== undefined);
    const missing = ids.filter((id) => !this.#records.has(id));
    const records = missing.length ? [...local, ...(await this.#store.getExact(missing))] : local;
    if (records.length === 0) return 0;
    const res = await this.#store.commit(
      this.#projectId,
      records.map((r): Change => ({ op: 'delete', id: r.id, baseVersion: r.version })),
    );
    if (!res.ok) {
      this.#events.onStatus('Delete rejected: an object changed elsewhere. Reloaded.');
      await this.#reloadViewport();
      return 0;
    }
    const deleted = records.map((r) => r.id);
    const remaining = new Set(this.#selectedIds);
    for (const id of deleted) remaining.delete(id);
    this.#setSelection(remaining);
    this.#applyOwnCommit([], deleted, res.seq, deleted.length);
    this.#events.onElementsDeleted(deleted);
    this.#events.onStatus(`${deleted.length} object${deleted.length === 1 ? '' : 's'} deleted.`);
    return deleted.length;
  }

  /** Adds a point from the typed command line, so typed and mouse entry share one path. */
  addTypedPoint(point: Coord3): void {
    if (this.#tool === 'arc3') {
      this.#onArcPoint(point);
      return;
    }
    if (this.#tool === 'line') {
      this.#onLinePoint([point[0], point[1]]);
      return;
    }
    if (this.#tool === 'text') {
      this.#placeText([point[0], point[1]]);
      return;
    }
    if (this.#draw) {
      this.#draw.appendCoordinates([[point[0], point[1]]]);
      this.#events.onStatus(`Appended ${point[0].toFixed(3)}, ${point[1].toFixed(3)}`);
      return;
    }
    this.#events.onStatus('Select a drawing tool before entering coordinates.');
  }

  finishDrawing(): void {
    if (this.#tool === 'line') this.#endLineChain();
    else if (this.#tool === 'polyline' || this.#tool === 'polygon') this.#draw?.finishDrawing();
  }

  abortDrawing(): void {
    this.#draw?.abortDrawing();
    this.#sketching = false;
    this.#resetArc();
    // Ending a Line chain keeps the segments already created (line spec §2).
    if (this.#tool === 'line') this.#endLineChain();
  }

  /** Something is being drawn: a Draw sketch, arc points, or a Line chain. */
  #inProgress(): boolean {
    return this.#sketching || this.#arcClicks.length > 0 || chainActive(this.#lineChain);
  }

  /** Size of the map window in pixels, or null before it is laid out. */
  mapSize(): [number, number] | null {
    const size = this.#map.getSize();
    return size && size[0]! > 0 && size[1]! > 0 ? [size[0]!, size[1]!] : null;
  }

  /** Moves the view to `view` (from viewFit.fitExtent), briefly animated. */
  fitTo(view: ViewState): void {
    this.#map.getView().animate({ center: [view.center[0], view.center[1]], resolution: view.resolution, duration: 250 });
  }

  dispose(): void {
    this.#perf.stop();
    if (this.#changeTimer !== null) window.clearInterval(this.#changeTimer);
    this.#loadSeq++;
    this.#loader.dispose();
    document.removeEventListener('keydown', this.#onKeyDown);
    document.removeEventListener('keyup', this.#onKeyUp);
    window.removeEventListener('blur', this.#onWindowBlur);
    window.removeEventListener('pointerup', this.#onViewportUp);
    const viewport = this.#map.getViewport();
    viewport.removeEventListener('contextmenu', this.#onContextMenu);
    viewport.removeEventListener('pointerdown', this.#onViewportDown);
    this.#map.setTarget(undefined);
  }

  // ---------------------------------------------------------------------------- selection state

  #styleFor = (feature: FeatureLike): Style | Style[] => {
    const id = feature.get('elementId') as string | undefined;
    if (id !== undefined && this.#selectedIds.has(id)) return selectedStyle(feature);
    if (id !== undefined && (id === this.#hoverId || id === this.#menuTargetId)) return HOVER_STYLE;
    return WORKING_STYLE;
  };

  /** The only place the selection changes. Every caller is a deliberate user gesture. */
  #setSelection(next: Set<string>): void {
    if (sameSelection(next, this.#selectedIds)) return;
    this.#selectedIds = next;
    this.#restyle();
    this.#events.onSelectionChanged([...next]);
    // A selected object is about to be used: make sure its geometry is exact (spec U).
    void this.#ensureExact([...next]);
    if (this.#tool === 'select') this.#events.onStatus(this.#selectionStatus());
  }

  #selectionStatus(): string {
    const n = this.#selectedIds.size;
    if (n === 0) return TOOL_GUIDE.select;
    if (n === 1) {
      const [id] = this.#selectedIds;
      const kind = this.#records.get(id!)?.kind;
      return `${describeKind(kind)} selected (read-only). Esc to clear.`;
    }
    return `${n} objects selected (read-only). Esc to clear.`;
  }

  #setHover(id: string | null): void {
    if (id === this.#hoverId) return;
    this.#hoverId = id;
    this.#restyle();
    if (this.#tool === 'select') this.#setCursor(id ? 'pointer' : 'default');
  }

  /**
   * The working-set feature id under a pixel, or null.
   *
   * Never hit-tests the backdrop: its coordinates are quantized, so a "selection" made from it
   * would be subtly wrong and unfixable downstream. Measured, because hover-to-highlight has a
   * 16 ms budget at any drawing size.
   */
  #hitAt(pixel: number[]): string | null {
    // From geometry and the source's spatial index (spec Y): the same answer whichever renderer
    // draws the editable copy, and no read-back from the graphics card.
    return this.#perf.measureHitTest(() => {
      const at = this.#map.getCoordinateFromPixel(pixel);
      if (!at) return null;
      const t = 6 * (this.#map.getView().getResolution() ?? 1);
      const box: [number, number, number, number] = [at[0]! - t, at[1]! - t, at[0]! + t, at[1]! + t];
      const candidates = [...this.#workingSource.getFeaturesInExtent(box), ...this.#textSource.getFeaturesInExtent(box)];
      const hit = pickNearest(candidates, [at[0]!, at[1]!], t);
      return (hit?.get('elementId') as string | undefined) ?? null;
    });
  }

  // ---------------------------------------------------------------------------- graphics (spec Y)

  /** WebGL when asked and it works; otherwise the 2D canvas. */
  #createWorkingLayer(): VectorLayer<VectorSource<Feature>> | WebGLVectorLayer<VectorSource<Feature>> {
    if (this.#webgl) {
      try {
        const layer = new WebGLVectorLayer({
          source: this.#workingSource,
          style: WORKING_FLAT_STYLE,
          // Hit testing is done from geometry (#hitAt), never read back from the GPU.
          disableHitDetection: true,
        });
        this.#watchWebGL(layer);
        return layer;
      } catch (err) {
        console.warn('[wcad] WebGL drawing unavailable, using the 2D canvas:', err);
        this.#webgl = false;
      }
    }
    return new VectorLayer({ source: this.#workingSource, style: this.#styleFor });
  }

  /**
   * WebGL can fail silently — a browser policy that blocks OpenLayers' helper worker leaves the
   * layer drawing nothing, with no error. So the first frames are checked: if objects are in view
   * but no pixel was drawn within a few seconds, the editable copy switches to the 2D canvas.
   */
  #watchWebGL(layer: WebGLVectorLayer<VectorSource<Feature>>): void {
    let drawn = false;
    let firstWithObjects = 0;
    const onRender = (ev: { context?: unknown }) => {
      if (drawn || this.#workingLayer !== layer) return;
      const view = this.#viewExtent();
      if (this.#workingSource.getFeaturesInExtent([...view]).length === 0) return;
      const gl = ev.context as WebGLRenderingContext | undefined;
      if (!gl || typeof gl.readPixels !== 'function') return;
      if (anyPixelDrawn(gl)) {
        drawn = true;
        layer.un('postrender', onRender as never);
        return;
      }
      firstWithObjects ||= performance.now();
      if (performance.now() - firstWithObjects > WEBGL_CHECK_MS) {
        layer.un('postrender', onRender as never);
        console.warn('[wcad] WebGL drew nothing for objects in view; switching to the 2D canvas.');
        this.setWebGL(false);
        this.#events.onGraphicsFallback?.();
        this.#events.onStatus('Graphics card drawing did not work in this browser; using standard drawing.');
      }
    };
    layer.on('postrender', onRender as never);
    // OpenLayers draws only when something changes: make sure the check gets its frames.
    const poke = window.setInterval(() => {
      if (drawn || this.#workingLayer !== layer) window.clearInterval(poke);
      else this.#map.render();
    }, 500);
  }

  /** Switches the editable copy between WebGL and the 2D canvas, keeping everything loaded. */
  setWebGL(on: boolean): void {
    if (on === this.#webgl) return;
    const old = this.#workingLayer;
    this.#webgl = on;
    this.#workingLayer = this.#createWorkingLayer();
    this.#workingLayer.setZIndex(WORKING_Z);
    this.#map.removeLayer(old as never);
    this.#map.addLayer(this.#workingLayer as never);
    old.dispose();
    this.#rebuildFeatures();
    this.#restyle();
  }

  get usesWebGL(): boolean {
    return this.#webgl;
  }

  /** Selection and hover look: restyle the canvas layer, or redraw the overlay over WebGL. */
  #restyle(): void {
    this.#textLayer.changed();
    if (!this.#webgl) {
      this.#highlightSource.clear();
      this.#workingLayer.changed();
      return;
    }
    const ids = new Set(this.#selectedIds);
    if (this.#hoverId) ids.add(this.#hoverId);
    if (this.#menuTargetId) ids.add(this.#menuTargetId);
    const tolerance = this.#displayTolerance();
    const features: Feature[] = [];
    for (const id of ids) {
      const rec = this.#records.get(id);
      // Texts show their own highlight (#textStyle).
      const f = rec && rec.kind !== 'text' ? toFeature(rec, tolerance, false) : null;
      if (f) features.push(f);
    }
    this.#highlightSource.clear();
    this.#highlightSource.addFeatures(features);
  }

  /** Features again from the records, for the current renderer (circles are rings under WebGL). */
  #rebuildFeatures(): void {
    const tolerance = this.#displayTolerance();
    const features: Feature[] = [];
    for (const rec of this.#records.values()) {
      if (rec.kind === 'text') continue; // the text layer does not depend on the renderer
      const f = rec.kind === 'insert' && this.#blockDefs.has(rec.blockId ?? '') ? this.#blockFeatures(rec, tolerance)?.main : toFeature(rec, tolerance, this.#webgl);
      if (f) {
        f.setId(rec.id);
        features.push(f);
      }
    }
    this.#workingSource.clear();
    this.#workingSource.addFeatures(features);
  }

  /** Ids of working-set objects selected by a rectangle in map coordinates (spec §3.2). */
  #idsInRect(rect: Extent, mode: RectMode): string[] {
    const ids: string[] = [];
    const extent: [number, number, number, number] = [rect[0], rect[1], rect[2], rect[3]];
    if (mode === 'window') {
      // Fully inside: the object's whole extent lies within the rectangle.
      for (const f of [...this.#workingSource.getFeaturesInExtent(extent), ...this.#textSource.getFeaturesInExtent(extent)]) {
        const geom = f.getGeometry();
        const id = f.get('elementId') as string | undefined;
        if (geom && id && extentContains(rect, geom.getExtent() as unknown as Extent)) ids.push(id);
      }
    } else {
      // Touching: exact geometry-against-rectangle intersection, not just overlapping extents —
      // otherwise a long diagonal line would be "touched" by a box nowhere near it.
      const touched = (f: Feature) => {
        const id = f.get('elementId') as string | undefined;
        if (id) ids.push(id);
      };
      this.#workingSource.forEachFeatureIntersectingExtent(extent, touched);
      this.#textSource.forEachFeatureIntersectingExtent(extent, touched);
    }
    return ids;
  }

  // ---------------------------------------------------------------------------- select gestures

  #onSelectDown = (evt: MapBrowserEvent): boolean => {
    const e = evt.originalEvent as PointerEvent;
    if (e.button !== 0) return false;
    this.#gesture = {
      startPixel: [evt.pixel[0]!, evt.pixel[1]!],
      lastPixel: [evt.pixel[0]!, evt.pixel[1]!],
      modifier: modifierFrom(e),
      dragging: false,
      cancelled: false,
    };
    return true;
  };

  #onSelectDrag = (evt: MapBrowserEvent): void => {
    const g = this.#gesture;
    if (!g || g.cancelled) return;
    g.lastPixel = [evt.pixel[0]!, evt.pixel[1]!];
    if (!g.dragging && isDrag(g.startPixel, g.lastPixel)) {
      g.dragging = true;
      this.#setHover(null);
    }
    if (g.dragging) this.#drawRect(g.startPixel, g.lastPixel);
  };

  #onSelectUp = (evt: MapBrowserEvent): boolean => {
    const g = this.#gesture;
    this.#gesture = null;
    this.#hideRect();
    if (!g || g.cancelled) return false;

    const end: [number, number] = [evt.pixel[0]!, evt.pixel[1]!];
    if (!g.dragging) {
      this.#setSelection(clickSelection(this.#selectedIds, this.#hitAt(g.startPixel), g.modifier));
      return false;
    }

    const a = this.#map.getCoordinateFromPixel(g.startPixel);
    const b = this.#map.getCoordinateFromPixel(end);
    if (!a || !b) return false;
    const rect = normalizeRect([a[0]!, a[1]!], [b[0]!, b[1]!]);
    const ids = this.#idsInRect(rect, rectMode(g.startPixel[0], end[0]));
    this.#setSelection(applySelection(this.#selectedIds, ids, g.modifier));
    return false;
  };

  #cancelGesture(): void {
    if (this.#gesture) this.#gesture.cancelled = true;
    this.#hideRect();
  }

  #drawRect(start: [number, number], end: [number, number]): void {
    const el = this.#rectEl;
    el.hidden = false;
    el.className = `select-rect ${rectMode(start[0], end[0])}`;
    el.style.left = `${Math.min(start[0], end[0])}px`;
    el.style.top = `${Math.min(start[1], end[1])}px`;
    el.style.width = `${Math.abs(end[0] - start[0])}px`;
    el.style.height = `${Math.abs(end[1] - start[1])}px`;
  }

  #hideRect(): void {
    this.#rectEl.hidden = true;
  }

  // ---------------------------------------------------------------------------- other input

  #onPointerMove = (evt: MapBrowserEvent): void => {
    // Map listeners run BEFORE interactions in OpenLayers, so the snapping interaction has not yet
    // rewritten this event: resolve the snap here too, so the coordinate readout, the target
    // indicator and the arc preview all show where a click would actually land.
    this.#lastPixel = [evt.pixel[0]!, evt.pixel[1]!];
    const target = isDrawingTool(this.#tool) ? this.#resolveSnap(evt.pixel, altKeyOf(evt)) : null;
    this.#setSnapTarget(target);
    const c = target ? [target.x, target.y] : evt.coordinate;
    this.#lastCursor = [c[0]!, c[1]!];
    this.#events.onPointerMove([c[0]!, c[1]!, 0]);

    // Hover highlights in every tool, so the user sees what a right-click will act on (spec §3.3).
    if (!evt.dragging && !this.#gesture) this.#setHover(this.#hitAt(evt.pixel));
    if (!isDrawingTool(this.#tool)) return;
    if (this.#tool === 'arc3') this.#renderArcSketch([c[0]!, c[1]!, 0]);
    if (this.#tool === 'line') this.#renderLineSketch([c[0]!, c[1]!]);
    this.#ensureSnapCandidates(evt.coordinate);
  };

  /** Map clicks matter to Arc and Line; Select uses its own gesture, Pan ignores clicks. */
  #onClick = (evt: MapBrowserEvent): void => {
    if (this.#tool !== 'arc3' && this.#tool !== 'line' && this.#tool !== 'text') return;
    const button = (evt.originalEvent as MouseEvent | undefined)?.button ?? 0;
    if (button !== 0) return;
    // Runs before the snapping interaction (see #onPointerMove), so snap explicitly.
    const target = this.#resolveSnap(evt.pixel, altKeyOf(evt));
    const c = target ? [target.x, target.y] : evt.coordinate;
    if (this.#tool === 'arc3') this.#onArcPoint([c[0]!, c[1]!, 0]);
    else if (this.#tool === 'text') this.#placeText([c[0]!, c[1]!]);
    else this.#onLinePoint([c[0]!, c[1]!]);
  };

  // ---------------------------------------------------------------------------- texts (text spec)

  /** The Text tool's anchor: the shell asks for the content there. */
  #placeText(at: [number, number]): void {
    const px = this.#map.getPixelFromCoordinate(at);
    this.#events.onTextPlace?.(at, [px?.[0] ?? 0, px?.[1] ?? 0]);
  }

  /** Saves a new single-line text at `at` (spec §5). Resolves with an error message, or null. */
  async createText(at: readonly [number, number], content: string, height: number, rotation: number): Promise<string | null> {
    if (this.#readOnly) return 'Your role in this project is read-only.';
    const change: Change & { op: 'create' } = {
      op: 'create',
      element: {
        projectId: this.#projectId,
        layerId: 'default',
        kind: 'text',
        crs: this.#crsCode,
        coords: [[at[0], at[1], 0]],
        params: { height, rotation, widthFactor: 1, halign: 0, valign: 0 },
        text: content,
      },
    };
    try {
      const res = await this.#store.commit(this.#projectId, [change]);
      if (!res.ok || !res.ids[0]) return 'The text was not saved.';
      this.#applyOwnCommit([this.#localRecord(res.ids[0], res.versions[0] ?? 1, change)], [], res.seq, 1);
      this.#events.onStatus(`Text created. ${TOOL_GUIDE.text}`);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }

  /** Saves a text's new content and parameters from Properties (spec §5), with the version check. */
  async updateText(id: string, content: string, params: Record<string, number>): Promise<string | null> {
    if (this.#readOnly) return 'Your role in this project is read-only.';
    const rec = this.#records.get(id) ?? (await this.#store.getExact([id]))[0];
    if (!rec) return 'The text no longer exists.';
    try {
      const res = await this.#store.commit(this.#projectId, [{ op: 'update', id, baseVersion: rec.version, element: { text: content, params } }]);
      if (!res.ok) return 'Not saved: the text was changed by someone else. Reopen it.';
      const [fresh] = await this.#store.getExact([id]);
      if (fresh) {
        this.#addWorking([fresh]);
        this.#afterWorkingChange();
      }
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }

  /**
   * A text's look at this zoom (spec §4): drawn at its anchor in drawing units, hidden below
   * 4 pixels; a selected or hovered text also shows its box.
   */
  #textStyle = (feature: FeatureLike, resolution: number): Style[] | undefined => {
    const id = feature.get('elementId') as string | undefined;
    const rec = id ? this.#records.get(id) : undefined;
    // A text inside a block carries its own content and parameters (block-management spec §4).
    const blockText = feature.get('blockText') as { text: string; params: Record<string, number> } | undefined;
    if (!rec || (rec.kind !== 'text' && !blockText)) return undefined;
    const p = textParams(blockText ? blockText.params : rec.params);
    const content = blockText ? blockText.text : (rec.text ?? '');
    const selected = this.#selectedIds.has(rec.id);
    const hover = rec.id === this.#hoverId || rec.id === this.#menuTargetId;
    const color = selected ? SELECT_COLOR : hover ? '#3b82f6' : '#2b6cb0';
    const styles: Style[] = [];
    if (selected || hover) {
      styles.push(new Style({ stroke: new Stroke({ color, width: selected ? 2 : 1, lineDash: [4, 3] }) }));
    }
    if (textVisible(p.height, resolution)) {
      const place = olTextPlacement(p);
      styles.push(
        new Style({
          geometry: feature.get('anchor') as Point,
          text: new TextStyle({
            text: content,
            font: textFont(p.height, resolution),
            textAlign: place.textAlign,
            textBaseline: place.textBaseline,
            rotation: place.rotation,
            scale: place.scale,
            rotateWithView: true,
            overflow: true,
            fill: new Fill({ color }),
          }),
        }),
      );
    }
    return styles;
  };

  // ---------------------------------------------------------------------------- snapping

  /**
   * The snapping interaction: rewrites each event's coordinate to the active target's exact
   * stored coordinate before Draw handles it (snapping spec §4). Always lets the event continue.
   */
  #applySnap = (evt: MapBrowserEvent): boolean => {
    if (!evt.pixel || !evt.coordinate) return true;
    const target = this.#resolveSnap(evt.pixel, altKeyOf(evt));
    if (target) {
      evt.coordinate = [target.x, target.y];
      evt.pixel = this.#map.getPixelFromCoordinate(evt.coordinate);
    }
    return true;
  };

  /** The active target at a pixel, or null (spec §3, §8). Synchronous: reads the geometry cache. */
  #resolveSnap(pixel: number[], altKey: boolean): SnapTarget | null {
    if (!isDrawingTool(this.#tool)) return null;
    if (!snapActive({ enabled: this.#snapEnabled, altHeld: altKey || this.#altHeld })) return null;
    const cache = this.#snapCache;
    if (!cache || cache.geoms.length === 0) return null;
    const cursor = this.#map.getCoordinateFromPixel(pixel);
    if (!cursor) return null;
    const res = this.#map.getView().getResolution() ?? 1;
    return findSnap(cache.geoms, {
      cursor: [cursor[0]!, cursor[1]!],
      // Screen pixels → CRS units at this zoom: the same 10 px at every zoom level.
      tolerance: SNAP_DISTANCE_PX * res,
      modes: this.#snapModes,
      reference: perpendicularAvailable(this.#tool) ? this.#sketchReference() : null,
    });
  }

  /**
   * The last placed vertex of the polyline/polygon being drawn, or null before the first click.
   * OpenLayers keeps the moving cursor as the sketch's final coordinate (and a polygon ring also
   * repeats its first vertex), so the last PLACED vertex sits just before those.
   */
  #sketchReference(): [number, number] | null {
    if (this.#tool === 'line') {
      const s = this.#lineChain.start;
      return s ? [s[0], s[1]] : null;
    }
    const geom = this.#sketchFeature?.getGeometry();
    let c: number[] | undefined;
    if (geom instanceof LineString) {
      const coords = geom.getCoordinates();
      c = coords.length >= 2 ? coords[coords.length - 2] : undefined;
    } else if (geom instanceof Polygon) {
      const ring = geom.getCoordinates()[0] ?? [];
      c = ring.length >= 3 ? ring[ring.length - 3] : undefined;
    }
    return c ? [c[0]!, c[1]!] : null;
  }

  /** Sets the ticked snap modes (spec §7). */
  setSnapModes(modes: ReadonlySet<SnapMode>): void {
    this.#snapModes = new Set(modes);
    this.#refreshSnapAtCursor();
  }

  /** Snapping master switch, from the Snap menu (spec §7, §8). */
  setSnapEnabled(enabled: boolean): void {
    if (enabled !== this.#snapEnabled) this.toggleSnap();
  }

  /** Shows exactly one target, or none (spec §3), and reports it to the status bar. */
  #setSnapTarget(target: SnapTarget | null): void {
    const prev = this.#snapTarget;
    const same =
      prev === target ||
      (prev && target && prev.elementId === target.elementId && prev.x === target.x && prev.y === target.y);
    if (same) return;
    this.#snapTarget = target;
    this.#draw?.getOverlay().changed();
    this.#sketchLayer.changed();
    this.#snapIndicatorSource.clear();
    if (target) {
      const f = new Feature(new Point([target.x, target.y]));
      f.set('snapStyle', target.elementKind === 'point' && target.mode === 'endpoint' ? 'point' : target.mode);
      this.#snapIndicatorSource.addFeature(f);
    }
    this.#emitSnapState();
  }

  #emitSnapState(): void {
    this.#events.onSnapState({
      enabled: this.#snapEnabled,
      label: snapStatusLabel(this.#snapEnabled, this.#snapTarget),
    });
  }

  /** Re-evaluates the target at the last cursor position, e.g. after F3, Alt or new candidates. */
  #refreshSnapAtCursor(): void {
    this.#setSnapTarget(this.#lastPixel ? this.#resolveSnap(this.#lastPixel, false) : null);
  }

  /** Toggles snapping (F3, spec §5). */
  toggleSnap(): void {
    this.#snapEnabled = !this.#snapEnabled;
    this.#refreshSnapAtCursor();
    this.#emitSnapState();
    this.#events.onStatus(this.#snapEnabled ? 'Snapping on (F3).' : 'Snapping off (F3).');
  }

  /**
   * Keeps the candidate cache covering the cursor. Candidates are fetched around the CURSOR —
   * the previous implementation looked around the screen centre, so snapping silently failed
   * anywhere near the edges of the view.
   */
  #ensureSnapCandidates(cursor: number[]): void {
    const res = this.#map.getView().getResolution() ?? 1;
    const at: [number, number] = [cursor[0]!, cursor[1]!];
    if (cacheCovers(this.#snapCache?.window ?? null, at, CACHE_REFRESH_MARGIN_PX * res)) return;
    if (this.#snapFetching) return;
    void this.#fetchSnapCandidates(at, res);
  }

  async #fetchSnapCandidates(at: [number, number], res: number): Promise<void> {
    const r = CACHE_RADIUS_PX * res;
    const window: [number, number, number, number] = [at[0] - r, at[1] - r, at[0] + r, at[1] + r];
    // Performance spec J: from the working copy's own spatial index, synchronously, no request.
    // Too many objects in view (H): no working copy, so nothing to snap to.
    if (isWorkingSetSource(this.#store)) {
      ++this.#snapFetchSeq;
      this.#snapFetching = false;
      const geoms: SnapGeom[] = [];
      const approx: string[] = [];
      if (this.#coverage.kind === 'loaded') {
        for (const f of this.#workingSource.getFeaturesInExtent(window)) {
          const id = f.get('elementId') as string;
          // Never snap to simplified geometry (spec U): fetch the exact one, then snap.
          if (this.#approx.has(id)) {
            approx.push(id);
            continue;
          }
          const rec = this.#records.get(id);
          const g = rec ? snapGeomFrom(rec) : null;
          if (g) geoms.push(g);
        }
      }
      if (approx.length > 0) void this.#ensureExact(approx).then((n) => n > 0 && this.#invalidateSnapCache());
      this.#snapCache = { window, geoms };
      this.#refreshSnapAtCursor();
      return;
    }
    const seq = ++this.#snapFetchSeq;
    this.#snapFetching = true;
    try {
      // Whole exact geometry, not just vertices: Midpoint, Intersection, Perpendicular and Nearest
      // all need segments and true curves.
      const records = await this.#store.queryBBox(this.#projectId, window);
      if (seq !== this.#snapFetchSeq) return; // superseded by a newer fetch or an invalidation
      const geoms: SnapGeom[] = [];
      for (const rec of records) {
        const g = snapGeomFrom(rec);
        if (g) geoms.push(g);
      }
      this.#snapCache = { window, geoms };
      this.#refreshSnapAtCursor();
    } finally {
      if (seq === this.#snapFetchSeq) this.#snapFetching = false;
    }
  }

  /** Data or view changed: drop the cache and refetch at the cursor. */
  #invalidateSnapCache(): void {
    this.#snapCache = null;
    this.#snapFetchSeq++;
    this.#snapFetching = false;
    if (isDrawingTool(this.#tool) && this.#lastPixel) {
      const at = this.#map.getCoordinateFromPixel(this.#lastPixel);
      if (at) this.#ensureSnapCandidates(at);
    }
  }

  #onKeyUp = (e: KeyboardEvent): void => {
    if (e.key === 'Alt' && this.#altHeld) {
      this.#altHeld = false;
      this.#refreshSnapAtCursor();
    }
  };

  #onWindowBlur = (): void => {
    // A key released while the window was not focused never sends keyup.
    if (this.#altHeld) {
      this.#altHeld = false;
      this.#refreshSnapAtCursor();
    }
  };

  #onViewportDown = (e: PointerEvent): void => {
    if (this.#tool === 'pan' && e.button === 0) this.#setCursor('grabbing');
  };

  #onViewportUp = (): void => {
    if (this.#tool === 'pan') this.#setCursor('grab');
  };

  #onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    const pixel: [number, number] = [e.clientX, e.clientY];
    const decision = rightClickDecision(
      { tool: this.#tool, sketching: this.#inProgress() },
      this.#hitAt(this.#map.getEventPixel(e)),
      this.#selectedIds,
    );

    switch (decision.kind) {
      case 'finish-shape':
        this.finishDrawing();
        return;
      case 'object-menu':
        this.#setSelection(decision.selection);
        this.setMenuTarget(decision.elementId);
        this.#events.onContextMenu({ kind: 'object', elementId: decision.elementId, pixel });
        return;
      case 'view-menu':
        this.setMenuTarget(null);
        this.#events.onContextMenu({ kind: 'view', pixel });
        return;
    }
  };

  #onKeyDown = (e: KeyboardEvent): void => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (e.key === 'Alt' && isDrawingTool(this.#tool)) {
      // Held Alt suspends snapping (spec §5). preventDefault stops the browser menu taking focus.
      e.preventDefault();
      if (!this.#altHeld) {
        this.#altHeld = true;
        this.#setSnapTarget(null);
      }
      return;
    }
    const action = keyAction(e.key, tag);
    if (!action) return;

    if (action === 'zoom-data') {
      e.preventDefault(); // Home would scroll the page
      this.#events.onZoomToData?.();
      return;
    }

    if (action === 'toggle-snap') {
      e.preventDefault(); // F3 is the browser's "find next"
      this.toggleSnap();
      return;
    }

    if (action === 'cancel') {
      this.#events.onContextMenu(null);
      if (this.#tool === 'select') {
        // Esc during a rectangle drag cancels only the drag; otherwise it deselects everything.
        if (this.#gesture?.dragging && !this.#gesture.cancelled) this.#cancelGesture();
        else this.clearSelection();
      } else if (this.#inProgress()) {
        const wasLine = this.#tool === 'line';
        this.abortDrawing();
        if (!wasLine) this.#events.onStatus(`Cancelled. ${TOOL_GUIDE[this.#tool]}`);
      } else if (isDrawingTool(this.#tool)) {
        // Nothing in progress: a second Esc leaves the drawing tool, as in most CAD programs.
        this.#events.onRequestTool('select');
      }
      return;
    }

    if (action === 'delete') {
      if (this.#tool === 'select' && this.#selectedIds.size > 0) {
        e.preventDefault();
        this.#events.onContextMenu(null);
        void this.deleteElements([...this.#selectedIds]);
      }
      return;
    }

    if (action === 'finish') {
      if (this.#inProgress()) {
        e.preventDefault();
        this.finishDrawing();
      }
      return;
    }

    if (action === 'undo-vertex') {
      if (this.#tool === 'arc3' && this.#arcClicks.length > 0) {
        e.preventDefault();
        this.#arcClicks.pop();
        this.#renderArcSketch();
        this.#events.onStatus(`Arc point removed; ${this.#arcClicks.length} of 3 captured.`);
      } else if (this.#tool === 'line' && chainActive(this.#lineChain)) {
        e.preventDefault();
        void this.#undoLineSegment();
      } else if (this.#sketching && (this.#tool === 'polyline' || this.#tool === 'polygon')) {
        e.preventDefault();
        this.#draw?.removeLastPoint();
      }
    }
  };

  #setCursor(cursor: string): void {
    this.#map.getViewport().style.cursor = cursor;
  }

  // ---------------------------------------------------------------------------- line

  /**
   * A click or typed point in the Line tool (line spec §2, §4). The first point starts the chain;
   * every next point stores one independent two-point Line and the chain continues from it.
   */
  #onLinePoint(p: readonly [number, number]): void {
    const r = lineClick(this.#lineChain, p);
    this.#lineChain = r.chain;
    this.#renderLineSketch();
    if (r.kind === 'start') {
      this.#events.onStatus('Line: start point placed. Click the next point.');
      return;
    }
    if (r.kind === 'ignored') return;
    void this.#persistLineSegment(r.from, r.to);
  }

  async #persistLineSegment(from: readonly [number, number], to: readonly [number, number]): Promise<void> {
    const change: Change & { op: 'create' } = {
      op: 'create',
      element: {
        projectId: this.#projectId,
        layerId: 'default',
        kind: 'line',
        crs: this.#crsCode,
        coords: [
          [from[0], from[1], 0],
          [to[0], to[1], 0],
        ],
      },
    };
    const res = await this.#store.commit(this.#projectId, [change]);
    if (!res.ok || !res.ids[0]) {
      this.#lineChain = segmentRejected(this.#lineChain, from, to);
      this.#events.onStatus('Line segment rejected by the store.');
      return;
    }
    this.#lineChain = segmentStored(this.#lineChain, from, to, res.ids[0]);
    this.#applyOwnCommit([this.#localRecord(res.ids[0], res.versions[0] ?? 1, change)], [], res.seq, 1);
    // Only while the chain is still going: a save finishing after Enter must not overwrite the
    // "Line ended" message.
    if (this.#tool === 'line' && chainActive(this.#lineChain)) {
      this.#events.onStatus(
        'Line created. Click the next point; Enter, right-click or Esc ends; Backspace undoes the last segment.',
      );
    }
  }

  /** Backspace in the Line tool (line spec §3): delete the last segment and step back. */
  async #undoLineSegment(): Promise<void> {
    const u = lineUndo(this.#lineChain);
    if (u.kind === 'pending') {
      this.#events.onStatus('Still saving the last segment — try again.');
      return;
    }
    this.#lineChain = u.chain;
    this.#renderLineSketch();
    if (u.kind === 'drop-start') {
      this.#events.onStatus(TOOL_GUIDE.line);
      return;
    }
    if (u.kind !== 'delete-segment') return;
    const rec = this.#records.get(u.id) ?? (await this.#store.getExact([u.id]))[0];
    if (rec) {
      const res = await this.#store.commit(this.#projectId, [{ op: 'delete', id: rec.id, baseVersion: rec.version }]);
      if (res.ok) this.#applyOwnCommit([], [rec.id], res.seq, 1);
      else await this.#reloadViewport();
    }
    this.#events.onStatus('Last segment removed. Click the next point, or Backspace again.');
  }

  #endLineChain(): void {
    const had = chainActive(this.#lineChain);
    const n = this.#lineChain.segments.length;
    this.#lineChain = EMPTY_CHAIN;
    this.#sketchSource.clear();
    if (had) this.#events.onStatus(`Line ended (${n} segment${n === 1 ? '' : 's'}). ${TOOL_GUIDE.line}`);
  }

  /** Start point and a dashed preview from it to the cursor (line spec §2). */
  #renderLineSketch(cursor?: readonly [number, number]): void {
    this.#sketchSource.clear();
    const s = this.#lineChain.start;
    if (!s) return;
    this.#sketchSource.addFeature(sketchFeature(new Point([s[0], s[1]]), 'vertex'));
    if (cursor) {
      this.#sketchSource.addFeature(sketchFeature(new LineString([[s[0], s[1]], [cursor[0], cursor[1]]]), 'rubber'));
      this.#sketchSource.addFeature(sketchFeature(new Point([cursor[0], cursor[1]]), 'cursor'));
    }
  }

  // ---------------------------------------------------------------------------- arc

  #resetArc(): void {
    this.#arcClicks = [];
    this.#sketchSource.clear();
  }

  #onArcPoint(p: Coord3): void {
    this.#arcClicks.push(p);
    this.#renderArcSketch();
    const next = ['', 'Now click a point on the arc.', 'Now click the end point.'][this.#arcClicks.length] ?? '';
    this.#events.onStatus(`Arc point ${this.#arcClicks.length} of 3 captured. ${next}`);
    if (this.#arcClicks.length < 3) return;

    const [a, b, c] = this.#arcClicks as [Coord3, Coord3, Coord3];
    this.#resetArc();
    let arc: Arc;
    try {
      arc = arcFrom3Points([a[0], a[1]], [b[0], b[1]], [c[0], c[1]]);
    } catch (err) {
      this.#events.onStatus(`Arc rejected: ${(err as Error).message}`);
      return;
    }
    void this.#persistArc(arc);
  }

  /**
   * Rubber-band preview while placing an arc: the clicked points, then a line to the cursor, then
   * the arc itself once two points are known. Without it the arc tool gives no feedback at all
   * until the third click.
   */
  #renderArcSketch(cursor?: Coord3): void {
    this.#sketchSource.clear();
    for (const p of this.#arcClicks) this.#sketchSource.addFeature(sketchFeature(new Point([p[0], p[1]]), 'vertex'));
    if (!cursor) return;
    this.#sketchSource.addFeature(sketchFeature(new Point([cursor[0], cursor[1]]), 'cursor'));
    if (this.#arcClicks.length === 0) return;

    const [a, b] = this.#arcClicks;
    if (this.#arcClicks.length === 1) {
      this.#sketchSource.addFeature(sketchFeature(new LineString([[a![0], a![1]], [cursor[0], cursor[1]]]), 'rubber'));
      return;
    }
    try {
      const arc = arcFrom3Points([a![0], a![1]], [b![0], b![1]], [cursor[0], cursor[1]]);
      const pts = tessellate(arc, this.#displayTolerance());
      this.#sketchSource.addFeature(sketchFeature(new LineString(pts.map((p) => [p[0], p[1]])), 'rubber'));
    } catch {
      // Collinear or coincident so far: no arc exists yet, so show the straight path instead.
      this.#sketchSource.addFeature(
        sketchFeature(new LineString([[a![0], a![1]], [b![0], b![1]], [cursor[0], cursor[1]]]), 'rubber'),
      );
    }
  }

  // ---------------------------------------------------------------------------- persistence

  /**
   * Arcs are stored as their canonical parametric definition and tessellated only for display
   * (principle P1). The stored endpoints come from the exact arc, not from the click positions,
   * so they remain valid snap targets.
   */
  async #persistArc(arc: Arc): Promise<void> {
    const tolerance = this.#displayTolerance();
    const pts = tessellate(arc, tolerance);
    const change: Change & { op: 'create' } = {
      op: 'create',
      element: {
        projectId: this.#projectId,
        layerId: 'default',
        kind: 'arc',
        crs: this.#crsCode,
        coords: [
          [pts[0]![0], pts[0]![1], 0],
          [pts[pts.length - 1]![0], pts[pts.length - 1]![1], 0],
        ],
        params: {
          cx: arc.center[0],
          cy: arc.center[1],
          r: arc.radius,
          startAngle: arc.startAngle,
          endAngle: arc.endAngle,
          ccw: arc.ccw ? 1 : 0,
        },
      },
    };
    const res = await this.#store.commit(this.#projectId, [change]);
    if (!res.ok || !res.ids[0]) {
      this.#events.onStatus('Arc commit rejected.');
      return;
    }
    this.#applyOwnCommit([this.#localRecord(res.ids[0], res.versions[0] ?? 1, change)], [], res.seq, 1);
    this.#events.onStatus(`Arc created (r = ${arc.radius.toFixed(3)}). ${TOOL_GUIDE.arc3}`);
  }

  async #persistDrawn(feature: Feature): Promise<void> {
    const geom = feature.getGeometry();
    // The drawn feature is replaced by the reloaded, store-backed one so that the id and
    // version always come from the store rather than being invented on the client.
    this.#workingSource.removeFeature(feature);
    if (!geom) return;

    let coords: number[][];
    let kind: ElementKind;
    let params: Record<string, number> | undefined;
    let radius: number | undefined;

    if (geom instanceof Point) {
      const c = geom.getCoordinates();
      coords = [[c[0]!, c[1]!, 0]];
      kind = 'point';
    } else if (geom instanceof LineString) {
      coords = dedupeConsecutive(geom.getCoordinates()).map((c) => [c[0]!, c[1]!, 0]);
      kind = 'polyline';
    } else if (geom instanceof Polygon) {
      coords = dedupeConsecutive(geom.getCoordinates()[0]!).map((c) => [c[0]!, c[1]!, 0]);
      kind = 'polygon';
    } else if (geom instanceof CircleGeom) {
      const c = geom.getCenter();
      radius = geom.getRadius();
      coords = [[c[0]! + radius, c[1]!, 0]];
      kind = 'circle';
      params = { cx: c[0]!, cy: c[1]!, r: radius };
    } else {
      this.#events.onStatus('Unsupported geometry type.');
      return;
    }

    const problem = drawnShapeProblem(kind, coords, radius);
    if (problem) {
      this.#events.onStatus(`Not created: ${problem}`);
      return;
    }

    const change: Change & { op: 'create' } = {
      op: 'create',
      element: {
        projectId: this.#projectId,
        layerId: 'default',
        kind,
        crs: this.#crsCode,
        coords,
        ...(params ? { params } : {}),
      },
    };
    const res = await this.#store.commit(this.#projectId, [change]);
    if (!res.ok || !res.ids[0]) {
      this.#events.onStatus('Commit rejected.');
      return;
    }
    this.#applyOwnCommit([this.#localRecord(res.ids[0], res.versions[0] ?? 1, change)], [], res.seq, 1);
    this.#events.onStatus(`${describeKind(kind)} created. ${TOOL_GUIDE[this.#tool]}`);
  }

  /** Tessellation tolerance derived from the current pixel size, so detail follows zoom. */
  #displayTolerance(): number {
    const res = this.#map.getView().getResolution() ?? 1;
    return Math.max(res * 0.5, 1e-6);
  }

  #viewExtent(): BBox {
    const e = this.#map.getView().calculateExtent(this.#map.getSize() ?? [800, 600]);
    return [e[0]!, e[1]!, e[2]!, e[3]!];
  }

  /** Forgets what is loaded and loads the view again (after a conflict, or on request). */
  async #reloadViewport(): Promise<void> {
    this.#coverage = { kind: 'none' };
    this.#cells.clear();
    await this.#loader.now();
  }

  /**
   * Keeps the working copy covering the view (knowledge/performance-and-sync-spec.md, H and P).
   * Inside the loaded area this costs nothing; leaving it fetches only objects not yet held; an
   * area with more than WORKING_SET_LIMIT objects leaves the map on tiles only. It never touches
   * the selection: selection is held by id, so highlights survive pans and zooms (selection §6).
   */
  async #syncViewport(signal?: AbortSignal): Promise<void> {
    const view = this.#viewExtent();
    const store = this.#store;
    if (isWorkingSetSource(store) && store.cell && this.#scheme && this.#editSeq !== null && this.#tileEpoch !== null) {
      await this.#syncCells(store, this.#scheme, signal);
      return;
    }
    if (!isWorkingSetSource(store)) {
      // Stores without a working-set endpoint (the in-memory store): the whole view each time.
      const records = await store.queryBBox(this.#projectId, view);
      this.#replaceWorking(records);
      this.#coverage = { kind: 'loaded', area: view };
      this.#afterWorkingChange();
      return;
    }

    const step = nextLoad(this.#coverage, view);
    if (step.kind === 'none') {
      this.#retessellateIfZoomed();
      return;
    }
    const seq = ++this.#loadSeq;
    try {
      let area = step.area;
      let exclude = step.exclude;
      const held = exclude ? this.#countTouching(area) : 0;
      let r = await store.workingSet(area, { exclude, limit: Math.max(0, WORKING_SET_LIMIT - held) });
      if (seq !== this.#loadSeq) return;
      if (r.truncated && step.fallback) {
        area = step.fallback;
        exclude = null;
        r = await store.workingSet(area, { limit: WORKING_SET_LIMIT });
        if (seq !== this.#loadSeq) return;
      }
      if (r.stats) this.#lastLoad = r.stats;
      if (r.truncated) {
        this.#replaceWorking([]);
        this.#coverage = { kind: 'too-many', area: view };
        this.#afterWorkingChange();
        this.#events.onStatus(
          `Zoom in to select, snap or edit (more than ${WORKING_SET_LIMIT.toLocaleString('en')} objects in view).`,
        );
        return;
      }
      if (exclude) {
        this.#pruneOutside(area);
        this.#addWorking(r.elements);
      } else {
        this.#replaceWorking(r.elements);
      }
      const wasTooMany = this.#coverage.kind === 'too-many';
      this.#coverage = { kind: 'loaded', area };
      this.#afterWorkingChange();
      if (wasTooMany) this.#events.onStatus(TOOL_GUIDE[this.#tool]);
    } catch (err) {
      if (seq === this.#loadSeq) this.#events.onStatus(`Could not load objects: ${(err as Error).message}`);
    }
  }

  #toleranceAtLoad = 0;

  #replaceWorking(records: readonly ElementRecord[]): void {
    this.#workingSource.clear();
    this.#textSource.clear();
    this.#blockExtras.clear();
    this.#records.clear();
    this.#approx.clear();
    this.#addWorking(records);
  }

  /**
   * Adds or replaces records (by id) in the working copy. `approx`: simplified geometry from a
   * zoomed-out cell (spec U) — it never replaces an exact copy of the same version.
   */
  #addWorking(records: readonly ElementRecord[], approx = false): void {
    const tolerance = this.#displayTolerance();
    this.#toleranceAtLoad = tolerance;
    const features: Feature[] = [];
    const texts: Feature[] = [];
    for (const rec of records) {
      const held = this.#records.get(rec.id);
      const simplified = approx && (rec.kind === 'polyline' || rec.kind === 'polygon') && rec.coords.length > 2;
      if (simplified && held && !this.#approx.has(rec.id) && held.version >= rec.version) continue;
      if (simplified) this.#approx.add(rec.id);
      else this.#approx.delete(rec.id);
      const old = this.#workingSource.getFeatureById(rec.id) ?? this.#textSource.getFeatureById(rec.id);
      if (old) (this.#textSource.hasFeature(old as Feature) ? this.#textSource : this.#workingSource).removeFeature(old as Feature);
      this.#removeBlockExtras(rec.id);
      const block = rec.kind === 'insert' ? this.#blockFeatures(rec, tolerance) : null;
      const feature = block ? block.main : toFeature(rec, tolerance, this.#webgl);
      if (!feature) continue;
      feature.setId(rec.id);
      this.#records.set(rec.id, rec);
      (rec.kind === 'text' ? texts : features).push(feature);
      if (block && block.texts.length > 0) {
        this.#blockExtras.set(rec.id, block.texts);
        texts.push(...block.texts);
      }
    }
    // One batched add: OpenLayers rebuilds its spatial index once instead of per feature.
    this.#workingSource.addFeatures(features);
    this.#textSource.addFeatures(texts);
  }

  #removeWorking(ids: Iterable<string>): void {
    for (const id of ids) {
      const f = this.#workingSource.getFeatureById(id);
      if (f) this.#workingSource.removeFeature(f as Feature);
      const t = this.#textSource.getFeatureById(id);
      if (t) this.#textSource.removeFeature(t as Feature);
      this.#removeBlockExtras(id);
      this.#records.delete(id);
      this.#approx.delete(id);
    }
  }

  // ---------------------------------------------------------------------------- blocks (block-management spec §4)

  /**
   * A block reference drawn as its block: the definition's lines, curves and points placed by the
   * reference's transform, and its texts on the text layer. Until the definition has arrived, a
   * small marker at the insertion point.
   */
  #blockFeatures(rec: ElementRecord, tolerance: number): { main: Feature; texts: Feature[] } | null {
    if (!rec.blockId || !rec.transform || rec.transform.length !== 6) return null;
    const def = this.#blockDefs.get(rec.blockId);
    if (!def) {
      this.#wantBlockDefinition(rec.blockId);
      return null;
    }
    const placed = placeBlock(def, rec.transform, tolerance);
    // Points inside a block: a short cross, so they stay visible and pickable as lines.
    const d = tolerance * 4;
    const paths = [...placed.paths, ...placed.points.flatMap(([x, y]) => [[[x - d, y], [x + d, y]], [[x, y - d], [x, y + d]]] as Array<Array<[number, number]>>)];
    const main = new Feature(paths.length > 0 ? new MultiLineString(paths) : new Point(rec.coords[0] ? [rec.coords[0][0]!, rec.coords[0][1]!] : [0, 0]));
    main.set('elementId', rec.id);
    main.set('version', rec.version);
    main.set('kind', rec.kind);
    const texts = placed.texts.map((t, i) => {
      const p = textParams(t.params);
      const box = textCorners(t.anchor, t.text, p);
      const f = new Feature(new Polygon([[...box, box[0]!]]));
      f.setId(`${rec.id}#t${i}`);
      f.set('elementId', rec.id);
      f.set('anchor', new Point(t.anchor));
      f.set('blockText', { text: t.text, params: t.params });
      return f;
    });
    return { main, texts };
  }

  #removeBlockExtras(id: string): void {
    const extras = this.#blockExtras.get(id);
    if (!extras) return;
    for (const f of extras) if (this.#textSource.hasFeature(f)) this.#textSource.removeFeature(f);
    this.#blockExtras.delete(id);
  }

  /** Definitions are fetched in one batch shortly after they are first needed. */
  #wantBlockDefinition(id: string): void {
    if (this.#blockDefs.has(id) || this.#blockDefsWanted.has(id) || this.#blockDefsMissing.has(id)) return;
    this.#blockDefsWanted.add(id);
    this.#blockDefsTimer ??= setTimeout(() => void this.#loadBlockDefinitions(), 30);
  }

  async #loadBlockDefinitions(): Promise<void> {
    this.#blockDefsTimer = null;
    const store = this.#store;
    const ids = [...this.#blockDefsWanted].filter((id) => !this.#blockDefs.has(id));
    if (ids.length === 0 || !isWorkingSetSource(store) || !store.blockDefinitions) return;
    try {
      for (const def of await store.blockDefinitions(ids)) this.#blockDefs.set(def.id, def);
      for (const id of ids) if (!this.#blockDefs.has(id)) this.#blockDefsMissing.add(id);
    } catch (err) {
      console.warn('[wcad] block definitions could not be loaded:', err);
      return;
    } finally {
      for (const id of ids) this.#blockDefsWanted.delete(id);
    }
    // Redraw the references that waited for these definitions.
    const loaded = new Set(ids.filter((id) => this.#blockDefs.has(id)));
    const waiting = [...this.#records.values()].filter((r) => r.kind === 'insert' && r.blockId && loaded.has(r.blockId));
    if (waiting.length > 0) {
      this.#addWorking(waiting);
      this.#afterWorkingChange();
    }
  }

  /** A loaded block definition's name, for Properties. */
  blockName(blockId: string | undefined): string | null {
    return blockId ? (this.#blockDefs.get(blockId)?.name ?? null) : null;
  }

  // ---------------------------------------------------------------------------- cells (spec S–U)

  /**
   * Keeps the editable copy covering the view with cells: the view's cells first (nearest the
   * centre), then the ring while the budget allows. Cells already held — or answered by a coarser
   * held cell — cost nothing; cells no longer needed are let go.
   */
  async #syncCells(store: WorkingSetSource, scheme: TileScheme, signal?: AbortSignal): Promise<void> {
    const t0 = performance.now();
    const view = this.#viewExtent();
    const res = this.#map.getView().getResolution() ?? 1;
    const z = cellZoomForResolution(scheme, res);
    const plan = planCells(scheme, z, view);
    const lod = cellLod(scheme, z);
    const stats = { bytes: 0, objects: 0, serverMs: 0, dbMs: 0, decodeMs: 0, fetched: 0 };
    try {
      this.#dropCells(scheme, cellsToDrop(scheme, this.#cells, plan.keep));
      if (!(await this.#fetchCells(store, missing(this.#cells, plan.view), lod, stats, signal))) return;

      // The view's own cells hold too many objects: tiles only, as before cells (spec S).
      const viewCells = plan.view.map((c) => coveringCell(this.#cells, c));
      if (viewCells.some((h) => h === null || h.tooMany) || this.#countTouching(view) > WORKING_SET_LIMIT) {
        for (const [key, h] of this.#cells) if (!h.tooMany) this.#cells.delete(key);
        this.#replaceWorking([]);
        this.#coverage = { kind: 'too-many', area: view };
        this.#afterCells();
        this.#events.onStatus(`Zoom in to select, snap or edit (more than ${WORKING_SET_LIMIT.toLocaleString('en')} objects in view).`);
        return;
      }

      // The ring, nearest first, while the editable copy stays within its budget.
      for (const c of missing(this.#cells, plan.ring)) {
        if (this.#records.size >= WORKING_SET_LIMIT) break;
        if (!(await this.#fetchCells(store, [c], lod, stats, signal))) return;
        if (this.#records.size > WORKING_SET_LIMIT) {
          this.#dropCells(scheme, [cellKeyOf(c)]);
          break;
        }
      }

      const wasTooMany = this.#coverage.kind === 'too-many';
      const area = heldArea(scheme, this.#cells);
      this.#coverage = area ? { kind: 'loaded', area } : { kind: 'none' };
      this.#afterCells();
      if (wasTooMany) this.#events.onStatus(TOOL_GUIDE[this.#tool]);
      if (stats.fetched === 0) this.#retessellateIfZoomed();
      else {
        this.#lastLoad = {
          totalMs: performance.now() - t0,
          serverMs: stats.serverMs,
          dbMs: stats.dbMs,
          decodeMs: stats.decodeMs,
          bytes: stats.bytes,
          objects: stats.objects,
        };
      }
    } catch (err) {
      if (err instanceof StaleProjectError) {
        // An import or undo changed the project: the shell re-reads it and rebuilds the map.
        this.#events.onRemoteReload?.();
        return;
      }
      if (!signal?.aborted) this.#events.onStatus(`Could not load objects: ${(err as Error).message}`);
    }
  }

  /**
   * Fetches cells, four at a time, and adds them. False when the view moved on (aborted): what
   * arrived before that is kept.
   */
  async #fetchCells(
    store: WorkingSetSource,
    cells: readonly TileCoord[],
    lod: number,
    stats: { bytes: number; objects: number; serverMs: number; dbMs: number; decodeMs: number; fetched: number },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const v = this.#editSeq!;
    const e = this.#tileEpoch!;
    for (let i = 0; i < cells.length; i += 4) {
      const batch = cells.slice(i, i + 4);
      for (const _ of batch) this.#perf.countRequest('cell', 'started');
      const results = await Promise.all(
        batch.map((c) => store.cell!(c.z, c.x, c.y, { v, e, lod, bbox: tileBBox(this.#scheme!, c), ...(signal ? { signal } : {}) })),
      );
      let aborted = false;
      results.forEach((r, k) => {
        if (r === null) {
          aborted = true;
          this.#perf.countRequest('cell', 'cancelled');
          return;
        }
        this.#addCell(batch[k]!, r, lod);
        stats.fetched++;
        if (r.stats) {
          if (r.stats.browserCache) this.#perf.countRequest('cell', 'cached');
          stats.bytes += r.stats.bytes;
          stats.objects += r.stats.objects;
          stats.serverMs = Math.max(stats.serverMs, r.stats.serverMs ?? 0);
          stats.dbMs += r.stats.dbMs ?? 0;
          stats.decodeMs += r.stats.decodeMs;
        }
      });
      if (aborted || signal?.aborted) return false;
    }
    return true;
  }

  #addCell(c: TileCoord, r: WorkingSetResult, lod: number): void {
    this.#cells.set(cellKeyOf(c), {
      z: c.z,
      x: c.x,
      y: c.y,
      tooMany: r.truncated,
      ids: r.elements.map((e) => e.id),
    });
    if (!r.truncated && r.elements.length > 0) this.#addWorking(r.elements, lod > 0);
  }

  /**
   * Lets cells go, and with them every object no remaining cell touches. Membership is by
   * footprint rather than by the ids a cell arrived with, so objects added since (own drawings,
   * colleagues' changes) are kept or let go by the same rule.
   */
  #dropCells(scheme: TileScheme, keys: readonly string[]): void {
    if (keys.length === 0) return;
    for (const k of keys) this.#cells.delete(k);
    const boxes = [...this.#cells.values()].filter((h) => !h.tooMany).map((h) => tileBBox(scheme, h));
    const gone: string[] = [];
    for (const [id, rec] of this.#records) if (!boxes.some((b) => intersects(rec.bbox, b))) gone.push(id);
    this.#removeWorking(gone);
  }

  /** After the cells changed: the change check's area, the tile mask, snapping. */
  #afterCells(): void {
    this.#backdropLayer?.refreshTileMask(this.#coverage.kind === 'loaded' ? tileMaskKey(this.#cells) : '');
    this.#afterWorkingChange();
  }

  /**
   * Replaces simplified geometry by exact geometry for these objects (spec U). Resolves with the
   * number replaced.
   */
  async #ensureExact(ids: readonly string[]): Promise<number> {
    const todo = ids.filter((id) => this.#approx.has(id));
    if (todo.length === 0) return 0;
    let n = 0;
    for (let i = 0; i < todo.length; i += 2000) {
      const exact = await this.#store.getExact(todo.slice(i, i + 2000));
      this.#addWorking(exact.filter((r) => this.#records.has(r.id)));
      n += exact.length;
    }
    this.#invalidateSnapCache();
    return n;
  }

  /** Drops objects that no longer touch the loaded area. */
  #pruneOutside(area: BBox): void {
    const gone: string[] = [];
    for (const [id, rec] of this.#records) if (!intersects(rec.bbox, area)) gone.push(id);
    this.#removeWorking(gone);
  }

  #countTouching(area: BBox): number {
    let n = 0;
    for (const rec of this.#records.values()) if (intersects(rec.bbox, area)) n++;
    return n;
  }

  #afterWorkingChange(): void {
    // New, deleted or moved-into-view objects: cached snap candidates are stale.
    this.#invalidateSnapCache();
    // Highlights drawn over WebGL follow the records they show.
    if (this.#webgl) this.#restyle();
    this.#events.onElementsChanged();
  }

  /**
   * Arcs are tessellated for the zoom they were loaded at; zooming in far without reloading would
   * show their chords. Rebuilt locally from the stored definitions, no request.
   */
  #retessellateIfZoomed(): void {
    const tolerance = this.#displayTolerance();
    if (this.#toleranceAtLoad === 0 || tolerance >= this.#toleranceAtLoad / 2) return;
    // Under WebGL circles are rings drawn for a zoom too.
    const arcs = [...this.#records.values()].filter((r) => r.kind === 'arc' || r.kind === 'insert' || (this.#webgl && r.kind === 'circle'));
    if (arcs.length > 0) this.#addWorking(arcs);
    this.#toleranceAtLoad = tolerance;
  }

  /**
   * A just-saved object goes straight into the working copy with the id and version the server
   * returned — no reload (performance spec P). The edit counter moves with it when no colleague's
   * change came in between, so the next change check does not report our own edit back.
   */
  #applyOwnCommit(created: ReadonlyArray<ElementRecord>, deleted: readonly string[], seq: string | undefined, count: number): void {
    if (deleted.length) this.#removeWorking(deleted);
    if (created.length) this.#addWorking(created);
    if (seq && this.#editSeq !== null && BigInt(seq) === BigInt(this.#editSeq) + BigInt(count)) this.#editSeq = seq;
    this.#afterWorkingChange();
  }

  /** The record of an object this client just created, as the server stored it. */
  #localRecord(id: string, version: number, element: Change & { op: 'create' }): ElementRecord {
    const el = element.element;
    return {
      id,
      projectId: this.#projectId,
      layerId: el.layerId,
      kind: el.kind,
      crs: el.crs,
      coords: el.coords,
      ...(el.params ? { params: el.params } : {}),
      version,
      ...(el.kind === 'text' ? { text: el.text ?? '' } : {}),
      bbox:
        el.kind === 'text'
          ? textBBox([el.coords[0]![0]!, el.coords[0]![1]!], el.text ?? '', textParams(el.params))
          : recordBBox(el.coords, el.params),
    };
  }

  // ---------------------------------------------------------------------------- colleagues' edits

  /**
   * Every 30 s while the tab is visible: changes since our edit counter, inside the loaded area
   * (performance spec O). Nothing changed = one small request returning nothing.
   */
  #startChangePolling(): void {
    if (!isWorkingSetSource(this.#store) || this.#editSeq === null) return;
    this.#changeTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void this.#pollChanges();
    }, CHANGE_POLL_MS);
  }

  async #pollChanges(): Promise<void> {
    const store = this.#store;
    if (!isWorkingSetSource(store) || this.#editSeq === null || this.#polling) return;
    this.#polling = true;
    try {
      const area = this.#coverage.kind === 'loaded' ? this.#coverage.area : null;
      const r = await store.changesSince(this.#editSeq, area);
      if (r.reload) {
        this.#editSeq = r.seq;
        await this.#reloadViewport();
        this.#events.onRemoteReload?.();
        return;
      }
      if (r.changes.length === 0) {
        this.#editSeq = r.seq;
        return;
      }
      const deleted = r.changes.filter((c) => c.op === 'delete').map((c) => c.id);
      const changed = r.changes.filter((c) => c.op !== 'delete').map((c) => c.id);
      const fresh: ElementRecord[] = [];
      for (let i = 0; i < changed.length; i += 2000) fresh.push(...(await this.#store.getExact(changed.slice(i, i + 2000))));
      this.#removeWorking(deleted);
      // Objects moved out of the loaded area are dropped; the rest replace their old versions.
      const inside = area ? fresh.filter((rec) => intersects(rec.bbox, area)) : [];
      this.#removeWorking(fresh.filter((rec) => !inside.includes(rec)).map((rec) => rec.id));
      this.#addWorking(inside);
      this.#editSeq = r.seq;
      this.#afterWorkingChange();
    } catch {
      // Offline or server busy: the next poll tries again.
    } finally {
      this.#polling = false;
    }
  }
}

const CHANGE_POLL_MS = 30_000;

/** Bounding box of a record from its coordinates; circles and arcs from their definition. */
function recordBBox(coords: ReadonlyArray<readonly number[]>, params?: Readonly<Record<string, number>>): BBox {
  let b: BBox = [Infinity, Infinity, -Infinity, -Infinity];
  for (const c of coords) b = [Math.min(b[0], c[0]!), Math.min(b[1], c[1]!), Math.max(b[2], c[0]!), Math.max(b[3], c[1]!)];
  if (params && typeof params['cx'] === 'number' && typeof params['cy'] === 'number' && typeof params['r'] === 'number') {
    const { cx, cy, r } = params as { cx: number; cy: number; r: number };
    b = [Math.min(b[0], cx - r), Math.min(b[1], cy - r), Math.max(b[2], cx + r), Math.max(b[3], cy + r)];
  }
  return b;
}

/** Style of the single snap indicator (spec §5). Resolution-aware shapes are built in pixels. */
function snapIndicatorStyle(feature: FeatureLike, resolution: number): Style | Style[] {
  const kind = feature.get('snapStyle') as SnapMode | 'point';
  switch (kind) {
    case 'point':
      return SNAP_POINT_STYLE;
    case 'midpoint':
      return SNAP_MIDPOINT_STYLE;
    case 'centre':
      return SNAP_CENTRE_STYLE;
    case 'intersection':
      return SNAP_INTERSECTION_STYLE;
    case 'perpendicular':
    case 'nearest': {
      const c = (feature.getGeometry() as Point).getCoordinates();
      const px = (dx: number, dy: number) => [c[0]! + dx * resolution, c[1]! + dy * resolution];
      const lines =
        kind === 'perpendicular'
          ? // Right-angle symbol: an L with the small square in its corner.
            [
              [px(-8, 9), px(-8, -8), px(9, -8)],
              [px(-8, -2), px(-2, -2), px(-2, -8)],
            ]
          : // Hourglass.
            [[px(-7, 8), px(7, 8), px(-7, -8), px(7, -8), px(-7, 8)]];
      return new Style({ geometry: new MultiLineString(lines), stroke: SNAP_STROKE });
    }
    default:
      return SNAP_ENDPOINT_STYLE;
  }
}

/** A feature for the engine-drawn sketch layer (Line and Arc tools), tagged with its role. */
function sketchFeature(geometry: Point | LineString, role: 'vertex' | 'rubber' | 'cursor'): Feature {
  const f = new Feature(geometry);
  f.set('role', role);
  return f;
}

function altKeyOf(evt: MapBrowserEvent): boolean {
  return Boolean((evt.originalEvent as { altKey?: boolean } | undefined)?.altKey);
}

/** Highlight for a selected object: halo, coloured outline, and markers on its real vertices. */
function selectedStyle(feature: FeatureLike): Style[] {
  const geom = feature.getGeometry();
  let drawn: number[][] = [];
  let center: [number, number] | undefined;
  if (geom instanceof LineString) drawn = geom.getCoordinates();
  else if (geom instanceof Polygon) drawn = geom.getCoordinates()[0] ?? [];
  else if (geom instanceof CircleGeom) {
    const c = geom.getCenter();
    center = [c[0]!, c[1]!];
  }

  const vertices = selectionVertices(feature.get('kind') as ElementKind, drawn, center);
  if (vertices.length === 0) return [SELECTED_HALO, SELECTED_MAIN];
  return [SELECTED_HALO, SELECTED_MAIN, new Style({ geometry: new MultiPoint(vertices), image: VERTEX_MARK, zIndex: 3 })];
}

function describeKind(kind: ElementKind | undefined): string {
  switch (kind) {
    case 'point':
      return 'Point';
    case 'line':
      return 'Line';
    case 'polyline':
      return 'Polyline';
    case 'polygon':
      return 'Polygon';
    case 'circle':
      return 'Circle';
    case 'arc':
      return 'Arc';
    case 'text':
      return 'Text';
    default:
      return 'Object';
  }
}

/**
 * The feature drawn for a record. `ring`: a circle as a polygon of short chords (within
 * `tolerance`), for WebGL, which draws no true circles (spec Y).
 */
function toFeature(rec: ElementRecord, tolerance: number, ring = false): Feature | null {
  let feature: Feature | null = null;
  const xy = rec.coords.map((c) => [c[0]!, c[1]!]);

  if (rec.kind === 'arc' && rec.params) {
    const arc: Arc = {
      center: [rec.params['cx']!, rec.params['cy']!],
      radius: rec.params['r']!,
      startAngle: rec.params['startAngle']!,
      endAngle: rec.params['endAngle']!,
      ccw: rec.params['ccw'] === 1,
    };
    feature = new Feature(new LineString(tessellate(arc, tolerance).map((p) => [p[0], p[1]])));
  } else if (rec.kind === 'circle' && rec.params) {
    const circle = new CircleGeom([rec.params['cx']!, rec.params['cy']!], rec.params['r']!);
    feature = new Feature(ring ? fromCircle(circle, circleSegments(rec.params['r']!, tolerance)) : circle);
  } else if (rec.kind === 'text' && xy[0]) {
    // The text's box is the feature (selection, rectangle selection); the text is drawn at its
    // anchor by the text layer's style (text spec §2, §4).
    const anchor: [number, number] = [xy[0][0]!, xy[0][1]!];
    const box = textCorners(anchor, rec.text ?? '', textParams(rec.params));
    feature = new Feature(new Polygon([[...box, box[0]!]]));
    feature.set('anchor', new Point(anchor));
  } else if (rec.kind === 'point' || (rec.kind === 'insert' && xy[0])) {
    // A block reference whose definition has not arrived yet: its insertion point.
    feature = new Feature(new Point(xy[0]!));
  } else if (rec.kind === 'polygon') {
    feature = new Feature(new Polygon([xy]));
  } else {
    feature = new Feature(new LineString(xy));
  }

  feature.set('elementId', rec.id);
  feature.set('version', rec.version);
  feature.set('kind', rec.kind);
  return feature;
}

let registered = false;
function registerProjections(): void {
  if (registered) return;
  for (const def of defaultRegistry.list()) {
    if (def.proj4) proj4.defs(def.code, def.proj4);
  }
  register(proj4);
  registered = true;
}
