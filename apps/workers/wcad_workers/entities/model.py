"""
Element kinds, the mapped-entity record and the import report (see the package docstring).
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Final, Optional


# Mirrors ELEMENT_KIND_CODE in packages/store-contract/src/kinds.ts. APPEND-ONLY: renumbering an
# existing kind reinterprets every row already written.
ELEMENT_KIND_CODE: Final[dict[str, int]] = {
    "point": 1,
    "line": 2,
    "polyline": 3,
    "polygon": 4,
    "arc": 5,
    "circle": 6,
    "text": 7,
    "insert": 8,
}

ELEMENT_KIND_BY_CODE: Final[dict[int, str]] = {v: k for k, v in ELEMENT_KIND_CODE.items()}


def kind_to_code(kind: str) -> int:
    try:
        return ELEMENT_KIND_CODE[kind]
    except KeyError:
        raise ValueError(f"Unknown element kind: {kind}") from None


def code_to_kind(code: int) -> str:
    try:
        return ELEMENT_KIND_BY_CODE[code]
    except KeyError:
        raise ValueError(f"Unknown element kind code: {code}") from None


# DXF type -> internal kind. Types absent from this map are reported as unsupported, by name.
#
# LWPOLYLINE and POLYLINE map to polyline or polygon depending on their closed flag, so they are
# resolved in the mapper rather than here.
DXF_TYPE_TO_KIND: Final[dict[str, str]] = {
    "POINT": "point",
    "LINE": "line",
    "LWPOLYLINE": "polyline",
    "POLYLINE": "polyline",
    "ARC": "arc",
    "CIRCLE": "circle",
    "ELLIPSE": "arc",
    "TEXT": "text",
    "MTEXT": "text",
    "INSERT": "insert",
    "SOLID": "polygon",
    "3DFACE": "polygon",
    "VERTEX": "point",
}

# Types known to exist and deliberately not imported yet, separated from "never heard of it" so
# the report can say "not supported yet" rather than implying the file is malformed.
KNOWN_UNSUPPORTED: Final[frozenset[str]] = frozenset(
    {
        "3DSOLID",
        "REGION",
        "BODY",
        "SURFACE",
        "MESH",
        "SPLINE",
        "HELIX",
        "LEADER",
        "MULTILEADER",
        "MLINE",
        "HATCH",
        "IMAGE",
        "WIPEOUT",
        "DIMENSION",
        "TOLERANCE",
        "RAY",
        "XLINE",
        "ATTDEF",
        "ATTRIB",
    }
)

# Arc tessellation must agree with the TypeScript side (geo-core/arc/tessellate.ts), which chooses
# a segment count from sagitta error. The same default tolerance is used here.
DEFAULT_SAGITTA_TOLERANCE: Final[float] = 0.01
MAX_ARC_SEGMENTS: Final[int] = 4096


@dataclass
class MappedEntity:
    """One DXF entity translated into the storage model."""

    kind: str
    layer: str
    coords: list[tuple[float, float]]
    # Canonical parametric definition for curved geometry. The tessellated coords are for display
    # and spatial indexing; this is what precision-sensitive code reads (principle P1).
    params: Optional[dict[str, float]] = None
    z_values: Optional[list[float]] = None
    metadata: Optional[dict[str, Any]] = None
    # Content of a text (knowledge/text-spec.md): drawing content, stored in its own column.
    text: Optional[str] = None
    # MTEXT whose formatting codes were dropped (counted in the import report).
    formatting_dropped: bool = False
    # Block references (block-management spec §2.2): the block's name, the reference's placement
    # and display data (elements.block_ref) and its ATTRIB values (elements.block_attributes,
    # Owners only). Never in `metadata`, which is the user's own information.
    block_name: Optional[str] = None
    block_ref: Optional[dict[str, Any]] = None
    block_attributes: Optional[list[dict[str, Any]]] = None

    @property
    def code(self) -> int:
        return kind_to_code(self.kind)


@dataclass
class MappingReport:
    """
    Running tally for one import.

    `total` counts every entity seen, so `mapped + unsupported + failed == total` is an invariant
    the reconciliation test checks against the file itself.
    """

    total: int = 0
    mapped: int = 0
    # Entities that carried WCAD attributes, and those whose attributes could not be read (the
    # geometry is still imported; the attributes are not).
    with_attributes: int = 0
    attribute_errors: int = 0
    # MTEXT that kept its words and line breaks but lost formatting (text spec §1).
    text_formatting_dropped: int = 0
    # MINSERT grids expanded into their copies (block-management spec §3): the entities, and the
    # rows written beyond one per entity.
    minserts: int = 0
    minsert_extra: int = 0
    # Objects with a text, layer name, block name or attribute that had characters the file's
    # code page could not represent; imported with "\ufffd" in their place (import spec §2.9).
    unreadable_texts: int = 0
    unsupported: Counter = field(default_factory=Counter)
    failed: Counter = field(default_factory=Counter)
    errors: list[dict[str, Any]] = field(default_factory=list)

    # Bounds the error list so one systematically broken file cannot exhaust memory or produce a
    # report nobody can read. The counters stay exact.
    max_errors: int = 100

    @property
    def unsupported_total(self) -> int:
        return sum(self.unsupported.values())

    @property
    def failed_total(self) -> int:
        return sum(self.failed.values())

    def record_unsupported(self, dxf_type: str) -> None:
        self.total += 1
        self.unsupported[dxf_type] += 1

    def record_mapped(self) -> None:
        self.total += 1
        self.mapped += 1

    def record_failure(self, dxf_type: str, reason: str, handle: Optional[str] = None) -> None:
        self.total += 1
        self.failed[dxf_type] += 1
        if len(self.errors) < self.max_errors:
            self.errors.append({"type": dxf_type, "reason": reason, "handle": handle})

    def reconciles(self) -> bool:
        return self.mapped + self.unsupported_total + self.failed_total == self.total

    def summary(self) -> dict[str, Any]:
        return {
            "total": self.total,
            "mapped": self.mapped,
            "unsupported": dict(self.unsupported),
            "unsupported_total": self.unsupported_total,
            "failed": dict(self.failed),
            "failed_total": self.failed_total,
            "with_attributes": self.with_attributes,
            "attribute_errors": self.attribute_errors,
            "text_formatting_dropped": self.text_formatting_dropped,
            "minserts": self.minserts,
            "minsert_copies": self.minserts + self.minsert_extra,
            "errors": self.errors,
        }


class UnsupportedEntity(Exception):
    """Raised for an entity type this importer has no representation for."""


class MalformedEntity(Exception):
    """Raised for an entity of a supported type whose data cannot be used."""
