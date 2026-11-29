// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { forgetLocalCells } from '../data/cellStore.ts';
import { type FormEvent, lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { defaultRegistry } from '@wcad/geo-core';
import { ROLE_LABEL } from '@wcad/access/permissions';
import { Api, ApiError, type Me, type ProjectDetail, type ProjectSummary } from '../data/api.ts';
import type { AuthSession } from '../auth/oidc.ts';
import { roleFromPermissions } from './TopBar.tsx';

const App = lazy(() => import('../App.tsx').then((m) => ({ default: m.App })));

const API_URL = (import.meta.env['VITE_API_URL'] as string | undefined) ?? '/api';

/**
 * Everything after sign-in: who you are, which project, then the CAD application. The project is
 * part of the URL (`/app?project=12`) so a link or a reload opens the same project.
 */
export function AppShell(props: { session: AuthSession }) {
  const api = useMemo(() => new Api(API_URL, () => props.session.accessToken()), [props.session]);
  const [me, setMe] = useState<Me | null>(null);
  const [projectId, setProjectId] = useState<string | null>(() => new URLSearchParams(window.location.search).get('project'));
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.me().then(setMe, (err: Error) => setError(err.message));
  }, [api]);

  useEffect(() => {
    const onPop = () => setProjectId(new URLSearchParams(window.location.search).get('project'));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    setProject(null);
    if (!projectId) return;
    api.project(projectId).then(setProject, (err: Error) => {
      setError(err instanceof ApiError && err.status === 404 ? 'That project does not exist or you are not a member.' : err.message);
      choose(null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, projectId]);

  // After an import its extent and tile version may have changed (import spec §4).
  const reloadProject = useCallback(async () => {
    if (!projectId) return;
    try {
      const fresh = await api.project(projectId);
      setProject((p) => (p && p.id === fresh.id ? fresh : p));
    } catch {
      // Keep the current view of the project; the next check tries again.
    }
  }, [api, projectId]);

  const choose = useCallback((id: string | null) => {
    const url = id ? `/app?project=${encodeURIComponent(id)}` : '/app';
    if (window.location.pathname + window.location.search !== url) window.history.pushState(null, '', url);
    setProjectId(id);
  }, []);

  if (!me) {
    return <div className="lp-loading">{error ?? 'Loading wCAD…'}</div>;
  }

  if (project) {
    return (
      <Suspense fallback={<div className="lp-loading">Loading wCAD…</div>}>
        <App
          key={project.id}
          project={project}
          api={api}
          session={props.session}
          me={me}
          onSwitchProject={() => choose(null)}
          onReloadProject={reloadProject}
        />
      </Suspense>
    );
  }

  if (projectId && !error) return <div className="lp-loading">Opening project…</div>;

  return <ProjectPicker api={api} me={me} error={error} onOpen={(id) => (setError(null), choose(id))} onSignOut={() => void forgetLocalCells(me.id).finally(() => props.session.logout())} />;
}

function ProjectPicker(props: { api: Api; me: Me; error: string | null; onOpen: (id: string) => void; onSignOut: () => void }) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [name, setName] = useState('');
  const crsOptions = defaultRegistry.list().filter((d) => d.units === 'm');
  const [crs, setCrs] = useState(crsOptions.find((d) => d.code === 'EPSG:7801')?.code ?? crsOptions[0]?.code ?? 'EPSG:32635');
  const [createError, setCreateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    props.api.projects().then(setProjects, () => setProjects([]));
  }, [props.api]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setCreateError(null);
    try {
      const { id } = await props.api.createProject(name.trim(), crs);
      props.onOpen(id);
    } catch (err) {
      setCreateError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="picker">
      <header className="picker-header">
        <span className="topbar-brand">wCAD</span>
        <span className="topbar-spacer" />
        <span className="picker-user">{props.me.name ?? props.me.email}</span>
        <button onClick={props.onSignOut}>Sign out</button>
      </header>
      <main className="picker-main">
        <h1>Projects</h1>
        {props.error && <p className="modal-error" role="alert">{props.error}</p>}
        {props.me.isAdmin && <p className="picker-note">You are an administrator: you see every project and can manage its members.</p>}

        {projects === null ? (
          <p className="picker-note">Loading…</p>
        ) : projects.length === 0 ? (
          <p className="picker-note">You are not a member of any project yet. Create one, or ask a project owner to add you.</p>
        ) : (
          <ul className="picker-list">
            {projects.map((p) => {
              const role = roleFromPermissions(p.permissions);
              return (
                <li key={p.id}>
                  <button className="picker-item" onClick={() => props.onOpen(p.id)}>
                    <span className="picker-item-name">{p.name}</span>
                    <span className="picker-item-meta">
                      {p.crs} · {role ? ROLE_LABEL[role] : 'Administrator'}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <form className="picker-create" onSubmit={create}>
          <h2>New project</h2>
          <div className="picker-create-row">
            <input aria-label="Project name" placeholder="Project name" value={name} required maxLength={120} onChange={(e) => setName(e.target.value)} />
            <select aria-label="Coordinate reference system" value={crs} onChange={(e) => setCrs(e.target.value)}>
              {crsOptions.map((d) => (
                <option key={d.code} value={d.code}>
                  {d.code} — {d.name}
                </option>
              ))}
            </select>
            <button type="submit" className="primary" disabled={busy || name.trim().length === 0}>
              Create project
            </button>
          </div>
          {createError && <p className="modal-error">{createError}</p>}
          <p className="picker-note">You become the project's owner.</p>
        </form>
      </main>
    </div>
  );
}
