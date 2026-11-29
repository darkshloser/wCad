"""
Quick scan of an uploaded DXF before it is imported (knowledge/import-into-project-spec.md §1.1
step 2): object counts by type and layer, which types will not be imported, the file's extent and
its attribute fields.

Deliberately NOT ezdxf: building entity objects for 1M entities takes minutes, while reading the
group-code/value pairs and counting takes a fraction of that. Nothing here decides what gets
imported — the importer does, with the full reader — so a scan that is approximate in an exotic
corner (an extent from first points only) costs nothing but a slightly loose suggestion.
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
import time
from collections import Counter
from typing import Any, Iterable, Iterator, Optional

from .dxf_text import DxfTextDecoder
from .entities import ATTRIBUTE_APPID, DXF_TYPE_TO_KIND, KNOWN_UNSUPPORTED
from .importer import layer_key

# Entities that are parts of another (polyline vertices) rather than objects in their own right.
_PARTS = {"VERTEX", "SEQEND", "ATTRIB"}
# How many objects' attributes are read to list the field names.
_ATTRIBUTE_SAMPLE = 200
_COORD_CODES = {"10", "11"}


def _pairs(lines: Iterable[str]) -> Iterator[tuple[str, str]]:
    it = iter(lines)
    for code in it:
        value = next(it, "")
        yield code.strip(), value.rstrip("\r\n")


def scan_dxf(path: str) -> dict[str, Any]:
    """Scans the file and returns the analysis (without the project-specific layer plan)."""
    started = time.time()
    # Read the way the importer reads (import spec §2.9), so the layer names shown before the
    # import are the names it creates.
    decoder = DxfTextDecoder.for_file(path)
    types: Counter = Counter()
    layers: Counter = Counter()
    attributes_objects = 0
    attribute_fields: dict[str, None] = {}
    sampled = 0
    min_x = min_y = math.inf
    max_x = max_y = -math.inf

    section = None
    expect_section_name = False
    current: Optional[str] = None
    layer: Optional[str] = None
    pending_x: Optional[float] = None
    in_wcad = False
    xdata: list[str] = []
    # Blocks (block-management spec §3): blocks inside blocks, MINSERT grids, ATTRIB values.
    nested_definitions = nested_references = 0
    block_has_nested = False
    minserts = minsert_copies = attribute_values = 0
    insert_rows = insert_cols = 1

    def finish() -> None:
        nonlocal attributes_objects, sampled, minserts, minsert_copies
        if current is None:
            return
        if current == "INSERT" and (insert_rows > 1 or insert_cols > 1):
            minserts += 1
            minsert_copies += insert_rows * insert_cols
        types[current] += 1
        layers[decoder.fix(layer)[0] if layer is not None else "0"] += 1
        if xdata:
            attributes_objects += 1
            if sampled < _ATTRIBUTE_SAMPLE:
                sampled += 1
                try:
                    value = json.loads("".join(xdata))
                    if isinstance(value, dict):
                        for k in value:
                            attribute_fields.setdefault(decoder.fix(str(k))[0], None)
                except json.JSONDecodeError:
                    pass

    with open(path, "r", encoding=decoder.encoding, errors="surrogateescape", newline=None) as f:
        for code, value in _pairs(f):
            if code == "0":
                if section == "ENTITIES":
                    finish()
                current, layer, pending_x, in_wcad, xdata = None, None, None, False, []
                insert_rows = insert_cols = 1
                if section == "BLOCKS":
                    if value == "BLOCK":
                        block_has_nested = False
                    elif value == "ENDBLK":
                        nested_definitions += 1 if block_has_nested else 0
                    elif value == "INSERT":
                        nested_references += 1
                        block_has_nested = True
                elif section == "ENTITIES" and value == "ATTRIB":
                    attribute_values += 1
                if value == "SECTION":
                    expect_section_name = True
                elif value == "ENDSEC":
                    section = None
                elif section == "ENTITIES" and value not in _PARTS:
                    current = value
                continue
            if expect_section_name and code == "2":
                section = value.strip()
                expect_section_name = False
                continue
            if current is None:
                continue
            if code == "8" and layer is None:
                layer = value
            elif current == "INSERT" and code in ("70", "71"):
                try:
                    n = max(1, int(value.strip()))
                except ValueError:
                    n = 1
                if code == "70":
                    insert_cols = n
                else:
                    insert_rows = n
            elif code in _COORD_CODES:
                try:
                    pending_x = float(value)
                except ValueError:
                    pending_x = None
            elif code in ("20", "21") and pending_x is not None:
                try:
                    y = float(value)
                except ValueError:
                    continue
                if math.isfinite(pending_x) and math.isfinite(y):
                    min_x, max_x = min(min_x, pending_x), max(max_x, pending_x)
                    min_y, max_y = min(min_y, y), max(max_y, y)
                pending_x = None
            elif code == "1001":
                in_wcad = value.strip() == ATTRIBUTE_APPID
            elif code == "1000" and in_wcad:
                xdata.append(value)
        if section == "ENTITIES":
            finish()

    supported = {t: n for t, n in types.items() if t in DXF_TYPE_TO_KIND}
    unsupported = {t: n for t, n in types.items() if t not in DXF_TYPE_TO_KIND}
    return {
        "objects": sum(types.values()),
        "types": dict(sorted(supported.items(), key=lambda kv: -kv[1])),
        "unsupported": dict(sorted(unsupported.items(), key=lambda kv: -kv[1])),
        "unsupportedKnown": sorted(t for t in unsupported if t in KNOWN_UNSUPPORTED),
        "layers": [{"name": n, "objects": c} for n, c in sorted(layers.items(), key=lambda kv: kv[0].casefold())],
        "extent": [min_x, min_y, max_x, max_y] if math.isfinite(min_x) else None,
        "attributes": {"objects": attributes_objects, "fields": list(attribute_fields)},
        "blocks": {
            "nestedDefinitions": nested_definitions,
            "nestedReferences": nested_references,
            "minserts": minserts,
            "minsertCopies": minsert_copies,
            "attributeValues": attribute_values,
        },
        "scanSeconds": round(time.time() - started, 1),
    }


def layer_plan(analysis_layers: list[dict[str, Any]], project_layers: list[str]) -> list[dict[str, Any]]:
    """
    Which file layers merge into an existing project layer and which are new (spec §2.6):
    by name, ignoring case and outer spaces; the file's "0" goes onto the project's default layer.
    """
    existing = {layer_key(n): n for n in project_layers}
    default = existing.get("default") or (project_layers[0] if project_layers else None)
    plan = []
    for entry in analysis_layers:
        name = str(entry["name"])
        target = existing.get(layer_key(name))
        if target is None and layer_key(name) == "0" and default is not None:
            target = default
        plan.append({**entry, "action": "merge" if target is not None else "new", "projectLayer": target or name.strip() or "0"})
    return plan
