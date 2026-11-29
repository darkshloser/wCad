"""
DXF entity mapping registry (a package: model, geometry, mapping, text, blocks).

Two rules govern this module.

First, the mapping is EXPLICIT. A DXF file can contain entity types this application has no
representation for, and the wrong response is to quietly skip them: a surveyor who imports a
drawing and gets 94% of it back, with no indication which 6% vanished, has been given corrupted
data that looks complete. Every entity is either mapped or counted by type and reported, and the
reconciliation test asserts that those two numbers add up to the number of entities in the file.

Second, the kind codes must match `packages/store-contract/src/kinds.ts` exactly. They are what is
physically stored in `elements.kind`, so a disagreement between the importer and the readers
silently reinterprets geometry — a 3 that means polyline on one side and polygon on the other.
test_entity_kind_parity.py reads the TypeScript source and asserts the two agree, rather than
trusting this comment.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

from .model import ELEMENT_KIND_CODE, ELEMENT_KIND_BY_CODE, kind_to_code, code_to_kind, DXF_TYPE_TO_KIND, KNOWN_UNSUPPORTED, DEFAULT_SAGITTA_TOLERANCE, MAX_ARC_SEGMENTS, MappedEntity, MappingReport, UnsupportedEntity, MalformedEntity
from .geometry import tessellate_arc, bulge_to_arc
from .mapping import map_entity, map_entities, fix_strings, ATTRIBUTE_APPID, read_attributes
from .blocks import display_properties, expand_minsert

__all__ = [
    "ELEMENT_KIND_CODE",
    "ELEMENT_KIND_BY_CODE",
    "kind_to_code",
    "code_to_kind",
    "DXF_TYPE_TO_KIND",
    "KNOWN_UNSUPPORTED",
    "DEFAULT_SAGITTA_TOLERANCE",
    "MAX_ARC_SEGMENTS",
    "MappedEntity",
    "MappingReport",
    "UnsupportedEntity",
    "MalformedEntity",
    "tessellate_arc",
    "bulge_to_arc",
    "map_entity",
    "map_entities",
    "fix_strings",
    "ATTRIBUTE_APPID",
    "read_attributes",
    "display_properties",
    "expand_minsert",
]
