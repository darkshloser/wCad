"""
Geometry helpers for the DXF mapping: points, arcs (with the sagitta rule), bulges, ellipses.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import math
from typing import Any

from .. import native
from .model import DEFAULT_SAGITTA_TOLERANCE, MAX_ARC_SEGMENTS, MalformedEntity


def _xy(point: Any) -> tuple[float, float]:
    """Extracts (x, y) from an ezdxf point-like value without importing ezdxf."""
    try:
        return (float(point[0]), float(point[1]))
    except (TypeError, IndexError, ValueError) as exc:
        raise MalformedEntity(f"unreadable point: {point!r}") from exc


def _z(point: Any) -> float:
    try:
        return float(point[2])
    except (TypeError, IndexError, ValueError):
        return 0.0


def tessellate_arc(
    cx: float,
    cy: float,
    radius: float,
    start_angle: float,
    end_angle: float,
    tolerance: float = DEFAULT_SAGITTA_TOLERANCE,
) -> list[tuple[float, float]]:
    """
    Samples an arc densely enough that the sagitta error stays under `tolerance`.

    Endpoints are produced from the angles exactly, not interpolated, so a tessellated arc always
    starts and ends where its parametric definition says it does. Runs in Rust when the checked
    module is available (native.py), with the same result as tessellate_arc_py.
    """
    if not (radius > 0):
        raise MalformedEntity(f"arc radius must be positive, got {radius}")
    mod = native.rust()
    if mod is not None and native.mode() != "check":
        return mod.tessellate_arc(cx, cy, radius, start_angle, end_angle, tolerance, MAX_ARC_SEGMENTS)
    return tessellate_arc_py(cx, cy, radius, start_angle, end_angle, tolerance)


def tessellate_arc_py(
    cx: float,
    cy: float,
    radius: float,
    start_angle: float,
    end_angle: float,
    tolerance: float = DEFAULT_SAGITTA_TOLERANCE,
) -> list[tuple[float, float]]:
    """The reference implementation of tessellate_arc (the Rust module must match it)."""
    if not (radius > 0):
        raise MalformedEntity(f"arc radius must be positive, got {radius}")

    sweep = end_angle - start_angle
    while sweep <= 0:
        sweep += 2 * math.pi

    if tolerance <= 0 or tolerance >= radius:
        segments = 8
    else:
        # Largest angular step whose sagitta stays within tolerance.
        max_step = 2 * math.acos(max(-1.0, min(1.0, 1 - tolerance / radius)))
        segments = 8 if max_step <= 0 else max(2, math.ceil(sweep / max_step))
    segments = min(segments, MAX_ARC_SEGMENTS)

    points = [
        (cx + radius * math.cos(start_angle + sweep * i / segments),
         cy + radius * math.sin(start_angle + sweep * i / segments))
        for i in range(segments + 1)
    ]
    return points


def bulge_to_arc(
    p1: tuple[float, float], p2: tuple[float, float], bulge: float
) -> tuple[float, float, float, float, float]:
    """
    Converts a DXF bulge segment to (cx, cy, radius, start_angle, end_angle).

    Bulge is the tangent of a quarter of the included angle — the DXF format's compact way of
    storing an arc inside a polyline. Mirrors geo-core/arc/bulge.ts.
    """
    if bulge == 0:
        raise MalformedEntity("bulge of zero is a straight segment, not an arc")

    chord_x, chord_y = p2[0] - p1[0], p2[1] - p1[1]
    chord = math.hypot(chord_x, chord_y)
    if chord == 0:
        raise MalformedEntity("bulge segment has zero-length chord")

    included = 4 * math.atan(abs(bulge))
    radius = chord / (2 * math.sin(included / 2))
    # Distance from chord midpoint to centre, signed by bulge direction.
    apothem = radius * math.cos(included / 2)
    mid_x, mid_y = (p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2
    nx, ny = -chord_y / chord, chord_x / chord
    sign = 1.0 if bulge > 0 else -1.0
    cx, cy = mid_x - sign * apothem * nx, mid_y - sign * apothem * ny

    start = math.atan2(p1[1] - cy, p1[0] - cx)
    end = math.atan2(p2[1] - cy, p2[0] - cx)
    return (cx, cy, radius, start, end)


def _dedupe_closing(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Drops a repeated final vertex; ring closure is applied once, by the writer."""
    out = list(points)
    while len(out) > 1 and out[0] == out[-1]:
        out.pop()
    return out


def _tessellate_ellipse(
    centre: tuple[float, float],
    major: float,
    minor: float,
    rotation: float,
    start: float,
    end: float,
    segments: int = 64,
) -> list[tuple[float, float]]:
    sweep = end - start
    while sweep <= 0:
        sweep += 2 * math.pi
    cos_r, sin_r = math.cos(rotation), math.sin(rotation)
    points = []
    for i in range(segments + 1):
        t = start + sweep * i / segments
        x, y = major * math.cos(t), minor * math.sin(t)
        points.append((centre[0] + x * cos_r - y * sin_r, centre[1] + x * sin_r + y * cos_r))
    return points
