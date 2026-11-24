// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CoordinateInputError,
  type Coord3,
  defaultRegistry,
  formatCoordinate,
  parseCoordinateInput,
  resolveInput,
} from '@wcad/geo-core';
import type { ElementRecord } from '@wcad/store-contract';
import { CadEngine, type ContextMenuRequest, type ToolName } from './map/engine.ts';
import { type ViewSettings, loadViewSettings, saveViewSettings } from './viewSettings.ts';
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
import { type Api, type Me, type ProjectDetail, apiTimings } from './auth/api.ts';
import type { AuthSession } from './auth/oidc.ts';
import { RemoteStore } from './auth/RemoteStore.ts';

/** Tile service location; the backdrop is shown only when it is configured. */
const TILE_SERVICE_URL = (import.meta.env['VITE_TILE_SERVICE_URL'] as string | undefined) ?? '';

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
}

/**
 * The CAD application for one project.
 *
 * Objects are read and written through the API (RemoteStore), so every operation is checked
 * against the user's rights by the API and the database (knowledge/access-control-spec.md). The
 * screen mirrors those rights — read-only roles get no drawing tools, a Geometry viewer sees no
 * attributes — but that is convenience; the server is the enforcement.
 */
export function App({ project, api, session, me, onSwitchProject }: AppProps) {
  const mapRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<CadEngine | null>(null);
  const storeRef = useRef<RemoteStore | null>(null);
  const perms = project.permissions;
  const canEdit = perms.includes('edit');
  const canSeeAttributes = perms.includes('view_attributes');
  const canManage = perms.includes('manage');
  const canSeeGeometry = perms.includes('view_geometry');
  const [membersOpen, setMembersOpen] = useState(false);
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
    const store = new RemoteStore(api, project.id);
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
        // Objects in the working copy. Not a project-wide count: COUNT(*) over a 10M-object
        // project on every pan was itself a slow query (performance spec H).
        onElementsChanged: () => setCount(engineRef.current?.workingCount ?? 0),
        onStatus: setStatus,
        onSnapState: (state) => {
          setSnapLabel(state.label);
          setSnapEnabled(state.enabled);
        },
      },
      TILE_SERVICE_URL && project.tiling
        ? { tileServiceUrl: TILE_SERVICE_URL, projectExtent: project.tiling.extent, getToken: () => session.accessToken() }
        : undefined,
      project.editSeq !== undefined ? { editSeq: project.editSeq } : {},
    );
    engineRef.current = engine;
    engine.setReadOnly(!canEdit);
    engine.setBasemapVisible(view.basemap);
    engine.setBackground(viewRef.current.background);
    engine.setTool(tool);
    engine.setSnapModes(snapModesRef.current);
    setStatus(`Project "${project.name}" — ${canEdit ? 'you can edit' : 'read-only for your role'}.`);

    return () => {
      engine.dispose();
      store.dispose();
      engineRef.current = null;
    };
    // One map per project. The CRS belongs to the project, so it cannot change underneath.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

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

  const submitCoordinate = useCallback(
    (text: string) => {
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
    [lastPoint],
  );

  const openProperties = useCallback(async (id: string) => {
    const store = storeRef.current;
    setMenu(null);
    if (!store) return;
    propertiesRequest.current = id;
    const [rec] = await store.getExact([id]);
    // A Geometry viewer never requests attributes; the server would refuse anyway.
    const metadata = rec && canSeeAttributes ? await store.getMetadata(rec.id) : undefined;
    // The store can be slower than the user: only the latest request may fill the panel.
    if (propertiesRequest.current !== id) return;
    setProperties(rec ? { ...rec, metadata: metadata ?? {} } : null);
  }, [canSeeAttributes]);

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
        onSignOut={() => session.logout()}
        onExportMyData={async () => {
          const data = await api.get<unknown>('/me/export');
          downloadJson('wcad-my-data.json', data);
        }}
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
        onZoomToData={() => engineRef.current?.zoomToData()}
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
        />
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
          attributesVisible={canSeeAttributes}
          editable={canEdit}
        />
        {membersOpen && (
          <MembersPanel api={api} project={project} me={me} canManage={canManage} onClose={() => setMembersOpen(false)} />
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
    </div>
  );
}

function downloadJson(name: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
