// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { Pool, PoolClient } from 'pg';
import type { BBox } from '@wcad/geo-core';
import type { PostgresStore, ProjectRegistry } from '@wcad/store-postgis';
import type { Permission, Principal, TokenVerifier, UserContext } from '@wcad/access';
import type { ApiRequest, ApiResponse, Router } from '../http.ts';
import type { CellCache } from '../cells.ts';
import type { Directory } from '../keycloak.ts';

/**
 * What every route module receives from `createApi` (app.ts): the router, the signed-in user,
 * and the helpers that run database work as that user under row-level security.
 */

export interface ApiDeps {
  readonly pool: Pool;
  /** Read-only replica for read routes (performance spec N); defaults to `pool`. */
  readonly readPool?: Pool;
  readonly verify: TokenVerifier;
  readonly directory: Directory;
  readonly fallbackExtent: BBox;
  /** Upload and import settings (import-into-project spec); routes are off without them. */
  readonly imports?: ImportSettings;
  /** Built cells of the editable copy (performance spec S); in memory when not given. */
  readonly cellCache?: CellCache;
  /** Clock for tests. */
  readonly now?: () => number;
}

export interface Auth {
  readonly principal: Principal;
  readonly ctx: UserContext;
}

/** Upload and import settings (import-into-project spec). */
export interface ImportSettings {
  /** Root of the object store volume; uploads live under `uploads/<project>/`. */
  readonly objectStore: string;
  /** Largest accepted file (spec §2.3), default 4 GB. */
  readonly maxBytes: number;
  readonly chunkBytes: number;
  /** Delete the uploaded file once its import succeeded or was cancelled (spec §2.7; default on). */
  readonly deleteWhenDone?: boolean;
}

/** Options for read routes: they may run on the read replica (performance spec N). */
export const READ = { readOnly: true } as const;

export type Handler = (req: ApiRequest) => Promise<ApiResponse>;

export interface RouteContext {
  readonly router: Router;
  readonly deps: ApiDeps;
  readonly registry: ProjectRegistry;
  readonly cellCache: CellCache;
  /** Wraps a handler so it runs only for a signed-in user (401 otherwise). */
  authed(h: (req: ApiRequest, auth: Auth) => Promise<ApiResponse>): Handler;
  /**
   * Runs `fn` as the user after checking a project permission, in ONE transaction (performance
   * spec B). 404 hides projects you can't see. Read routes may run on the replica (N).
   */
  inProject<T>(auth: Auth, projectId: string, perm: Permission, fn: (c: PoolClient) => Promise<T>, opts?: { readOnly?: boolean }): Promise<T>;
  /** inProject with the PostGIS store running inside the same transaction. */
  withStore<T>(
    auth: Auth,
    projectId: string,
    perm: Permission,
    fn: (store: PostgresStore, c: PoolClient) => Promise<T>,
    opts?: { readOnly?: boolean },
  ): Promise<T>;
  /** Forgets cached project rights (after member or project changes); all projects when omitted. */
  forgetRights(projectId?: string): void;
  /** Forgets the cached user id of a token subject (after the user erased their account). */
  forgetUser(subject: string): void;
}
