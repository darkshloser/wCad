"""
TEXT and MTEXT (knowledge/text-spec.md §3).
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
from typing import Any

from .model import MappedEntity
from .geometry import _xy, _z


# ------------------------------------------------------------------------------------ text

# DXF TEXT horizontal justification: 0 left, 1 center, 2 right, 3 aligned, 4 middle, 5 fit.
# Aligned and fit stretch the text between two points; shown left-aligned at the first point.
_TEXT_HALIGN = {0: 0, 1: 1, 2: 2, 3: 0, 4: 1, 5: 0}


def _map_text(entity: Any, layer: str) -> MappedEntity:
    """TEXT (text spec §3): content, height, rotation, width factor and alignment."""
    dxf = entity.dxf
    raw_h = int(getattr(dxf, "halign", 0) or 0)
    raw_v = int(getattr(dxf, "valign", 0) or 0)
    halign = _TEXT_HALIGN.get(raw_h, 0)
    valign = 2 if raw_h == 4 else raw_v if 0 <= raw_v <= 3 else 0
    # Any justification other than left/baseline places the text by its alignment point.
    uses_align = (raw_h, raw_v) != (0, 0) and raw_h not in (3, 5)
    anchor_raw = getattr(dxf, "align_point", None) if uses_align else None
    if anchor_raw is None:
        anchor_raw = getattr(dxf, "insert", None)
    content = str(getattr(dxf, "text", "") or "")
    height = float(getattr(dxf, "height", 0.0) or 0.0)
    return MappedEntity(
        "text",
        layer,
        [_xy(anchor_raw)],
        params={
            "height": height if height > 0 else 1.0,
            "rotation": float(getattr(dxf, "rotation", 0.0) or 0.0),
            "widthFactor": float(getattr(dxf, "width", 1.0) or 1.0),
            "halign": float(halign),
            "valign": float(valign),
        },
        z_values=[_z(anchor_raw)],
        text=content,
    )


def _map_mtext(entity: Any, layer: str) -> MappedEntity:
    """MTEXT (text spec §1, §3): words and line breaks kept, formatting codes dropped."""
    dxf = entity.dxf
    raw = str(getattr(entity, "text", None) or getattr(dxf, "text", "") or "")
    try:
        plain = entity.plain_text(split=False)
    except Exception:  # noqa: BLE001 - fall back to the raw content rather than losing the text
        plain = raw
    plain = str(plain).replace("\r\n", "\n")
    # Formatting = anything beyond plain words and paragraph breaks (\P).
    formatting = bool(re.search(r"\\[^P]|[{}]", raw))
    attachment = int(getattr(dxf, "attachment_point", 1) or 1)
    attachment = attachment if 1 <= attachment <= 9 else 1
    halign = (attachment - 1) % 3
    valign = 3 if attachment <= 3 else 2 if attachment <= 6 else 1
    rotation = float(getattr(dxf, "rotation", 0.0) or 0.0)
    direction = getattr(dxf, "text_direction", None)
    if direction is not None and dxf.hasattr("text_direction"):
        rotation = math.degrees(math.atan2(float(direction[1]), float(direction[0])))
    height = float(getattr(dxf, "char_height", 0.0) or 0.0)
    anchor = getattr(dxf, "insert", None)
    return MappedEntity(
        "text",
        layer,
        [_xy(anchor)],
        params={
            "height": height if height > 0 else 1.0,
            "rotation": rotation,
            "widthFactor": 1.0,
            "halign": float(halign),
            "valign": float(valign),
        },
        z_values=[_z(anchor)],
        text=plain,
        formatting_dropped=formatting,
    )
