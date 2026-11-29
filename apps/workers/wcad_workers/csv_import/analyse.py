"""
csv-analyse: a full pass that writes nothing (counts, extent, first invalid rows, error report).
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import csv
import math
from typing import Any, Callable, Optional

from .values import ERRORS_SHOWN, PROGRESS_EVERY, iter_lines
from .rows import CsvProblem, Duplicates, PointReader, _header_skip


# ------------------------------------------------------------------------------------ analyse


def analyse_csv(
    path: str,
    options: dict[str, Any],
    source_crs: str,
    target_crs: str,
    error_report: Optional[str] = None,
    on_progress: Optional[Callable[[int], None]] = None,
) -> dict[str, Any]:
    """The validation summary (spec §8.1 step 4); writes the full error report when given a path."""
    reader = PointReader(options, source_crs, target_crs)
    dups = Duplicates(float(options.get("tolerance", 0.001)))
    valid = invalid = 0
    errors: list[dict[str, Any]] = []
    extent = [math.inf, math.inf, -math.inf, -math.inf]
    out = open(error_report, "w", encoding="utf-8-sig", newline="") if error_report else None
    writer = csv.writer(out) if out else None
    if writer:
        writer.writerow(["Row", "Problem", "Reason", "Line"])
    try:
        for n, (line_no, line, done) in enumerate(_header_skip(iter_lines(path, options["encoding"]), options.get("header", True))):
            if on_progress and n % PROGRESS_EVERY == 0:
                on_progress(done)
            r = reader.read(line_no, line)
            if r is None:
                continue
            if isinstance(r, CsvProblem):
                invalid += 1
                if len(errors) < ERRORS_SHOWN:
                    errors.append({"row": r.row, "reason": r.reason, "line": r.line[:200]})
                if writer:
                    writer.writerow([r.row, "invalid", r.reason, r.line])
                continue
            valid += 1
            first = dups.add(r.x, r.y, r.row)
            if first is not None and writer:
                writer.writerow([r.row, "duplicate", f"same position as row {first}", line])
            extent = [min(extent[0], r.x), min(extent[1], r.y), max(extent[2], r.x), max(extent[3], r.y)]
    finally:
        if out:
            out.close()

    mode = options.get("duplicates", "keep-all")
    in_groups = len(dups.groups_first)
    will_import = valid if mode == "keep-all" else valid - dups.count if mode == "keep-first" else valid - dups.count - in_groups
    has_points = valid > 0
    return {
        "format": "csv",
        "objects": will_import,
        "records": reader.rows,
        "valid": valid,
        "invalid": invalid,
        "duplicates": dups.count,
        "duplicateGroups": in_groups,
        "willImport": will_import,
        "skippedEmpty": reader.skipped_empty,
        "errors": errors,
        "errorsTruncated": invalid > len(errors),
        "extent": extent if has_points else None,
        "sourceExtent": reader.source_extent if has_points else None,
        "outsideArea": outside_area(reader.source_extent, source_crs) if has_points else False,
        "sourceCrs": source_crs,
        "targetCrs": target_crs,
        "layer": options.get("layer"),
    }


def outside_area(extent: list[float], crs: str) -> bool:
    """True when the points' extent reaches outside the source CRS's area of use (a warning)."""
    try:
        from pyproj import CRS, Transformer

        # The EPSG database, not the registry's proj string: only the former knows the area of use.
        c = CRS.from_user_input(crs)
        area = c.area_of_use
        if area is None:
            return False
        to_geo = Transformer.from_crs(c, "EPSG:4326", always_xy=True)
        for x in (extent[0], extent[2]):
            for y in (extent[1], extent[3]):
                lon, lat = to_geo.transform(x, y)
                if not (math.isfinite(lon) and math.isfinite(lat)):
                    return True
                if not (area.west - 0.5 <= lon <= area.east + 0.5 and area.south - 0.5 <= lat <= area.north + 0.5):
                    return True
        return False
    except Exception:  # noqa: BLE001 - only a warning
        return False
