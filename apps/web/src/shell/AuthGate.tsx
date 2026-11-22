// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type ReactNode, useEffect, useState } from 'react';
import { type AuthSession, stripCallbackParams } from '../auth/oidc.ts';

/**
 * Nothing under /app renders without a signed-in user (access-control spec §1). Completes the
 * redirect back from Keycloak, or sends the browser to the Keycloak sign-in page.
 */
export function AuthGate(props: { session: AuthSession; children: ReactNode }) {
  const [state, setState] = useState<'checking' | 'ready' | { error: string }>(props.session.signedIn ? 'ready' : 'checking');

  useEffect(() => {
    if (props.session.signedIn) return;
    let cancelled = false;
    void (async () => {
      try {
        const returnTo = await props.session.handleCallback(window.location.href);
        if (cancelled) return;
        if (returnTo !== null) {
          // Remove the one-time code from the address bar and history.
          window.history.replaceState(null, '', returnTo || stripCallbackParams(window.location.href));
          setState('ready');
          return;
        }
        await props.session.login({ returnTo: window.location.pathname + window.location.search });
      } catch (err) {
        if (!cancelled) setState({ error: (err as Error).message });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.session]);

  if (state === 'ready') return <>{props.children}</>;
  if (state === 'checking') return <div className="lp-loading">Signing in…</div>;
  return (
    <div className="lp-loading lp-loading--error">
      <p>Sign-in failed: {state.error}</p>
      <button onClick={() => void props.session.login({ returnTo: '/app' })}>Try again</button>
    </div>
  );
}
