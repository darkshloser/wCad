"""
From lines to points: the reader with its row checks, duplicates, unique column names.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Iterator, Optional

from .values import parse_angle, parse_number, split_line


# ------------------------------------------------------------------------------------ rows


@dataclass
class CsvPoint:
    row: int
    x: float
    y: float
    z: Optional[float]
    attributes: dict[str, str]


@dataclass
class CsvProblem:
    row: int
    reason: str
    line: str


def unique_names(names: list[str]) -> list[str]:
    """Attribute names, made unique: a repeated column name gets " (2)", " (3)", …"""
    seen: dict[str, int] = {}
    out = []
    for n in names:
        k = n.casefold()
        seen[k] = seen.get(k, 0) + 1
        out.append(n if seen[k] == 1 else f"{n} ({seen[k]})")
    return out


@dataclass
class PointReader:
    """Turns lines into points or problems, with the options of the import."""

    options: dict[str, Any]
    source_crs: str
    target_crs: str
    rows: int = 0
    skipped_empty: int = 0
    source_extent: list[float] = field(default_factory=lambda: [math.inf, math.inf, -math.inf, -math.inf])

    def __post_init__(self) -> None:
        from ..reproject import _crs, make_reprojector

        o = self.options
        roles = list(o["columns"])
        self.ix, self.iy = roles.index("x"), roles.index("y")
        self.iz = roles.index("z") if "z" in roles else None
        names = unique_names([str(n) for n in o["names"]])
        self.attrs = [(i, names[i]) for i, r in enumerate(roles) if r in ("id", "description", "attribute")]
        self.decimal = o.get("decimal", ".")
        self.geographic = bool(_crs(self.source_crs).is_geographic)
        self.dms = bool(o.get("dms")) and self.geographic
        self.reprojector = make_reprojector(self.source_crs, self.target_crs)

    def _coord(self, text: str, axis: str) -> Optional[float]:
        return parse_angle(text, axis, self.decimal) if self.dms else parse_number(text, self.decimal)

    def read(self, line_no: int, line: str) -> Optional[CsvPoint | CsvProblem]:
        """None for a line that is not a data record (empty and skipped)."""
        o = self.options
        if not line.strip():
            if o.get("skipEmpty", True):
                self.skipped_empty += 1
                return None
            self.rows += 1
            return CsvProblem(line_no, "empty row", line)
        f = split_line(line, o["delimiter"], o.get("qualifier", '"'))
        if o.get("skipEmpty", True) and not any(v.strip() for v in f):
            self.skipped_empty += 1
            return None
        self.rows += 1
        axes = ("Longitude", "Latitude") if self.geographic else ("X", "Y")
        coords = []
        for idx, axis, label in ((self.ix, "x", axes[0]), (self.iy, "y", axes[1])):
            if idx >= len(f) or f[idx].strip() == "":
                return CsvProblem(line_no, f"{label} is missing", line)
            v = self._coord(f[idx], axis)
            if v is None:
                return CsvProblem(line_no, f"{label} is not a number: {f[idx][:40]!r}", line)
            coords.append(v)
        x, y = coords
        if self.geographic and not (-180 <= x <= 180 and -90 <= y <= 90):
            return CsvProblem(line_no, "longitude must be within ±180 and latitude within ±90", line)
        z = None
        if self.iz is not None and self.iz < len(f) and f[self.iz].strip():
            z = parse_number(f[self.iz], self.decimal)
            if z is None:
                return CsvProblem(line_no, f"Z is not a number: {f[self.iz][:40]!r}", line)
        e = self.source_extent
        e[0], e[1], e[2], e[3] = min(e[0], x), min(e[1], y), max(e[2], x), max(e[3], y)
        if self.reprojector is not None:
            try:
                x, y = self.reprojector.point(x, y)
            except Exception:  # noqa: BLE001 - PROJ errors vary by version
                return CsvProblem(line_no, f"cannot be transformed into {self.target_crs}", line)
        attrs = {name: f[i].strip() for i, name in self.attrs if i < len(f) and f[i].strip()}
        return CsvPoint(line_no, x, y, z, attrs)


class Duplicates:
    """Points within `tolerance` of an earlier point (grid of cells one tolerance wide)."""

    def __init__(self, tolerance: float) -> None:
        self.t = tolerance
        self.cells: dict[tuple[int, int], list[tuple[float, float, int]]] = {}
        self.groups_first: set[int] = set()
        self.count = 0

    def add(self, x: float, y: float, row: int) -> Optional[int]:
        """The row this point duplicates, or None (then it is remembered)."""
        cx, cy = math.floor(x / self.t), math.floor(y / self.t)
        t2 = self.t * self.t
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for px, py, prow in self.cells.get((cx + dx, cy + dy), ()):
                    if (px - x) ** 2 + (py - y) ** 2 <= t2:
                        self.count += 1
                        self.groups_first.add(prow)
                        return prow
        self.cells.setdefault((cx, cy), []).append((x, y, row))
        return None


def _header_skip(lines: Iterator[tuple[int, str, int]], header: bool) -> Iterator[tuple[int, str, int]]:
    """Drops the header: the first non-empty line, when the file has one."""
    pending_header = header
    for item in lines:
        if pending_header and item[1].strip():
            pending_header = False
            continue
        yield item
