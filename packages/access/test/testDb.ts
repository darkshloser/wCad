// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
/**
 * Database for access-control integration tests: either an already prepared one
 * (WCAD_RLS_OWNER_URL + WCAD_RLS_APP_URL, optionally a PostGIS-less shim with WCAD_RLS_SHIM=1) or a
 * fresh PostGIS container with init.sql and every migration applied.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export interface TestDb {
  readonly owner: pg.Pool;
  readonly app: pg.Pool;
  readonly shim: boolean;
  stop(): Promise<void>;
}

export async function startTestDb(): Promise<TestDb> {
  if (process.env['WCAD_RLS_OWNER_URL'] && process.env['WCAD_RLS_APP_URL']) {
    const owner = new pg.Pool({ connectionString: process.env['WCAD_RLS_OWNER_URL'] });
    const app = new pg.Pool({ connectionString: process.env['WCAD_RLS_APP_URL'] });
    return {
      owner,
      app,
      shim: process.env['WCAD_RLS_SHIM'] === '1',
      async stop() {
        await app.end();
        await owner.end();
      },
    };
  }
  const { GenericContainer, Wait } = await import('testcontainers');
  const container = await new GenericContainer('postgis/postgis:16-3.4')
    .withEnvironment({ POSTGRES_DB: 'wcad', POSTGRES_USER: 'wcad', POSTGRES_PASSWORD: 'test' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const base = { host: container.getHost(), port: container.getMappedPort(5432), database: 'wcad' };
  const owner = new pg.Pool({ ...base, user: 'wcad', password: 'test' });
  await owner.query(readFileSync(join(ROOT, 'docker/postgis/init.sql'), 'utf8'));
  const dir = join(ROOT, 'docker/postgis/migrations');
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) {
    await owner.query(readFileSync(join(dir, f), 'utf8'));
  }
  const app = new pg.Pool({ ...base, user: 'wcad_app', password: 'wcad_app_dev_password' });
  return {
    owner,
    app,
    shim: false,
    async stop() {
      await app.end();
      await owner.end();
      await container.stop();
    },
  };
}
