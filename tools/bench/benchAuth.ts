// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * Tiles are private (knowledge/access-control-spec.md §4), so the benchmark signs in like any
 * client: as the development-only `wcad-bench` service account in Keycloak. It then makes that
 * account a Viewer of the project it measures (using the database owner connection the tooling
 * container already has), so tiles go through exactly the checks a real user's do.
 */

import pg from 'pg';
import { type ProjectInfo, ProjectRegistry, fallbackExtentFromEnv } from '@wcad/store-postgis';

const TOKEN_LIFETIME_REUSE_MS = 240_000;

export interface BenchAccess {
  readonly project: ProjectInfo;
  /** A valid access token; re-requested before it expires (Keycloak tokens last 5 minutes). */
  token(): Promise<string>;
}

export async function benchAccess(wantedProject: string | undefined): Promise<BenchAccess> {
  const keycloak = process.env['KEYCLOAK_URL'] ?? 'http://keycloak:8080';
  const secret = process.env['WCAD_BENCH_CLIENT_SECRET'] ?? 'wcad-bench-dev-secret';
  const databaseUrl = process.env['DATABASE_URL'];
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (run through .\\wcad.ps1 bench).');

  let cached: { token: string; at: number } | null = null;
  const token = async (): Promise<string> => {
    if (cached && Date.now() - cached.at < TOKEN_LIFETIME_REUSE_MS) return cached.token;
    const res = await fetch(`${keycloak}/realms/wcad/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'wcad-bench', client_secret: secret }),
    });
    if (!res.ok) {
      throw new Error(
        `Keycloak refused the benchmark account (${res.status}). If Keycloak was set up before the wcad-bench ` +
          'client existed, re-import the realm with .\\wcad.ps1 keycloak-reset.',
      );
    }
    cached = { token: ((await res.json()) as { access_token: string }).access_token, at: Date.now() };
    return cached.token;
  };

  const first = await token();
  const claims = JSON.parse(Buffer.from(first.split('.')[1]!, 'base64url').toString('utf8')) as { sub: string };

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const registry = new ProjectRegistry(pool, fallbackExtentFromEnv(process.env));
    const projects = await registry.list();
    if (projects.length === 0) throw new Error('There are no projects. Load one with: .\\wcad.ps1 seed -File fixtures\\blocks.dxf');
    const project = projects.find((p) => p.id === wantedProject) ?? projects[0]!;

    const userId = (await pool.query('SELECT app_upsert_user($1, $2, $3) AS id', [claims.sub, 'bench@wcad.local', 'Tile benchmark'])).rows[0].id;
    await pool.query(
      `INSERT INTO project_members (project_id, principal_type, principal, role)
       VALUES ($1, 'user', $2, 'viewer') ON CONFLICT DO NOTHING`,
      [project.id, String(userId)],
    );
    return { project, token };
  } finally {
    await pool.end();
  }
}
