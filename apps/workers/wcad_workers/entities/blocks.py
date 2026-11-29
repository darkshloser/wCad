"""
Block references: display properties, MINSERT grids, ATTRIB values (block-management spec §2.2, §3).
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import math
from typing import Any, Optional

from .model import MappedEntity
from .geometry import _xy, _z


# ------------------------------------------------------------------------------------ blocks

def display_properties(entity: Any) -> dict[str, Any]:
    """
    Colour, line type and lineweight as in the file (block-management spec §1): colour index (0 =
    BYBLOCK, 256 = BYLAYER) or true colour, line type name (BYLAYER, BYBLOCK or a name), lineweight
    (-1 BYLAYER, -2 BYBLOCK, -3 default, else hundredths of a mm). Stored now, drawn later.
    """
    dxf = entity.dxf
    out: dict[str, Any] = {}
    color = getattr(dxf, "color", None)
    out["color"] = int(color) if color is not None else 256
    has = getattr(dxf, "hasattr", None)
    if has is not None and has("true_color"):
        out["trueColor"] = int(dxf.true_color)
    out["linetype"] = str(getattr(dxf, "linetype", "BYLAYER") or "BYLAYER")
    lw = getattr(dxf, "lineweight", None)
    out["lineweight"] = int(lw) if lw is not None else -1
    return out


def _grid(entity: Any) -> dict[str, Any]:
    """MINSERT: rows × columns of copies (expanded at import, spec §3)."""
    dxf = entity.dxf
    rows = int(getattr(dxf, "row_count", 1) or 1)
    cols = int(getattr(dxf, "column_count", 1) or 1)
    if rows <= 1 and cols <= 1:
        return {}
    return {
        "grid": {
            "rows": rows,
            "columns": cols,
            "rowSpacing": float(getattr(dxf, "row_spacing", 0.0) or 0.0),
            "columnSpacing": float(getattr(dxf, "column_spacing", 0.0) or 0.0),
        }
    }


def _attribs(entity: Any) -> Optional[list[dict[str, Any]]]:
    """A reference's ATTRIB values with their text placement (spec §2.2). None when it has none."""
    out: list[dict[str, Any]] = []
    for a in getattr(entity, "attribs", None) or []:
        try:
            dxf = a.dxf
            pos = getattr(dxf, "insert", None)
            out.append(
                {
                    "tag": str(getattr(dxf, "tag", "")),
                    "value": str(getattr(dxf, "text", "") or ""),
                    "position": [*_xy(pos), _z(pos)] if pos is not None else None,
                    "height": float(getattr(dxf, "height", 0.0) or 0.0),
                    "rotation": float(getattr(dxf, "rotation", 0.0) or 0.0),
                    "invisible": bool(int(getattr(dxf, "flags", 0) or 0) & 1),
                }
            )
        except Exception:  # noqa: BLE001 - one unreadable attribute must not lose the reference
            continue
    return out or None


def expand_minsert(m: MappedEntity):
    """
    A MINSERT's copies (spec §3): rows × columns references, spaced in the reference's rotated frame,
    each with the same attribute values and its row and column.
    """
    ref = dict(m.block_ref or {})
    grid = ref.pop("grid")
    theta = math.radians(float(ref.get("rotation", 0.0)))
    cos, sin = math.cos(theta), math.sin(theta)
    x0, y0 = m.coords[0]
    for r in range(int(grid["rows"])):
        for c in range(int(grid["columns"])):
            dx = c * float(grid["columnSpacing"])
            dy = r * float(grid["rowSpacing"])
            point = (x0 + dx * cos - dy * sin, y0 + dx * sin + dy * cos)
            yield MappedEntity(
                "insert",
                m.layer,
                [point],
                z_values=m.z_values,
                metadata=m.metadata,
                block_name=m.block_name,
                block_ref={**ref, "minsert": {"row": r, "column": c}},
                block_attributes=m.block_attributes,
            )
