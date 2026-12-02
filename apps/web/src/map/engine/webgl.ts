// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type WebGLVectorLayer from 'ol/layer/WebGLVector';
import type { Vector as VectorSource } from 'ol/source';
import type { Feature } from 'ol';

/** How long WebGL may draw nothing for objects in view before falling back to the canvas. */
export const WEBGL_CHECK_MS = 4000;

/** Whether a WebGL frame drew anything: a sparse sample of the frame buffer's alpha. */
export function anyPixelDrawn(gl: WebGLRenderingContext): boolean {
  const w = gl.drawingBufferWidth;
  const h = gl.drawingBufferHeight;
  if (w === 0 || h === 0) return false;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  for (let i = 3; i < px.length; i += 16) if (px[i]! > 0) return true;
  return false;
}

export interface WebGLWatch {
  /** Asks the map for a frame (the layer may be watched before the map exists). */
  render(): void;
  readonly layer: WebGLVectorLayer<VectorSource<Feature>>;
  /** Whether `layer` is still the editable copy's layer (a switch ends the watch). */
  isCurrent(): boolean;
  /** Whether any object of the editable copy is in view. */
  objectsInView(): boolean;
  /** Called once when WebGL drew nothing for WEBGL_CHECK_MS with objects in view. */
  onFail(): void;
}

/**
 * WebGL can fail silently — a browser policy that blocks OpenLayers' helper worker leaves the
 * layer drawing nothing, with no error. So the first frames are checked: if objects are in view
 * but no pixel was drawn within a few seconds, `onFail` switches the editable copy to the canvas.
 */
export function watchWebGL(w: WebGLWatch): void {
  const { layer } = w;
  let drawn = false;
  let firstWithObjects = 0;
  const onRender = (ev: { context?: unknown }) => {
    if (drawn || !w.isCurrent()) return;
    // Still building its buffers (a million objects take a while): not a failure yet.
    if ((layer.getRenderer() as unknown as { ready?: boolean } | null)?.ready === false) return;
    if (!w.objectsInView()) return;
    const gl = ev.context as WebGLRenderingContext | undefined;
    if (!gl || typeof gl.readPixels !== 'function') return;
    if (anyPixelDrawn(gl)) {
      drawn = true;
      layer.un('postrender', onRender as never);
      return;
    }
    firstWithObjects ||= performance.now();
    if (performance.now() - firstWithObjects > WEBGL_CHECK_MS) {
      layer.un('postrender', onRender as never);
      console.warn('[wcad] WebGL drew nothing for objects in view; switching to the 2D canvas.');
      w.onFail();
    }
  };
  layer.on('postrender', onRender as never);
  // OpenLayers draws only when something changes: make sure the check gets its frames.
  const poke = window.setInterval(() => {
    if (drawn || !w.isCurrent()) window.clearInterval(poke);
    else w.render();
  }, 500);
}
