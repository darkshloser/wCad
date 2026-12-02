// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { Feature, Map as OlMap, View } from 'ol';
import type { FeatureLike } from 'ol/Feature';
import type MapBrowserEvent from 'ol/MapBrowserEvent';
import { Circle as CircleGeom, LineString, Point, Polygon } from 'ol/geom';
import { DoubleClickZoom, DragPan, Draw } from 'ol/interaction';
import Interaction from 'ol/interaction/Interaction';
import PointerInteraction from 'ol/interaction/Pointer';
import { Vector as VectorLayer } from 'ol/layer';
import WebGLVectorLayer from 'ol/layer/WebGLVector';
import TileLayer from 'ol/layer/Tile';
import { Vector as VectorSource } from 'ol/source';
import OSM from 'ol/source/OSM';
import type { Style } from 'ol/style';
import { get as getProjection } from 'ol/proj';
import { register } from 'ol/proj/proj4';
import proj4 from 'proj4';

import { type Arc, type BBox, type Coord3, type ElementKind, defaultRegistry, tessellate } from '@wcad/geo-core';
import { type Change, type ElementRecord, type GeometryStore } from '@wcad/store-contract';
import { type TileScheme, createTileScheme } from '@wcad/tiling';
import { type BackdropLayer, createBackdropLayer } from './backdrop.ts';
import { pickNearest } from './hitTest.ts';
import { PerfMonitor, type PerfSnapshot } from './rules/instrumentation.ts';
import type { LoadStats } from './rules/workingSetPlan.ts';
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
} from './rules/selection.ts';
import {
  type ToolName,
  DEFAULT_TOOL,
  TOOL_GUIDE,
  dedupeConsecutive,
  drawnShapeProblem,
  isDrawingTool,
  keyAction,
} from './rules/toolRules.ts';
import type { SnapMode } from './rules/snapping.ts';
import { type SketchContext, SketchStyles } from './sketchStyle.ts';
import type { Background } from './rules/sketchGeometry.ts';
import { ChangePoller } from './engine/changePoller.ts';
import { ArcTool, LineTool } from './engine/clickTools.ts';
import { describeKind, localRecord, toFeature } from './engine/features.ts';
import { type SnapState, Snapper, altKeyOf } from './engine/snapper.ts';
import { HOVER_STYLE, WORKING_FLAT_STYLE, WORKING_STYLE, WORKING_Z, selectedStyle, snapIndicatorStyle } from './engine/styles.ts';
import { textStyleFunction } from './engine/texts.ts';
import { ViewLoader } from './engine/viewLoader.ts';
import { watchWebGL } from './engine/webgl.ts';
import { WorkingCopy } from './engine/workingCopy.ts';
import { DrawOnce, type DrawingState } from './engine/drawOnce.ts';
import { EXPERIMENT_NO_TILES } from '../experiment.ts';

export type { ToolName } from './rules/toolRules.ts';
export type { SnapState } from './engine/snapper.ts';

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
  /** EXPERIMENT (engine/drawOnce.ts): the new map is loading or drawing (block input); null when done. */
  onDrawing?(state: DrawingState | null): void;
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
 * The work is split into engine/ modules — WorkingCopy (records and features), ViewLoader (what
 * loads when; cells), Snapper, LineTool and ArcTool, ChangePoller, styles — and this class wires
 * them to OpenLayers and the shell: tools, selection, input, saving.
 *
 * Selection behaviour is specified in knowledge/selection-spec.md; the rules themselves live in
 * selection.ts and this class only feeds them events. Select is read-only: there is no Modify or
 * Translate interaction anywhere, so nothing on the map can move a vertex.
 */
export class CadEngine {
  #map: OlMap;
  /** The editable copy: records, features, block definitions (engine/workingCopy.ts). */
  readonly #working: WorkingCopy;
  /** What loads when (spec H, P, R, S–U): coverage and cells (engine/viewLoader.ts). */
  readonly #view: ViewLoader;
  readonly #snap: Snapper;
  readonly #line: LineTool;
  readonly #arc: ArcTool;
  readonly #poller: ChangePoller;
  #workingLayer: VectorLayer<VectorSource<Feature>> | WebGLVectorLayer<VectorSource<Feature>>;
  /** Drawing the editable copy with WebGL (spec Y). Highlights then go on a canvas overlay. */
  #webgl = false;
  readonly #highlightSource = new VectorSource<Feature>();
  #textLayer: VectorLayer<VectorSource<Feature>>;
  /** EXPERIMENT: the first load is drawn in one step (engine/drawOnce.ts). */
  readonly #drawOnce = new DrawOnce({
    map: () => this.#map,
    layers: () => [this.#workingLayer, this.#textLayer],
    objects: () => this.#working.size,
    onState: (state) => this.#events.onDrawing?.(state),
  });
  #highlightLayer: VectorLayer<VectorSource<Feature>>;
  #sketchSource = new VectorSource<Feature>();
  #draw: Draw | null = null;
  #sketching = false;
  #snapInteraction: Interaction;
  /** The shape being drawn, for the Perpendicular reference point (spec §2). */
  #sketchFeature: Feature | null = null;
  #dragPan: DragPan | undefined;
  #selectInteraction: PointerInteraction;
  #gesture: SelectGesture | null = null;
  #rectEl: HTMLDivElement;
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
  #tileEpoch: string | null = null;
  #backdropLayer: BackdropLayer | null = null;
  /** The project's edit counter as far as this client has applied changes (spec O); null = unknown. */
  #editSeq: string | null = null;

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

    this.#working = new WorkingCopy({
      store,
      tolerance: () => this.#displayTolerance(),
      webgl: () => this.#webgl,
      onBlocksDrawn: () => this.#afterWorkingChange(),
    });
    this.#view = new ViewLoader({
      store,
      projectId,
      working: this.#working,
      perf: this.#perf,
      viewExtent: () => this.#viewExtent(),
      resolution: () => this.#map.getView().getResolution() ?? 1,
      scheme: () => this.#scheme,
      editSeq: () => this.#editSeq,
      tileEpoch: () => this.#tileEpoch,
      refreshTileMask: (key) => this.#backdropLayer?.refreshTileMask(key),
      afterWorkingChange: () => this.#afterWorkingChange(),
      onStatus: (m) => this.#events.onStatus(m),
      toolGuide: () => TOOL_GUIDE[this.#tool],
      onRemoteReload: () => this.#events.onRemoteReload?.(),
      onCellProgress: (done, total) => this.#drawOnce.progress(done, total),
      onLoadEnd: () => this.#drawOnce.loadEnded(),
    });
    this.#snap = new Snapper({
      map: () => this.#map,
      store,
      projectId,
      working: this.#working,
      tool: () => this.#tool,
      loaded: () => this.#view.coverage.kind === 'loaded',
      reference: () => this.#sketchReference(),
      ensureExact: (ids) => this.#ensureExact(ids),
      onTargetChanged: () => {
        this.#draw?.getOverlay().changed();
        this.#sketchLayer.changed();
      },
      onSnapState: (s) => this.#events.onSnapState(s),
      onStatus: (m) => this.#events.onStatus(m),
    });
    this.#line = new LineTool({
      sketch: this.#sketchSource,
      saveSegment: (from, to) => this.#saveLineSegment(from, to),
      deleteSegment: (id) => this.#deleteOwn(id),
      active: () => this.#tool === 'line',
      onStatus: (m) => this.#events.onStatus(m),
    });
    this.#arc = new ArcTool({
      sketch: this.#sketchSource,
      tolerance: () => this.#displayTolerance(),
      save: (arc) => void this.#persistArc(arc),
      onStatus: (m) => this.#events.onStatus(m),
    });
    this.#poller = new ChangePoller({
      store,
      working: this.#working,
      editSeq: () => this.#editSeq,
      setEditSeq: (seq) => (this.#editSeq = seq),
      loadedArea: () => (this.#view.coverage.kind === 'loaded' ? this.#view.coverage.area : null),
      reload: () => this.#view.reload(),
      afterChange: () => this.#afterWorkingChange(),
      onRemoteReload: () => this.#events.onRemoteReload?.(),
    });

    this.#basemap = new TileLayer({ source: new OSM(), visible: false, opacity: 0.6 });

    // Style is a function of the selection, not baked into features: the working set is rebuilt
    // from the store on every pan, and a highlight stored on a feature would vanish with it.
    this.#webgl = options.webgl === true;
    this.#workingLayer = this.#createWorkingLayer();
    // Selected, hovered and menu-target objects, drawn on top when WebGL draws the rest (spec Y).
    this.#highlightLayer = new VectorLayer({ source: this.#highlightSource, style: this.#styleFor });
    this.#textLayer = new VectorLayer({
      source: this.#working.textSource,
      style: textStyleFunction({
        record: (id) => this.#working.records.get(id),
        isSelected: (id) => this.#selectedIds.has(id),
        isHighlighted: (id) => id === this.#hoverId || id === this.#menuTargetId,
      }),
      declutter: false,
      visible: !this.#drawOnce.hidden,
    });
    const sketchLayer = new VectorLayer({
      source: this.#sketchSource,
      style: (feature) => this.#sketchStyles.forRole(feature, this.#sketchContext()),
    });
    this.#sketchLayer = sketchLayer;
    const snapLayer = new VectorLayer({ source: this.#snap.indicatorSource, style: snapIndicatorStyle });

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
      // EXPERIMENT: no backdrop tiles at all (the scheme above is still needed for cells).
      if (!EXPERIMENT_NO_TILES) this.#backdropLayer = createBackdropLayer({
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
          drawnByCells: (z, x, y) => this.#view.tileDrawnByCells({ z, x, y }),
        });
      if (this.#backdropLayer) layers.push(this.#backdropLayer);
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
    this.#snapInteraction = new Interaction({ handleEvent: this.#snap.apply });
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
    this.#map.on('movestart', () => this.#view.moved());
    this.#map.on('moveend', () => {
      this.#view.settled();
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
    this.#snap.emitState();
    this.#drawOnce.start();
    void this.#view.now();
    this.#poller.start();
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
    return this.#view.lastLoad;
  }

  /** Objects currently held in the working copy. */
  get workingCount(): number {
    return this.#working.records.size;
  }

  /** True when the view holds more objects than the working copy may (spec H). */
  get tooManyInView(): boolean {
    return this.#view.coverage.kind === 'too-many';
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
    this.#basemap.setVisible(visible && !EXPERIMENT_NO_TILES); // EXPERIMENT: no basemap tiles
  }

  /** Read-only roles (Viewer, Geometry viewer): drawing tools and deleting are unavailable. */
  setReadOnly(readOnly: boolean): void {
    this.#readOnly = readOnly;
    if (readOnly && isDrawingTool(this.#tool)) this.setTool('pan');
  }

  setTool(tool: ToolName): void {
    if (this.#readOnly && isDrawingTool(tool)) tool = 'pan';
    this.#tool = tool;
    this.#arc.reset();
    this.#line.reset();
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
    this.#snap.setTarget(null);

    this.#setCursor(tool === 'pan' ? 'grab' : tool === 'select' ? 'default' : 'crosshair');
    this.#events.onStatus(TOOL_GUIDE[tool]);

    // Line and Arc place their points from map clicks themselves; the rest use OpenLayers' Draw.
    if (!drawing || tool === 'arc3' || tool === 'line' || tool === 'text') return;

    const type = { point: 'Point', polyline: 'LineString', polygon: 'Polygon', circle: 'Circle' }[
      tool as 'point' | 'polyline' | 'polygon' | 'circle'
    ] as 'Point' | 'LineString' | 'Polygon' | 'Circle';

    // No `source`: the finished shape is saved and then added from the store's answer
    // (#persistDrawn). With a source, OpenLayers adds the drawn feature to it AFTER 'drawend', so it
    // stayed in the editable copy as an extra feature without an id, on top of the saved object —
    // and clicks, hover and right-click found that feature instead of the object.
    this.#draw = new Draw({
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
    return { snapped: this.#snap.target !== null, cursor: this.#lastCursor };
  }

  /** Clears the selection and its highlight. */
  /** EXPERIMENT (draw once): the selection of the previous map, for objects this one holds. */
  restoreSelection(ids: readonly string[]): void {
    this.#setSelection(new Set(ids.filter((id) => this.#working.records.has(id))));
  }

  clearSelection(): void {
    this.#setSelection(new Set());
  }

  /** Reloads the working set from the store, e.g. after a change made outside the map. */
  refresh(): Promise<void> {
    return this.#view.reload();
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
    const local = ids.map((id) => this.#working.records.get(id)).filter((r): r is ElementRecord => r !== undefined);
    const missing = ids.filter((id) => !this.#working.records.has(id));
    const records = missing.length ? [...local, ...(await this.#store.getExact(missing))] : local;
    if (records.length === 0) return 0;
    const res = await this.#store.commit(
      this.#projectId,
      records.map((r): Change => ({ op: 'delete', id: r.id, baseVersion: r.version })),
    );
    if (!res.ok) {
      this.#events.onStatus('Delete rejected: an object changed elsewhere. Reloaded.');
      await this.#view.reload();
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
      this.#arc.point(point);
      return;
    }
    if (this.#tool === 'line') {
      this.#line.point([point[0], point[1]]);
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
    if (this.#tool === 'line') this.#line.end();
    else if (this.#tool === 'polyline' || this.#tool === 'polygon') this.#draw?.finishDrawing();
  }

  abortDrawing(): void {
    this.#draw?.abortDrawing();
    this.#sketching = false;
    this.#arc.reset();
    // Ending a Line chain keeps the segments already created (line spec §2).
    if (this.#tool === 'line') this.#line.end();
  }

  /** Something is being drawn: a Draw sketch, arc points, or a Line chain. */
  #inProgress(): boolean {
    return this.#sketching || this.#arc.clicks > 0 || this.#line.active;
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
    this.#poller.stop();
    this.#view.dispose();
    this.#drawOnce.dispose();
    // EXPERIMENT (draw once): free the old map before the next one loads — its objects, and the
    // layers' drawing buffers (WebGL) — instead of leaving them for the garbage collector.
    try {
      this.#working.clear();
      for (const layer of this.#map.getAllLayers()) layer.dispose();
    } catch (err) {
      console.warn('[wcad] map clean-up:', err);
    }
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
      const kind = this.#working.records.get(id!)?.kind;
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
      const candidates = [...this.#working.source.getFeaturesInExtent(box), ...this.#working.textSource.getFeaturesInExtent(box)];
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
          source: this.#working.source,
          style: WORKING_FLAT_STYLE,
          // Hit testing is done from geometry (#hitAt), never read back from the GPU.
          disableHitDetection: true,
          visible: !this.#drawOnce.hidden,
        });
        this.#watchWebGL(layer);
        return layer;
      } catch (err) {
        console.warn('[wcad] WebGL drawing unavailable, using the 2D canvas:', err);
        this.#webgl = false;
      }
    }
    return new VectorLayer({ source: this.#working.source, style: this.#styleFor, visible: !this.#drawOnce.hidden });
  }

  /** WebGL drew nothing for objects in view (engine/webgl.ts): fall back to the 2D canvas. */
  #watchWebGL(layer: WebGLVectorLayer<VectorSource<Feature>>): void {
    watchWebGL({
      render: () => this.#map?.render(),
      layer,
      isCurrent: () => this.#workingLayer === layer,
      // Stops at the first object found (listing a million objects per frame was itself costly).
      objectsInView: () => this.#working.source.forEachFeatureInExtent([...this.#viewExtent()], () => true) === true,
      onFail: () => {
        this.setWebGL(false);
        this.#events.onGraphicsFallback?.();
        this.#events.onStatus('Graphics card drawing did not work in this browser; using standard drawing.');
      },
    });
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
    this.#working.rebuildFeatures();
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
      const rec = this.#working.records.get(id);
      // Texts show their own highlight (engine/texts.ts).
      const f = rec && rec.kind !== 'text' ? toFeature(rec, tolerance, false) : null;
      if (f) features.push(f);
    }
    this.#highlightSource.clear();
    this.#highlightSource.addFeatures(features);
  }

  /** Ids of working-set objects selected by a rectangle in map coordinates (spec §3.2). */
  #idsInRect(rect: Extent, mode: RectMode): string[] {
    const ids: string[] = [];
    const extent: [number, number, number, number] = [rect[0], rect[1], rect[2], rect[3]];
    if (mode === 'window') {
      // Fully inside: the object's whole extent lies within the rectangle.
      for (const f of [...this.#working.source.getFeaturesInExtent(extent), ...this.#working.textSource.getFeaturesInExtent(extent)]) {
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
      this.#working.source.forEachFeatureIntersectingExtent(extent, touched);
      this.#working.textSource.forEachFeatureIntersectingExtent(extent, touched);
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
    this.#snap.setCursorPixel([evt.pixel[0]!, evt.pixel[1]!]);
    const target = isDrawingTool(this.#tool) ? this.#snap.resolve(evt.pixel, altKeyOf(evt)) : null;
    this.#snap.setTarget(target);
    const c = target ? [target.x, target.y] : evt.coordinate;
    this.#lastCursor = [c[0]!, c[1]!];
    this.#events.onPointerMove([c[0]!, c[1]!, 0]);

    // Hover highlights in every tool, so the user sees what a right-click will act on (spec §3.3).
    if (!evt.dragging && !this.#gesture) this.#setHover(this.#hitAt(evt.pixel));
    if (!isDrawingTool(this.#tool)) return;
    if (this.#tool === 'arc3') this.#arc.render([c[0]!, c[1]!, 0]);
    if (this.#tool === 'line') this.#line.render([c[0]!, c[1]!]);
    this.#snap.ensureCandidates(evt.coordinate);
  };

  /** Map clicks matter to Arc and Line; Select uses its own gesture, Pan ignores clicks. */
  #onClick = (evt: MapBrowserEvent): void => {
    if (this.#tool !== 'arc3' && this.#tool !== 'line' && this.#tool !== 'text') return;
    const button = (evt.originalEvent as MouseEvent | undefined)?.button ?? 0;
    if (button !== 0) return;
    // Runs before the snapping interaction (see #onPointerMove), so snap explicitly.
    const target = this.#snap.resolve(evt.pixel, altKeyOf(evt));
    const c = target ? [target.x, target.y] : evt.coordinate;
    if (this.#tool === 'arc3') this.#arc.point([c[0]!, c[1]!, 0]);
    else if (this.#tool === 'text') this.#placeText([c[0]!, c[1]!]);
    else this.#line.point([c[0]!, c[1]!]);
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
      this.#applyOwnCommit([localRecord(this.#projectId, res.ids[0], res.versions[0] ?? 1, change.element)], [], res.seq, 1);
      this.#events.onStatus(`Text created. ${TOOL_GUIDE.text}`);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }

  /** Saves a text's new content and parameters from Properties (spec §5), with the version check. */
  async updateText(id: string, content: string, params: Record<string, number>): Promise<string | null> {
    if (this.#readOnly) return 'Your role in this project is read-only.';
    const rec = this.#working.records.get(id) ?? (await this.#store.getExact([id]))[0];
    if (!rec) return 'The text no longer exists.';
    try {
      const res = await this.#store.commit(this.#projectId, [{ op: 'update', id, baseVersion: rec.version, element: { text: content, params } }]);
      if (!res.ok) return 'Not saved: the text was changed by someone else. Reopen it.';
      const [fresh] = await this.#store.getExact([id]);
      if (fresh) {
        this.#working.add([fresh]);
        this.#afterWorkingChange();
      }
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }

  // ---------------------------------------------------------------------------- snapping (engine/snapper.ts)

  /**
   * The last placed vertex of the shape being drawn, or null before the first click.
   * OpenLayers keeps the moving cursor as the sketch's final coordinate (and a polygon ring also
   * repeats its first vertex), so the last PLACED vertex sits just before those.
   */
  #sketchReference(): [number, number] | null {
    if (this.#tool === 'line') {
      const s = this.#line.start;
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
    this.#snap.setModes(modes);
  }

  /** Snapping master switch, from the Snap menu (spec §7, §8). */
  setSnapEnabled(enabled: boolean): void {
    this.#snap.setEnabled(enabled);
  }

  /** Toggles snapping (F3, spec §5). */
  toggleSnap(): void {
    this.#snap.toggle();
  }

  #onKeyUp = (e: KeyboardEvent): void => {
    if (e.key === 'Alt') this.#snap.releaseAlt();
  };

  // A key released while the window was not focused never sends keyup.
  #onWindowBlur = (): void => this.#snap.releaseAlt();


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
    if (this.#drawOnce.busy) return; // EXPERIMENT: no input while the new map loads and draws
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (e.key === 'Alt' && isDrawingTool(this.#tool)) {
      // Held Alt suspends snapping (spec §5). preventDefault stops the browser menu taking focus.
      e.preventDefault();
      this.#snap.holdAlt();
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
      if (this.#tool === 'arc3' && this.#arc.clicks > 0) {
        e.preventDefault();
        this.#arc.removeLast();
      } else if (this.#tool === 'line' && this.#line.active) {
        e.preventDefault();
        void this.#line.undo();
      } else if (this.#sketching && (this.#tool === 'polyline' || this.#tool === 'polygon')) {
        e.preventDefault();
        this.#draw?.removeLastPoint();
      }
    }
  };

  #setCursor(cursor: string): void {
    this.#map.getViewport().style.cursor = cursor;
  }

  // ---------------------------------------------------------------------------- saving

  /** Saves a new object and adds it to the editable copy; resolves with its id, or null if refused. */
  async #commitCreate(change: Change & { op: 'create' }): Promise<string | null> {
    const res = await this.#store.commit(this.#projectId, [change]);
    if (!res.ok || !res.ids[0]) return null;
    this.#applyOwnCommit([localRecord(this.#projectId, res.ids[0], res.versions[0] ?? 1, change.element)], [], res.seq, 1);
    return res.ids[0];
  }

  /** One segment of the Line tool (line spec §2). */
  #saveLineSegment(from: readonly [number, number], to: readonly [number, number]): Promise<string | null> {
    return this.#commitCreate({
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
    });
  }

  /** Deletes an object this client just created (Line tool Backspace); reloads on a conflict. */
  async #deleteOwn(id: string): Promise<void> {
    const rec = this.#working.records.get(id) ?? (await this.#store.getExact([id]))[0];
    if (!rec) return;
    const res = await this.#store.commit(this.#projectId, [{ op: 'delete', id: rec.id, baseVersion: rec.version }]);
    if (res.ok) this.#applyOwnCommit([], [rec.id], res.seq, 1);
    else await this.#view.reload();
  }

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
    this.#applyOwnCommit([localRecord(this.#projectId, res.ids[0], res.versions[0] ?? 1, change.element)], [], res.seq, 1);
    this.#events.onStatus(`Arc created (r = ${arc.radius.toFixed(3)}). ${TOOL_GUIDE.arc3}`);
  }

  async #persistDrawn(feature: Feature): Promise<void> {
    const geom = feature.getGeometry();
    // The drawn feature is not kept: the object is added from the store's answer, so its id and
    // version always come from the store rather than being invented on the client.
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
    this.#applyOwnCommit([localRecord(this.#projectId, res.ids[0], res.versions[0] ?? 1, change.element)], [], res.seq, 1);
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

  /** Replaces simplified geometry by exact geometry for these objects (spec U); resolves with the number replaced. */
  async #ensureExact(ids: readonly string[]): Promise<number> {
    const n = await this.#working.ensureExact(ids);
    if (n === null) return 0;
    this.#snap.invalidate();
    return n;
  }

  /** A loaded block definition's name, for Properties. */
  blockName(blockId: string | undefined): string | null {
    return this.#working.blockName(blockId);
  }

  #afterWorkingChange(): void {
    // New, deleted or moved-into-view objects: cached snap candidates are stale.
    this.#snap.invalidate();
    // Highlights drawn over WebGL follow the records they show.
    if (this.#webgl) this.#restyle();
    this.#events.onElementsChanged();
  }

  /**
   * A just-saved object goes straight into the working copy with the id and version the server
   * returned — no reload (performance spec P). The edit counter moves with it when no colleague's
   * change came in between, so the next change check does not report our own edit back.
   */
  #applyOwnCommit(created: ReadonlyArray<ElementRecord>, deleted: readonly string[], seq: string | undefined, count: number): void {
    if (deleted.length) this.#working.remove(deleted);
    if (created.length) this.#working.add(created);
    if (seq && this.#editSeq !== null && BigInt(seq) === BigInt(this.#editSeq) + BigInt(count)) this.#editSeq = seq;
    this.#afterWorkingChange();
  }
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