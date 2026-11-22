// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * The project registry moved to @wcad/store-postgis so the API and the tile service derive the
 * SAME tile scheme for a project (the API needs it to mark tiles dirty after an edit).
 */
export * from '@wcad/store-postgis';
