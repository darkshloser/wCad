// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { type Route, pathFor, routeFromPath } from './routes.ts';
import { Landing } from './landing/Landing.tsx';
import { Register } from './landing/Register.tsx';
import { AuthSession, oidcConfigFromEnv } from './auth/oidc.ts';
import { AuthGate } from './shell/AuthGate.tsx';

// The application (project picker, OpenLayers, proj4…) is loaded only when entered, so the public
// pages open instantly.
const AppShell = lazy(() => import('./shell/AppShell.tsx').then((m) => ({ default: m.AppShell })));

/** One sign-in session for the page's lifetime; tokens stay in memory (access-control spec §1). */
const session = new AuthSession(oidcConfigFromEnv(import.meta.env, window.location.origin));

export function Root() {
  const [route, setRoute] = useState<Route>(() => routeFromPath(window.location.pathname));

  useEffect(() => {
    const onPop = () => setRoute(routeFromPath(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    document.title = route === 'app' ? 'wCAD' : route === 'register' ? 'Create account — wCAD' : 'wCAD — Precision drawing at map scale';
  }, [route]);

  const navigate = useCallback((next: Route) => {
    if (routeFromPath(window.location.pathname) !== next) window.history.pushState(null, '', pathFor(next));
    setRoute(next);
    window.scrollTo(0, 0);
  }, []);

  if (route === 'app') {
    return (
      <AuthGate session={session}>
        <Suspense fallback={<div className="lp-loading">Loading wCAD…</div>}>
          <AppShell session={session} />
        </Suspense>
      </AuthGate>
    );
  }
  if (route === 'register') {
    return (
      <Register
        onNavigate={navigate}
        // Account created: sign in on Keycloak with the email already filled in.
        onRegistered={(email) => void session.login({ returnTo: '/app', loginHint: email })}
      />
    );
  }
  return <Landing onNavigate={navigate} />;
}
