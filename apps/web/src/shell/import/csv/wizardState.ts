// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { CsvAnalysis } from '../../../data/api.ts';
import type { UploadProgress } from '../../../data/upload.ts';
import type { CsvEncoding } from '../../../import/csv.ts';

/** State shared by the CSV wizard and its steps (import spec §8.1). */

export type Upload =
  | { state: 'uploading'; progress: UploadProgress | null; started: number }
  | { state: 'done'; importId: string }
  | { state: 'failed'; error: string };

export type Check = { state: 'idle' } | { state: 'running'; done: number; total: number } | { state: 'done'; analysis: CsvAnalysis; key: string } | { state: 'failed'; error: string };

export interface Parsing {
  encoding: CsvEncoding;
  delimiter: string;
  qualifier: '"' | "'" | '';
  decimal: '.' | ',';
  header: boolean;
  skipEmpty: boolean;
}
