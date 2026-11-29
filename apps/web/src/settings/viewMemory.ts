// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { ViewState } from '../map/engine.ts';
import { parseSavedView, savedViewKey } from '../map/rules/viewFit.ts';

/** Where this browser last left a project (selection spec §4.3). */
export function loadView(projectId: string): ViewState | null {
  try {
    return parseSavedView(browserStorage()?.getItem(savedViewKey(projectId)) ?? null);
  } catch {
    return null;
  }
}
export function saveView(projectId: string, view: ViewState): void {
  try {
    browserStorage()?.setItem(savedViewKey(projectId), JSON.stringify(view));
  } catch {
    // Storage full or blocked: the next visit fits the data instead.
  }
}

/** localStorage, or undefined where merely touching it throws (some privacy modes). */
export function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}
