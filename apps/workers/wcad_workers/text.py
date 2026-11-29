"""
Text footprint (knowledge/text-spec.md §2), the same rule as packages/store-contract/src/text.ts.
Both run packages/store-contract/test-data/text_cases.json, so the importer stores the box the browser selects by.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

import math
import re
from typing import Mapping

CHAR_WIDTH = 0.6
LINE_SPACING = 1.4
HALIGN = ("left", "center", "right")
VALIGN = ("baseline", "bottom", "middle", "top")


def text_params(params: Mapping[str, float] | None) -> dict[str, float]:
    """Height, rotation (degrees), width factor and alignments, with the browser's defaults."""
    p = dict(params or {})

    def num(key: str, default: float) -> float:
        v = p.get(key)
        return float(v) if isinstance(v, (int, float)) and math.isfinite(v) else default

    height = num("height", 1.0)
    width = num("widthFactor", 1.0)
    halign = int(num("halign", 0))
    valign = int(num("valign", 0))
    return {
        "height": height if height > 0 else 1.0,
        "rotation": num("rotation", 0.0),
        "widthFactor": width if width > 0 else 1.0,
        "halign": halign if 0 <= halign < len(HALIGN) else 0,
        "valign": valign if 0 <= valign < len(VALIGN) else 0,
    }


def text_lines(content: str) -> list[str]:
    return re.split(r"\r\n|\n|\r", content)


def text_corners(anchor: tuple[float, float], content: str, params: Mapping[str, float]) -> list[tuple[float, float]]:
    lines = text_lines(content)
    longest = max([0] + [len(line) for line in lines])
    h = params["height"]
    w = CHAR_WIDTH * h * params["widthFactor"] * longest
    total = h * (1 + LINE_SPACING * (len(lines) - 1))
    x0 = -w / 2 if params["halign"] == 1 else -w if params["halign"] == 2 else 0.0
    valign = params["valign"]
    if valign == 3:
        y0, y1 = -total, 0.0
    elif valign == 2:
        y0, y1 = -total / 2, total / 2
    elif valign == 1:
        y0, y1 = 0.0, total
    else:
        y0, y1 = h - total, h
    t = math.radians(params["rotation"])
    cos, sin = math.cos(t), math.sin(t)
    local = [(x0, y0), (x0 + w, y0), (x0 + w, y1), (x0, y1)]
    return [(anchor[0] + x * cos - y * sin, anchor[1] + x * sin + y * cos) for x, y in local]


def text_bbox(anchor: tuple[float, float], content: str, params: Mapping[str, float]) -> tuple[float, float, float, float]:
    c = text_corners(anchor, content, params)
    xs = [p[0] for p in c]
    ys = [p[1] for p in c]
    return (min(xs), min(ys), max(xs), max(ys))
