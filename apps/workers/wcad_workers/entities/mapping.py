"""
Maps DXF entities to wCAD objects, tallying everything that does not map; reads WCAD attributes.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import json
import math
from typing import Any, Final, Iterable, Optional
from wcad_workers.dxf_text import DxfTextDecoder

from .model import DEFAULT_SAGITTA_TOLERANCE, DXF_TYPE_TO_KIND, KNOWN_UNSUPPORTED, MalformedEntity, MappedEntity, MappingReport, UnsupportedEntity
from .geometry import _dedupe_closing, _tessellate_ellipse, _xy, _z, bulge_to_arc, tessellate_arc
from .text import _map_mtext, _map_text
from .blocks import _attribs, _grid, display_properties, expand_minsert


def map_entity(entity: Any, tolerance: float = DEFAULT_SAGITTA_TOLERANCE) -> MappedEntity:
    """
    Translates one ezdxf entity into the storage model.

    Raises UnsupportedEntity or MalformedEntity rather than returning None, so a caller cannot
    accidentally treat "nothing to store" and "something went wrong" as the same outcome — that
    conflation is how silent data loss starts.
    """
    dxf_type = str(entity.dxftype())

    if dxf_type in KNOWN_UNSUPPORTED:
        raise UnsupportedEntity(dxf_type)
    if dxf_type not in DXF_TYPE_TO_KIND:
        raise UnsupportedEntity(dxf_type)

    layer = str(getattr(entity.dxf, "layer", "0") or "0")

    if dxf_type == "POINT":
        p = _xy(entity.dxf.location)
        return MappedEntity("point", layer, [p], z_values=[_z(entity.dxf.location)])

    if dxf_type == "LINE":
        a, b = _xy(entity.dxf.start), _xy(entity.dxf.end)
        return MappedEntity(
            "line", layer, [a, b], z_values=[_z(entity.dxf.start), _z(entity.dxf.end)]
        )

    if dxf_type == "CIRCLE":
        centre = _xy(entity.dxf.center)
        radius = float(entity.dxf.radius)
        coords = tessellate_arc(centre[0], centre[1], radius, 0.0, 2 * math.pi, tolerance)
        return MappedEntity(
            "circle",
            layer,
            coords,
            params={"cx": centre[0], "cy": centre[1], "r": radius},
        )

    if dxf_type == "ARC":
        centre = _xy(entity.dxf.center)
        radius = float(entity.dxf.radius)
        start = math.radians(float(entity.dxf.start_angle))
        end = math.radians(float(entity.dxf.end_angle))
        coords = tessellate_arc(centre[0], centre[1], radius, start, end, tolerance)
        return MappedEntity(
            "arc",
            layer,
            coords,
            params={
                "cx": centre[0],
                "cy": centre[1],
                "r": radius,
                "startAngle": start,
                "endAngle": end,
                "ccw": 1.0,
            },
        )

    if dxf_type == "ELLIPSE":
        # Stored as an arc kind with its own parameters; a full ellipse primitive is future work,
        # and approximating it as a circle would be wrong rather than merely coarse.
        centre = _xy(entity.dxf.center)
        major = _xy(entity.dxf.major_axis)
        ratio = float(getattr(entity.dxf, "ratio", 1.0))
        major_len = math.hypot(major[0], major[1])
        if major_len <= 0:
            raise MalformedEntity("ellipse has zero-length major axis")
        start = float(getattr(entity.dxf, "start_param", 0.0))
        end = float(getattr(entity.dxf, "end_param", 2 * math.pi))
        rotation = math.atan2(major[1], major[0])
        coords = _tessellate_ellipse(centre, major_len, major_len * ratio, rotation, start, end)
        return MappedEntity(
            "arc",
            layer,
            coords,
            params={
                "cx": centre[0],
                "cy": centre[1],
                "r": major_len,
                "ratio": ratio,
                "rotation": rotation,
                "startAngle": start,
                "endAngle": end,
                "ccw": 1.0,
            },
        )

    if dxf_type == "TEXT":
        return _map_text(entity, layer)

    if dxf_type == "MTEXT":
        return _map_mtext(entity, layer)

    if dxf_type == "INSERT":
        p = _xy(entity.dxf.insert)
        return MappedEntity(
            "insert",
            layer,
            [p],
            z_values=[_z(entity.dxf.insert)],
            # Principle P5: the placement, not the exploded geometry. Block definitions are stored
            # once and referenced; resolving them is the block stage's job.
            block_name=str(entity.dxf.name),
            block_ref={
                "rotation": float(getattr(entity.dxf, "rotation", 0.0) or 0.0),
                "xscale": float(getattr(entity.dxf, "xscale", 1.0) or 1.0),
                "yscale": float(getattr(entity.dxf, "yscale", 1.0) or 1.0),
                "zscale": float(getattr(entity.dxf, "zscale", 1.0) or 1.0),
                **display_properties(entity),
                **_grid(entity),
            },
            block_attributes=_attribs(entity),
        )

    if dxf_type in ("SOLID", "3DFACE"):
        pts: list[tuple[float, float]] = []
        for name in ("vtx0", "vtx1", "vtx2", "vtx3"):
            v = getattr(entity.dxf, name, None)
            if v is not None:
                pts.append(_xy(v))
        pts = _dedupe_closing(pts)
        if len(pts) < 3:
            raise MalformedEntity(f"{dxf_type} needs at least 3 distinct vertices, got {len(pts)}")
        return MappedEntity("polygon", layer, pts)

    if dxf_type in ("LWPOLYLINE", "POLYLINE"):
        return _map_polyline(entity, dxf_type, layer, tolerance)

    if dxf_type == "VERTEX":
        return MappedEntity("point", layer, [_xy(entity.dxf.location)])

    raise UnsupportedEntity(dxf_type)


def _map_polyline(entity: Any, dxf_type: str, layer: str, tolerance: float) -> MappedEntity:
    points: list[tuple[float, float]] = []
    bulges: list[float] = []

    if dxf_type == "LWPOLYLINE":
        for item in entity.get_points("xyb"):
            points.append((float(item[0]), float(item[1])))
            bulges.append(float(item[2]) if len(item) > 2 else 0.0)
        closed = bool(getattr(entity, "closed", False) or getattr(entity.dxf, "flags", 0) & 1)
    else:
        for vertex in entity.vertices:
            points.append(_xy(vertex.dxf.location))
            bulges.append(float(getattr(vertex.dxf, "bulge", 0.0) or 0.0))
        closed = bool(getattr(entity, "is_closed", False))

    if len(points) < 2:
        raise MalformedEntity(f"{dxf_type} needs at least 2 vertices, got {len(points)}")

    # Expand bulge segments into arc geometry so curved polylines are not silently straightened.
    expanded: list[tuple[float, float]] = [points[0]]
    span = len(points) if closed else len(points) - 1
    for i in range(span):
        a = points[i]
        b = points[(i + 1) % len(points)]
        bulge = bulges[i] if i < len(bulges) else 0.0
        if bulge:
            try:
                cx, cy, radius, start, end = bulge_to_arc(a, b, bulge)
                arc_points = tessellate_arc(cx, cy, radius, start, end, tolerance)
                if bulge < 0:
                    arc_points.reverse()
                expanded.extend(arc_points[1:])
                continue
            except MalformedEntity:
                # A bad bulge degrades to a straight segment rather than losing the entity.
                pass
        expanded.append(b)

    kind = "polygon" if closed else "polyline"
    if kind == "polygon":
        expanded = _dedupe_closing(expanded)
        if len(expanded) < 3:
            raise MalformedEntity("closed polyline needs at least 3 distinct vertices")

    return MappedEntity(kind, layer, expanded)


def map_entities(
    entities: Iterable[Any],
    report: MappingReport,
    tolerance: float = DEFAULT_SAGITTA_TOLERANCE,
    with_attributes: bool = True,
    text: Optional[DxfTextDecoder] = None,
):
    """
    Maps a stream of entities, tallying everything that does not map. `text` repairs the strings
    ezdxf decoded (DxfTextDecoder.for_file); without it, only unreadable bytes are replaced.

    A generator, deliberately: an import must never materialize 10M entities to count them.
    """
    for entity in entities:
        try:
            mapped = map_entity(entity, tolerance)
        except UnsupportedEntity as exc:
            report.record_unsupported(str(exc))
            continue
        except MalformedEntity as exc:
            report.record_failure(
                str(entity.dxftype()), str(exc), getattr(entity.dxf, "handle", None)
            )
            continue
        except Exception as exc:  # noqa: BLE001 - one bad entity must not abort a 10M-entity import
            report.record_failure(
                str(getattr(entity, "dxftype", lambda: "UNKNOWN")()),
                f"{type(exc).__name__}: {exc}",
                getattr(getattr(entity, "dxf", None), "handle", None),
            )
            continue

        try:
            attributes = read_attributes(entity) if with_attributes else None
        except ValueError:
            attributes = None
            report.attribute_errors += 1
        if attributes:
            report.with_attributes += 1
            # The importer's own keys (text, block placement) win over a same-named attribute.
            mapped.metadata = {**attributes, **(mapped.metadata or {})}

        if fix_strings(mapped, text or _PLAIN):
            report.unreadable_texts += 1
        if mapped.formatting_dropped:
            report.text_formatting_dropped += 1
        report.record_mapped()
        if mapped.kind == "insert" and mapped.block_ref and "grid" in mapped.block_ref:
            copies = list(expand_minsert(mapped))
            report.minserts += 1
            report.minsert_extra += len(copies) - 1
            yield from copies
        else:
            yield mapped


_PLAIN = DxfTextDecoder()


def fix_strings(mapped: MappedEntity, decoder: DxfTextDecoder) -> bool:
    """Repairs every string of a mapped entity in place; True when some could not be read."""
    bad = False
    for name in ("layer", "text", "block_name", "metadata", "block_ref", "block_attributes"):
        value = getattr(mapped, name)
        if value is None:
            continue
        fixed, b = decoder.fix_value(value)
        if fixed is not value:
            setattr(mapped, name, fixed)
        bad = bad or b
    return bad


# Attributes travel in each entity's extended data (XDATA) under this registered application
# name: group 1000 strings that, concatenated, are one JSON object. DXF limits a 1000 string to
# 255 bytes, hence the chunks. Other applications' XDATA is left alone.
ATTRIBUTE_APPID: Final[str] = "WCAD"


def read_attributes(entity: Any) -> Optional[dict[str, Any]]:
    """
    The entity's WCAD attributes as a dict, None when it has none. Raises ValueError when the
    extended data is present but is not a JSON object.
    """
    has_xdata = getattr(entity, "has_xdata", None)
    if has_xdata is None or not has_xdata(ATTRIBUTE_APPID):
        return None
    tags = entity.get_xdata(ATTRIBUTE_APPID)
    text = "".join(str(t.value) for t in tags if t.code == 1000)
    if not text:
        return None
    try:
        value = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"WCAD attributes are not valid JSON: {exc}") from None
    if not isinstance(value, dict):
        raise ValueError("WCAD attributes must be a JSON object")
    return value
