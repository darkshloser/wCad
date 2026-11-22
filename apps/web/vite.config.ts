// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The browser talks only to this origin: /api and /tile-service are forwarded to the services. No CORS,
// no cross-port requests for browsers or extensions to block, and the same layout a production
// reverse proxy uses. Inside Docker the targets are the service names (docker-compose.yml).
const API_TARGET = process.env['API_PROXY_TARGET'] ?? 'http://localhost:3000';
const TILES_TARGET = process.env['TILES_PROXY_TARGET'] ?? 'http://localhost:3001';
// Only the token endpoint is fetched by the page; sign-in itself is a normal navigation to Keycloak.
const IDP_TARGET = process.env['IDP_PROXY_TARGET'] ?? 'http://localhost:8080';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@wcad/geo-core': r('../../packages/geo-core/src/index.ts'),
      '@wcad/store-contract': r('../../packages/store-contract/src/index.ts'),
      '@wcad/tiling': r('../../packages/tiling/src/index.ts'),
      '@wcad/access/permissions': r('../../packages/access/src/permissions.ts'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    watch: { usePolling: true },
    proxy: {
      '/api': { target: API_TARGET, xfwd: true, rewrite: (p) => p.replace(/^\/api/, '') || '/' },
      '/idp': { target: IDP_TARGET, changeOrigin: true, rewrite: (p) => p.replace(/^\/idp/, '') || '/' },
      '/tile-service': { target: TILES_TARGET, xfwd: true, rewrite: (p) => p.replace(/^\/tile-service/, '') || '/' },
    },
  },
});
