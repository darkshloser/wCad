// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * The three top-level pages. Deliberately tiny: three routes do not justify a router dependency,
 * and keeping the mapping pure means it is unit-tested rather than discovered in a browser.
 *
 *   /           landing page (public)
 *   /register   account registration (public)
 *   /app        the CAD application
 */

export type Route = 'landing' | 'register' | 'app';

export function routeFromPath(pathname: string): Route {
  const p = pathname.replace(/\/+$/, '') || '/';
  if (p === '/app' || p.startsWith('/app/')) return 'app';
  if (p === '/register') return 'register';
  return 'landing';
}

export function pathFor(route: Route): string {
  return route === 'app' ? '/app' : route === 'register' ? '/register' : '/';
}
