"""
Coordinate transformation for imports into a project (knowledge/import-into-project-spec.md §3).

The file's coordinate system is chosen by the user (DXF does not record it); everything is
transformed into the project's with PROJ, at full float64.

- Points, vertices and text anchors: transformed directly.
- Circles, arcs and ellipse arcs: the centre is transformed, the radius scaled by the local scale
  factor and the angles rotated by the local grid convergence — they stay exact curves. If that
  differs from the truly transformed curve by more than CURVE_TOLERANCE at any of 8 test points,
  the curve becomes a polyline of transformed vertices instead, and the report counts it.
- Block insertions: the insertion point is transformed; rotation and scale follow the local
  convergence and scale factor. Block definitions stay in their own units.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Final, Optional

from .crs import CRS_DEFINITIONS
from .entities import DEFAULT_SAGITTA_TOLERANCE, MappedEntity, tessellate_arc

# Largest allowed difference between the curve kept as a curve and the truly transformed one,
# in target CRS units (metres for every projected CRS in the registry): 1 mm.
CURVE_TOLERANCE: Final[float] = 0.001


def _crs(code: str):
    from pyproj import CRS

    definition = CRS_DEFINITIONS.get(code)
    # The shared registry first, so client, tiles and importer agree by construction; any other
    # EPSG code through PROJ's own database.
    return CRS.from_proj4(definition) if definition else CRS.from_user_input(code)


@dataclass
class Reprojector:
    """Transforms mapped entities from `source` to `target`. `curves_as_polylines` counts fallbacks."""

    source: str
    target: str
    curves_as_polylines: int = 0

    def __post_init__(self) -> None:
        from pyproj import Transformer

        self._t = Transformer.from_crs(_crs(self.source), _crs(self.target), always_xy=True)

    def point(self, x: float, y: float) -> tuple[float, float]:
        tx, ty = self._t.transform(x, y)
        if not (math.isfinite(tx) and math.isfinite(ty)):
            raise ValueError(f"({x}, {y}) cannot be transformed from {self.source} to {self.target}")
        return (float(tx), float(ty))

    def points(self, coords: list[tuple[float, float]]) -> list[tuple[float, float]]:
        if not coords:
            return coords
        xs, ys = self._t.transform([c[0] for c in coords], [c[1] for c in coords])
        out = [(float(x), float(y)) for x, y in zip(xs, ys)]
        if not all(math.isfinite(x) and math.isfinite(y) for x, y in out):
            raise ValueError(f"coordinates cannot be transformed from {self.source} to {self.target}")
        return out

    def local_frame(self, x: float, y: float, step: float) -> tuple[tuple[float, float], float, float]:
        """Transformed point, scale factor and convergence (radians) around (x, y)."""
        c = self.point(x, y)
        ex = self.point(x + step, y)
        ey = self.point(x, y + step)
        ux, uy = (ex[0] - c[0]) / step, (ex[1] - c[1]) / step
        vx, vy = (ey[0] - c[0]) / step, (ey[1] - c[1]) / step
        scale = (math.hypot(ux, uy) + math.hypot(vx, vy)) / 2
        rotation = math.atan2(uy, ux)
        return c, scale, rotation

    def entity(self, m: MappedEntity) -> MappedEntity:
        """The entity in the target CRS (a new object; `m` is not changed)."""
        if m.kind in ("circle", "arc") and m.params and all(k in m.params for k in ("cx", "cy", "r")):
            return self._curve(m)
        coords = self.points(m.coords)
        metadata = m.metadata
        block_ref = m.block_ref
        block_attributes = m.block_attributes
        if m.kind == "insert" and block_ref is not None:
            _, scale, rotation = self.local_frame(m.coords[0][0], m.coords[0][1], 1.0)
            block_ref = {
                **block_ref,
                "xscale": float(block_ref.get("xscale", 1.0)) * scale,
                "yscale": float(block_ref.get("yscale", 1.0)) * scale,
                "rotation": float(block_ref.get("rotation", 0.0)) + math.degrees(rotation),
            }
            # ATTRIB text positions are in the file's coordinates: they move with the reference.
            if block_attributes:
                moved = []
                for a in block_attributes:
                    pos = a.get("position")
                    if pos:
                        x, y = self.point(float(pos[0]), float(pos[1]))
                        a = {**a, "position": [x, y, pos[2] if len(pos) > 2 else 0.0]}
                    moved.append(a)
                block_attributes = moved
        params = m.params
        if m.kind == "text" and params:
            # Text spec §3: the anchor moves; the height follows the local scale and the rotation
            # the local grid convergence, as for an arc.
            _, scale, rotation = self.local_frame(m.coords[0][0], m.coords[0][1], max(float(params.get("height", 1.0)), 1e-6))
            params = {
                **params,
                "height": float(params.get("height", 1.0)) * scale,
                "rotation": float(params.get("rotation", 0.0)) + math.degrees(rotation),
            }
        return MappedEntity(
            m.kind,
            m.layer,
            coords,
            params=params,
            z_values=m.z_values,
            metadata=metadata,
            text=m.text,
            formatting_dropped=m.formatting_dropped,
            block_name=m.block_name,
            block_ref=block_ref,
            block_attributes=block_attributes,
        )

    def _curve(self, m: MappedEntity) -> MappedEntity:
        p = m.params or {}
        cx, cy, r = float(p["cx"]), float(p["cy"]), float(p["r"])
        ratio = float(p.get("ratio", 1.0))
        rot = float(p.get("rotation", 0.0))
        full = m.kind == "circle"
        start = 0.0 if full else float(p.get("startAngle", 0.0))
        end = 2 * math.pi if full else float(p.get("endAngle", 2 * math.pi))

        c, scale, conv = self.local_frame(cx, cy, max(r, 1e-6))
        new = {**p, "cx": c[0], "cy": c[1], "r": r * scale}
        if "rotation" in p or ratio != 1.0:
            new["rotation"] = rot + conv
        elif not full:
            new["startAngle"] = start + conv
            new["endAngle"] = end + conv

        # Compare the kept curve with the truly transformed one at 8 points around it.
        worst = 0.0
        for i in range(8):
            t = start + (end - start) * i / 7 if not full else 2 * math.pi * i / 8
            sx, sy = _on_curve(cx, cy, r, ratio, rot, t)
            truth = self.point(sx, sy)
            kept = _on_curve(c[0], c[1], r * scale, ratio, rot + conv, t) if ("rotation" in p or ratio != 1.0) else (
                c[0] + r * scale * math.cos(t + conv),
                c[1] + r * scale * math.sin(t + conv),
            )
            worst = max(worst, math.hypot(truth[0] - kept[0], truth[1] - kept[1]))

        if worst <= CURVE_TOLERANCE:
            if ratio != 1.0 or "rotation" in p:
                coords = self.points(m.coords)  # ellipse outline: transform its vertices
            elif full:
                coords = tessellate_arc(c[0], c[1], r * scale, 0.0, 2 * math.pi, DEFAULT_SAGITTA_TOLERANCE)
            else:
                coords = tessellate_arc(c[0], c[1], r * scale, start + conv, end + conv, DEFAULT_SAGITTA_TOLERANCE)
            return MappedEntity(m.kind, m.layer, coords, params=new, z_values=None, metadata=m.metadata)

        self.curves_as_polylines += 1
        return MappedEntity("polyline", m.layer, self.points(m.coords), params=None, z_values=None, metadata=m.metadata)


def _on_curve(cx: float, cy: float, r: float, ratio: float, rotation: float, t: float) -> tuple[float, float]:
    """Point at parameter t on a (possibly elliptical, rotated) curve."""
    x, y = r * math.cos(t), r * ratio * math.sin(t)
    cos_r, sin_r = math.cos(rotation), math.sin(rotation)
    return (cx + x * cos_r - y * sin_r, cy + x * sin_r + y * cos_r)


def make_reprojector(source: Optional[str], target: Optional[str]) -> Optional[Reprojector]:
    """None when no transformation is needed: coordinates are then kept bit-exactly (G2)."""
    if not source or not target or source == target:
        return None
    return Reprojector(source, target)
