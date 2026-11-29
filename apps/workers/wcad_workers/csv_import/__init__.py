"""
CSV / TXT point import (knowledge/import-into-project-spec.md §8). A package: values, rows,
analyse, importing, jobs.

The browser shows a live preview of the first rows and proposes the options (separator,
encoding, column roles, ...). Everything that is decided about the WHOLE file happens here, with
exactly those options:

  csv-analyse  a full pass that writes nothing: valid / invalid / duplicate counts, extent, the
               first invalid rows with reasons, and the full error report next to the upload.
  csv-import   the same pass, writing every point that passed (and that the duplicate rule
               keeps) into the project, like a DXF import: import_id, batches, cancel, undo.

The value and line rules (parse_number, parse_angle, split_line) are shared with the browser's
preview by test cases in packages/store-contract/test-data/csv_cases.json; change both or neither.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

from .values import ENCODINGS, ERRORS_SHOWN, READ_CHUNK, PROGRESS_EVERY, BATCH_SIZE, parse_number, parse_angle, split_line, iter_lines
from .rows import CsvPoint, CsvProblem, unique_names, PointReader, Duplicates
from .analyse import analyse_csv, outside_area
from .importing import iter_import_points, import_csv_points
from .jobs import error_report_path, run_csv_analyse_job, run_csv_import_job

__all__ = [
    "ENCODINGS",
    "ERRORS_SHOWN",
    "READ_CHUNK",
    "PROGRESS_EVERY",
    "BATCH_SIZE",
    "parse_number",
    "parse_angle",
    "split_line",
    "iter_lines",
    "CsvPoint",
    "CsvProblem",
    "unique_names",
    "PointReader",
    "Duplicates",
    "analyse_csv",
    "outside_area",
    "iter_import_points",
    "import_csv_points",
    "error_report_path",
    "run_csv_analyse_job",
    "run_csv_import_job",
]
