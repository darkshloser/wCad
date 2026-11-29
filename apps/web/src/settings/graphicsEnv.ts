// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/** WebGL fell back to the canvas in this browser at (ms since epoch): 'auto' avoids it for a week. */
const WEBGL_FAILED_KEY = 'wcad.webglFailedAt';
const WEBGL_RETRY_MS = 7 * 24 * 3600 * 1000;

export function rememberWebGLFailure(): void {
  try {
    localStorage.setItem(WEBGL_FAILED_KEY, String(Date.now()));
  } catch {
    // Private mode: it is checked again next time.
  }
  graphicsEnvCache = null;
}

/** What the device offers for drawing (performance spec Y). Checked once. */
let graphicsEnvCache: { webglSupported: boolean; coarsePointer: boolean; failedRecently: boolean } | null = null;
export function graphicsEnv(): { webglSupported: boolean; coarsePointer: boolean; failedRecently: boolean } {
  if (graphicsEnvCache) return graphicsEnvCache;
  let failedRecently = false;
  try {
    failedRecently = Date.now() - Number(localStorage.getItem(WEBGL_FAILED_KEY) ?? 0) < WEBGL_RETRY_MS;
  } catch {
    failedRecently = false;
  }
  let webglSupported = false;
  try {
    const c = document.createElement('canvas');
    webglSupported = !!(c.getContext('webgl2') ?? c.getContext('webgl'));
  } catch {
    webglSupported = false;
  }
  const coarsePointer = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  graphicsEnvCache = { webglSupported, coarsePointer, failedRecently };
  return graphicsEnvCache;
}
