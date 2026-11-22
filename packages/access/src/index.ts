// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * Server-side access control shared by the API and the tile service
 * (knowledge/access-control-spec.md). The browser imports only `permissions.ts`, through the
 * `@wcad/access/permissions` path, so it never pulls in jose or pg.
 */
export * from './permissions.ts';
export * from './principal.ts';
export * from './verify.ts';
export * from './userPool.ts';
