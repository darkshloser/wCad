// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * TCP forwarder for the e2e container.
 *
 * Sign-in redirects and the browser's API calls use localhost URLs (they have to match what the
 * Keycloak client allows and what a real user's browser sees). Inside the Playwright container
 * localhost is the container itself, so each port is forwarded to the compose service that serves
 * it. Plain Node, no dependencies.
 */
import net from 'node:net';

const ROUTES = [
  [5173, 'web', 5173],
  [3000, 'api', 3000],
  [3001, 'tiles', 3001],
  [8080, 'keycloak', 8080],
];

for (const [port, host, target] of ROUTES) {
  net
    .createServer((client) => {
      const upstream = net.connect(target, host);
      client.pipe(upstream).pipe(client);
      const close = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on('error', close);
      upstream.on('error', close);
    })
    .listen(port, '127.0.0.1', () => console.log(`[forward] localhost:${port} -> ${host}:${target}`));
}
