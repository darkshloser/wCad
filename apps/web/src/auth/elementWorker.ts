// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/// <reference lib="webworker" />
import { type ElementFetchRequest, fetchElements } from './elementFetch.ts';

/** Downloads and decodes working-copy batches off the main thread (performance spec I). */
self.onmessage = async (e: MessageEvent<{ id: number; req: ElementFetchRequest }>) => {
  const result = await fetchElements(e.data.req);
  (self as unknown as Worker).postMessage({ id: e.data.id, result });
};
