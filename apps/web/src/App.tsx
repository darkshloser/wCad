// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type BBox,
  CoordinateInputError,
  type Coord3,
  defaultRegistry,
  formatCoordinate,
  parseCoordinateInput,
  resolveInput,
} from '@wcad/geo-core';
import type { ElementRecord } from '@wcad/store-contract';
import { cellStoreFor, forgetLocalCells } from './auth/cellStore.ts';
import { CadEngine, type ContextMenuRequest, type ToolName, type ViewState } from './map/engine.ts';
import { type ViewSettings, loadViewSettings, saveViewSettings, wantsWebGL } from './viewSettings.ts';
import { loadSnapModes, saveSnapModes } from './snapSettings.ts';
import type { SnapMode } from './map/snapping.ts';
import { DEFAULT_TOOL, isDrawingTool } from './map/toolRules.ts';
import type { PerfSnapshot } from './map/instrumentation.ts';
import { Toolbar } from './components/Toolbar.tsx';
import { PropertiesPanel } from './components/PropertiesPanel.tsx';
import { CommandLine } from './components/CommandLine.tsx';
import { type NetSnapshot, StatusBar } from './components/StatusBar.tsx';
import { TopBar } from './shell/TopBar.tsx';
import { MembersPanel } from './shell/MembersPanel.tsx';
import { ImportDialog } from './shell/ImportDialog.tsx';
import { TextPlacer, rememberTextHeight } from './components/TextPlacer.tsx';
import { ImportsPanel } from './shell/ImportsPanel.tsx';
import { BlocksPanel } from './shell/BlocksPanel.tsx';
import { STATUS_LABEL, isActive, progressPercent } from './import/importRules.ts';
import { fitExtent, isZoomExtentsCommand, parseSavedView, savedViewKey } from './map/viewFit.ts';
import { type Api, type BlockAttribute, type Me, type ProjectDetail, apiTimings } from './auth/api.ts';
import type { AuthSession } from './auth/oidc.ts';
import { RemoteStore } from './auth/RemoteStore.ts';

/** Tile service location; the backdrop is shown only when it is configured. */
const TILE_SERVICE_URL = (import.meta.env['VITE_TILE_SERVICE_URL'] as string | undefined) ?? '';

/** Where this browser last left a project (selection spec §4.3). */
function loadView(projectId: string): ViewState | null {
  try {
    return parseSavedView(browserStorage()?.getItem(savedViewKey(projectId)) ?? null);
  } catch {
    return null;
  }
}
function saveView(projectId: string, view: ViewState): void {
  try {
    browserStorage()?.setItem(savedViewKey(projectId), JSON.stringify(view));
  } catch {
    // Storage full or blocked: the next visit fits the data instead.
  }
}

/** localStorage, or undefined where merely touching it throws (some privacy modes). */
function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export interface AppProps {
  readonly project: ProjectDetail;
  readonly api: Api;
  readonly session: AuthSession;
  readonly me: Me;
  readonly onSwitchProject: () => void;
  /** Re-reads the project (after an import its extent and tile version may have changed). */
  readonly onReloadProject?: () => Promise<void>;
}

/**
 * The CAD application for one project.
 *
 * Objects are read and written through the API (RemoteStore), so every operation is checked
 * against the user's rights by the API and the database (knowledge/access-control-spec.md). The
 * screen mirrors those rights — read-only roles get no drawing tools, a Geometry viewer sees no
 * attributes — but that is convenience; the server is the enforcement.
 */
export function App({ project, api, session, me, onSwitchProject, onReloadProject }: AppProps) {
  const mapRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<CadEngine | null>(null);
  const storeRef = useRef<RemoteStore | null>(null);
  const perms = project.permissions;
  const canEdit = perms.includes('edit');
  const canSeeAttributes = perms.includes('view_attributes');
  const canManage = perms.includes('manage');
  const canSeeGeometry = perms.includes('view_geometry');
  // Owner: the only role with "delete"; only Owners see block ATTRIB values (block-management spec §5).
  const isOwner = perms.includes('delete');
  const [membersOpen, setMembersOpen] = useState(false);
  const [blocksOpen, setBlocksOpen] = useState(false);
  // A selected block reference's name and (Owners only) ATTRIB values, for Properties.
  const [blockInfo, setBlockInfo] = useState<{ id: string; name: string | null; attributes: BlockAttribute[] | null } | null>(null);
  // Import into the current project (knowledge/import-into-project-spec.md).
  const [importOpen, setImportOpen] = useState<{ file: File | null } | null>(null);
  const [importsOpen, setImportsOpen] = useState(false);
  const [importChip, setImportChip] = useState<string | null>(null);
  const [trackImports, setTrackImports] = useState(0);
  const lastView = useRef<ViewState | null>(null);
  // Zoom to data (selection spec §4.3): a fit waiting for the next map, and imports I started.
  const pendingFit = useRef<BBox | null>(null);
  const myImports = useRef(new Set<string>());
  const propertiesRequest = useRef<string | null>(null);

  // A project has exactly one CRS; data is never implicitly reprojected (architecture doc §9).
  const crs = project.crs;
  const [tool, setTool] = useState<ToolName>(DEFAULT_TOOL);
  const [cursor, setCursor] = useState<Coord3>([0, 0, 0]);
  const [status, setStatus] = useState('Ready.');
  // View settings from the empty-space menu, remembered per browser (spec §4.1).
  const [view, setView] = useState<ViewSettings>(() => loadViewSettings(browserStorage()));
  const updateView = useCallback((patch: Partial<ViewSettings>) => setView((v) => ({ ...v, ...patch })), []);
  const basemap = view.basemap;
  const viewRef = useRef(view);
  // The properties panel opens only from the right-click menu, never on selection
  // (knowledge/selection-spec.md §4), so it tracks its own object rather than the selection.
  const [properties, setProperties] = useState<ElementRecord | null>(null);
  // The Text tool's input box (text spec §5): where it was clicked.
  const [textPlace, setTextPlace] = useState<{ at: readonly [number, number]; pixel: readonly [number, number] } | null>(null);
  const [menu, setMenu] = useState<ContextMenuRequest | null>(null);
  const [selectedCount, setSelectedCount] = useState(0);
  const [snapLabel, setSnapLabel] = useState('SNAP');
  const [snapEnabled, setSnapEnabled] = useState(true);
  // Ticked snap modes, remembered per browser (snapping spec §7). Held in a ref too, so a map
  // rebuilt on a CRS change starts with the current choice rather than the one at first render.
  const [snapModes, setSnapModes] = useState<Set<SnapMode>>(() => loadSnapModes(browserStorage()));
  const snapModesRef = useRef(snapModes);
  const [count, setCount] = useState(0);
  const [lastPoint, setLastPoint] = useState<Coord3 | null>(null);
  const [perf, setPerf] = useState<PerfSnapshot | null>(null);
  const [net, setNet] = useState<NetSnapshot | null>(null);

  useEffect(() => {
    if (!mapRef.current) return;
    if (!canSeeGeometry) {
      setStatus('You manage this project but have no access to its drawing. Add yourself as a member to see it.');
      return;
    }
    // Cells are kept between sessions per user (performance spec V).
    const store = new RemoteStore(api, project.id, cellStoreFor(me.id));
    storeRef.current = store;
    const engine = new CadEngine(
      mapRef.current,
      store,
      project.id,
      crs,
      {
        onPointerMove: setCursor,
        // The engine has already applied the right-click selection rule; the menu needs only
        // the object it acts on and a position.
        onContextMenu: setMenu,
        onSelectionChanged: (ids) => setSelectedCount(ids.length),
        onElementsDeleted: (ids) => {
          setMenu((m) => (m?.kind === 'object' && ids.includes(m.elementId) ? null : m));
          setProperties((p) => (p && ids.includes(p.id) ? null : p));
        },
        onRequestTool: setTool,
        onTextPlace: (at, pixel) => setTextPlace({ at, pixel }),
        // Objects in the working copy. Not a project-wide count: COUNT(*) over a 10M-object
        // project on every pan was itself a slow query (performance spec H).
        onElementsChanged: () => setCount(engineRef.current?.workingCount ?? 0),
        onStatus: setStatus,
        onSnapState: (state) => {
          setSnapLabel(state.label);
          setSnapEnabled(state.enabled);
        },
        // A colleague's import or undo: re-read the project (extent, tile version).
        onRemoteReload: () => void onReloadProject?.(),
        onZoomToData: () => void zoomToDataRef.current(),
        onViewChanged: (v) => saveView(project.id, v),
        onGraphicsFallback: rememberWebGLFailure,
      },
      TILE_SERVICE_URL && project.tiling
        ? { tileServiceUrl: TILE_SERVICE_URL, projectExtent: project.tiling.extent, getToken: () => session.accessToken() }
        : undefined,
      {
        ...(project.editSeq !== undefined ? { editSeq: project.editSeq } : {}),
        ...(project.tileEpoch !== undefined ? { tileEpoch: project.tileEpoch } : {}),
        ...(() => {
          // Where the map opens (spec §4.3): an import's objects just after it finished; else the
          // view before a rebuild; else where this browser last left the project; else, the first
          // time, all of the project's objects; an empty project keeps the default.
          const size: [number, number] = [mapRef.current!.clientWidth, mapRef.current!.clientHeight];
          const fit = pendingFit.current ? fitExtent(pendingFit.current, size) : null;
          pendingFit.current = null;
          const v = fit ?? lastView.current ?? loadView(project.id) ?? fitExtent(project.dataExtent ?? null, size);
          return v ? { view: v } : {};
        })(),
      },
    );
    engineRef.current = engine;
    engine.setWebGL(wantsWebGL(viewRef.current.graphics, graphicsEnv()));
    engine.setReadOnly(!canEdit);
    engine.setBasemapVisible(view.basemap);
    engine.setBackground(viewRef.current.background);
    engine.setTool(tool);
    engine.setSnapModes(snapModesRef.current);
    setStatus(`Project "${project.name}" — ${canEdit ? 'you can edit' : 'read-only for your role'}.`);

    return () => {
      lastView.current = engine.viewState();
      engine.dispose();
      store.dispose();
      engineRef.current = null;
    };
    // One map per project, rebuilt (keeping the view) when an import changed its extent or tile
    // version (import spec §4). The CRS belongs to the project, so it cannot change underneath.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, project.editSeq, project.tileEpoch, JSON.stringify(project.tiling?.extent ?? null)]);

  // Running imports: the top-bar chip, and a project refresh when one finishes (spec §1.2).
  useEffect(() => {
    let stop = false;
    let timer: number | undefined;
    const active = new Set<string>();
    const tick = async () => {
      try {
        const list = await api.imports(project.id);
        if (stop) return;
        const running = list.filter((i) => isActive(i.status));
        const finished = [...active].filter((id) => !running.some((i) => i.id === id));
        active.clear();
        for (const i of running) active.add(i.id);
        const first = running[0];
        if (first) {
          const pct = progressPercent(first.progress.done, first.progress.total);
          setImportChip(`${STATUS_LABEL[first.status]} ${first.fileName}${pct !== null && first.status !== 'analysing' ? ` — ${pct} %` : ''}${running.length > 1 ? ` (+${running.length - 1})` : ''}`);
        } else setImportChip(null);
        if (finished.length > 0) {
          const done = list.find((i) => i.id === finished[0]);
          // My own successful import: show its objects (spec §4.3). A colleague's never moves the view.
          const mine = done && done.status === 'succeeded' && myImports.current.has(done.id) && done.report?.extent;
          if (mine) {
            pendingFit.current = done.report!.extent!;
            window.setTimeout(() => (pendingFit.current = null), 10_000);
            setStatus(`Import “${done.fileName}”: imported. Showing the imported data — Zoom to data (Home) shows the whole project.`);
          } else if (done) setStatus(`Import “${done.fileName}”: ${STATUS_LABEL[done.status].toLowerCase()}.`);
          await onReloadProject?.();
          engineRef.current?.refresh();
          // When the map was not rebuilt (same extent and version), fit the current one.
          if (mine && pendingFit.current) {
            const engine = engineRef.current;
            const fit = engine ? fitExtent(pendingFit.current, engine.mapSize() ?? [0, 0]) : null;
            if (fit) engine!.fitTo(fit);
            pendingFit.current = null;
          }
        }
        if (running.length > 0) timer = window.setTimeout(() => void tick(), 2000);
      } catch {
        if (!stop) timer = window.setTimeout(() => void tick(), 10_000);
      }
    };
    void tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [api, project.id, trackImports, onReloadProject]);

  useEffect(() => {
    // Read-only roles have no drawing tools (the toolbar disables them too).
    if (!canEdit && isDrawingTool(tool)) {
      setTool('pan');
      return;
    }
    engineRef.current?.setTool(tool);
  }, [tool, canEdit]);

  // Polled rather than pushed: a state update per frame would itself cost frames.
  useEffect(() => {
    const id = window.setInterval(() => {
      const engine = engineRef.current;
      setPerf(engine ? engine.perfSnapshot() : null);
      setNet(engine ? { lastLoad: engine.lastLoad, apiP95Ms: apiTimings.p95(), apiCalls: apiTimings.count, tooMany: engine.tooManyInView } : null);
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    engineRef.current?.setBasemapVisible(basemap);
  }, [basemap]);

  // Graphics card drawing on or off at once, keeping what is loaded (performance spec Y).
  useEffect(() => {
    engineRef.current?.setWebGL(wantsWebGL(view.graphics, graphicsEnv()));
  }, [view.graphics]);

  // The in-progress drawing style follows the drawing-area background (drawing-style spec §2).
  useEffect(() => {
    viewRef.current = view;
    engineRef.current?.setBackground(view.background);
  }, [view.background]);

  useEffect(() => {
    saveViewSettings(browserStorage(), view);
  }, [view]);

  useEffect(() => {
    snapModesRef.current = snapModes;
    engineRef.current?.setSnapModes(snapModes);
    saveSnapModes(browserStorage(), snapModes);
  }, [snapModes]);

  // A closed menu no longer marks its object (spec §4).
  useEffect(() => {
    engineRef.current?.setMenuTarget(menu?.kind === 'object' ? menu.elementId : null);
  }, [menu]);

  // Switching tool closes any open menu.
  useEffect(() => {
    setMenu(null);
  }, [tool]);

  // Zoom to data (selection spec §4.3): the server's extent of all objects, fresh each time.
  const zoomToData = useCallback(
    async (extent?: BBox | null) => {
      const engine = engineRef.current;
      if (!engine) return;
      let box = extent;
      if (box === undefined) {
        try {
          box = (await api.project(project.id)).dataExtent ?? null;
        } catch (err) {
          setStatus(`Could not read the project's extent: ${(err as Error).message}`);
          return;
        }
      }
      const fit = fitExtent(box, engine.mapSize() ?? [0, 0]);
      if (!fit) {
        setStatus('The project has no objects yet.');
        return;
      }
      engine.fitTo(fit);
    },
    [api, project.id],
  );
  const zoomToDataRef = useRef(zoomToData);
  zoomToDataRef.current = zoomToData;

  const submitCoordinate = useCallback(
    (text: string) => {
      if (isZoomExtentsCommand(text)) {
        void zoomToData();
        return;
      }
      // TEXT: the Text tool (text spec §5).
      if (/^\s*text\s*$/i.test(text)) {
        if (canEdit) setTool('text');
        else setStatus('Your role in this project is read-only.');
        return;
      }
      try {
        const parsed = parseCoordinateInput(text);
        const point = resolveInput(parsed, lastPoint);
        engineRef.current?.addTypedPoint(point);
        setLastPoint(point);
      } catch (err) {
        if (err instanceof CoordinateInputError) setStatus(err.message);
        else throw err;
      }
    },
    [lastPoint, zoomToData, canEdit],
  );

  const openProperties = useCallback(async (id: string) => {
    const store = storeRef.current;
    setMenu(null);
    if (!store) return;
    propertiesRequest.current = id;
    const [rec] = await store.getExact([id]);
    // A Geometry viewer never requests attributes; the server would refuse anyway.
    const metadata = rec && canSeeAttributes ? await store.getMetadata(rec.id) : undefined;
    // A block reference: its block's name, and its ATTRIB values for Owners only (spec §5, §6).
    let block: { id: string; name: string | null; attributes: BlockAttribute[] | null } | null = null;
    if (rec?.kind === 'insert') {
      const attributes = isOwner ? await api.blockAttributes(project.id, rec.id).catch(() => null) : null;
      block = { id: rec.id, name: engineRef.current?.blockName(rec.blockId) ?? null, attributes };
    }
    // The store can be slower than the user: only the latest request may fill the panel.
    if (propertiesRequest.current !== id) return;
    setBlockInfo(block);
    setProperties(rec ? { ...rec, metadata: metadata ?? {} } : null);
  }, [canSeeAttributes, isOwner, api, project.id]);

  const saveMetadata = useCallback(async (id: string, metadata: Record<string, unknown>) => {
    const store = storeRef.current;
    if (!store) return;
    const [rec] = await store.getExact([id]);
    if (!rec) return;
    let res;
    try {
      res = await store.commit(project.id, [{ op: 'update', id, baseVersion: rec.version, element: { metadata } }]);
    } catch (err) {
      setStatus(`Not saved: ${(err as Error).message}`);
      return;
    }
    setStatus(res.ok ? 'Attributes saved.' : 'Not saved: the object was changed by someone else. Reopen it.');
    if (res.ok) {
      const [updated] = await store.getExact([id]);
      if (updated) setProperties({ ...updated, metadata });
    }
  }, [project.id]);

  /** Menu → Delete removes only the right-clicked object (spec §4); the Delete key removes all. */
  const deleteFromMenu = useCallback(async (id: string) => {
    setMenu(null);
    await engineRef.current?.deleteElements([id]);
  }, []);

  const axisLabels = defaultRegistry.axisLabels(crs);

  return (
    <div className="app">
      <TopBar
        project={project}
        me={me}
        onSwitchProject={onSwitchProject}
        onMembers={() => setMembersOpen(true)}
        onBlocks={() => setBlocksOpen((o) => !o)}
        // Sign-out deletes every cell kept on this device (performance spec V).
        onSignOut={() => void forgetLocalCells(me.id).finally(() => session.logout())}
        onExportMyData={async () => {
          const data = await api.get<unknown>('/me/export');
          downloadJson('wcad-my-data.json', data);
        }}
        {...(canEdit ? { onImport: () => setImportOpen({ file: null }) } : {})}
        onImports={() => setImportsOpen(true)}
        importChip={importChip}
      />
      <Toolbar
        tool={tool}
        onTool={setTool}
        readOnly={!canEdit}
        crs={crs}
        onCrs={() => undefined}
        basemap={basemap}
        onBasemap={(on) => updateView({ basemap: on })}
        onFinish={() => engineRef.current?.finishDrawing()}
        onAbort={() => engineRef.current?.abortDrawing()}
        onZoomToData={() => void zoomToData()}
        snap={{
          enabled: snapEnabled,
          modes: snapModes,
          onEnabled: (on) => engineRef.current?.setSnapEnabled(on),
          onModes: setSnapModes,
        }}
      />

      <div className="workspace">
        <div
          className={`map bg-${view.background}`}
          ref={mapRef}
          onPointerDown={(e) => {
            if (e.button === 0) setMenu(null);
          }}
          // Dropping a DXF on the map opens the import dialog with it (import spec §1.1).
          onDragOver={(e) => {
            if (canEdit && e.dataTransfer.types.includes('Files')) e.preventDefault();
          }}
          onDrop={(e) => {
            const file = e.dataTransfer.files[0];
            if (!canEdit || !file) return;
            e.preventDefault();
            setImportOpen({ file });
          }}
        />
        {textPlace && (
          <TextPlacer
            pixel={textPlace.pixel}
            onCancel={() => setTextPlace(null)}
            onSave={async (content, height, rotation) => {
              const problem = (await engineRef.current?.createText(textPlace.at, content, height, rotation)) ?? 'The map is not ready.';
              if (problem) return problem;
              rememberTextHeight(height);
              setTextPlace(null);
              return null;
            }}
          />
        )}
        {menu?.kind === 'object' && (
          <div className="context-menu" role="menu" style={{ left: menu.pixel[0], top: menu.pixel[1] }}>
            <button role="menuitem" onClick={() => void openProperties(menu.elementId)}>
              Properties
            </button>
            {canEdit && (
              <button role="menuitem" onClick={() => void deleteFromMenu(menu.elementId)}>
                Delete
              </button>
            )}
          </div>
        )}
        {menu?.kind === 'view' && (
          <ViewMenu
            pixel={menu.pixel}
            view={view}
            onChange={(patch) => {
              updateView(patch);
              setMenu(null);
            }}
          />
        )}
        <PropertiesPanel
          element={properties}
          axisLabels={axisLabels}
          onClose={() => setProperties(null)}
          onSaveMetadata={saveMetadata}
          onSaveText={async (id, content, params) => {
            const problem = (await engineRef.current?.updateText(id, content, params)) ?? 'The map is not ready.';
            if (problem) {
              setStatus(problem);
              return problem;
            }
            setStatus('Text saved.');
            const [fresh] = (await storeRef.current?.getExact([id])) ?? [];
            if (fresh) setProperties((p) => (p && p.id === id ? { ...fresh, metadata: p.metadata ?? {} } : p));
            return null;
          }}
          attributesVisible={canSeeAttributes}
          editable={canEdit}
          block={blockInfo && properties && blockInfo.id === properties.id ? blockInfo : null}
          blockAttributesVisible={isOwner}
        />
        {blocksOpen && <BlocksPanel api={api} project={project} onClose={() => setBlocksOpen(false)} />}
        {membersOpen && (
          <MembersPanel api={api} project={project} me={me} canManage={canManage} onClose={() => setMembersOpen(false)} />
        )}
        {importOpen && (
          <ImportDialog
            api={api}
            project={project}
            initialFile={importOpen.file}
            onClose={() => setImportOpen(null)}
            onStarted={(id) => {
              myImports.current.add(id);
              setTrackImports((n) => n + 1);
            }}
          />
        )}
        {importsOpen && (
          <ImportsPanel
            api={api}
            project={project}
            canEdit={canEdit}
            onClose={() => setImportsOpen(false)}
            onChanged={() => setTrackImports((n) => n + 1)}
            onZoomTo={(extent) => {
              setImportsOpen(false);
              void zoomToData(extent);
            }}
          />
        )}
      </div>

      <CommandLine onSubmit={submitCoordinate} axisLabels={axisLabels} />
      <StatusBar
        message={status}
        coordinate={formatCoordinate(cursor, axisLabels)}
        crs={crs}
        elementCount={count}
        selectedCount={selectedCount}
        snapLabel={snapLabel}
        perf={view.showPerf ? perf : null}
        net={view.showPerf ? net : null}
      />
    </div>
  );
}

/**
 * The view menu (spec §4.1): how the application itself is displayed. Each item applies at once
 * and closes the menu; a check mark shows the current state.
 */
function ViewMenu(props: {
  pixel: [number, number];
  view: ViewSettings;
  onChange: (patch: Partial<ViewSettings>) => void;
}) {
  const { view, onChange } = props;
  const mark = (on: boolean) => <span className="menu-check">{on ? '✓' : ''}</span>;
  return (
    <div
      className="context-menu view-menu"
      role="menu"
      aria-label="View"
      style={{ left: props.pixel[0], top: props.pixel[1] }}
    >
      <div className="menu-heading">View</div>
      <button role="menuitemcheckbox" aria-checked={view.basemap} onClick={() => onChange({ basemap: !view.basemap })}>
        {mark(view.basemap)}Basemap
      </button>
      <div className="menu-separator" />
      <button
        role="menuitemradio"
        aria-checked={view.background === 'dark'}
        onClick={() => onChange({ background: 'dark' })}
      >
        {mark(view.background === 'dark')}Background: Dark
      </button>
      <button
        role="menuitemradio"
        aria-checked={view.background === 'light'}
        onClick={() => onChange({ background: 'light' })}
      >
        {mark(view.background === 'light')}Background: Light
      </button>
      <div className="menu-separator" />
      <button
        role="menuitemcheckbox"
        aria-checked={view.showPerf}
        onClick={() => onChange({ showPerf: !view.showPerf })}
      >
        {mark(view.showPerf)}Performance readout
      </button>
      <div className="menu-separator" />
      {(() => {
        const env = graphicsEnv();
        const on = wantsWebGL(view.graphics, env);
        return (
          <button
            role="menuitemcheckbox"
            aria-checked={on}
            disabled={!env.webglSupported}
            title={
              env.webglSupported
                ? 'Draws the editable objects with the graphics card (WebGL). Turn off if drawing looks wrong on this device.'
                : 'This browser or device does not offer WebGL.'
            }
            onClick={() => onChange({ graphics: on ? 'canvas' : 'webgl' })}
          >
            {mark(on)}Graphics card drawing (WebGL)
          </button>
        );
      })()}
    </div>
  );
}

/** WebGL fell back to the canvas in this browser at (ms since epoch): 'auto' avoids it for a week. */
const WEBGL_FAILED_KEY = 'wcad.webglFailedAt';
const WEBGL_RETRY_MS = 7 * 24 * 3600 * 1000;

function rememberWebGLFailure(): void {
  try {
    localStorage.setItem(WEBGL_FAILED_KEY, String(Date.now()));
  } catch {
    // Private mode: it is checked again next time.
  }
  graphicsEnvCache = null;
}

/** What the device offers for drawing (performance spec Y). Checked once. */
let graphicsEnvCache: { webglSupported: boolean; coarsePointer: boolean; failedRecently: boolean } | null = null;
function graphicsEnv(): { webglSupported: boolean; coarsePointer: boolean; failedRecently: boolean } {
  if (graphicsEnvCache) return graphicsEnvCache;
  let failedRecently = false;
  try {
    failedRecently = Date.now() - Number(localStorage.getItem(WEBGL_FAILED_KEY) ?? 0) < WEBGL_RETRY_MS;
  } catch {
    failedRecently = false;
  }
  let webglSupported = false;
  try {
    const c = document.createElement('canvas');
    webglSupported = !!(c.getContext('webgl2') ?? c.getContext('webgl'));
  } catch {
    webglSupported = false;
  }
  const coarsePointer = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  graphicsEnvCache = { webglSupported, coarsePointer, failedRecently };
  return graphicsEnvCache;
}

function downloadJson(name: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
