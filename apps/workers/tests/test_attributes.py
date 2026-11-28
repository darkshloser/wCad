"""
Attributes in DXF extended data (XDATA, application WCAD) become the object's attributes.

Uses real ezdxf entities: XDATA handling is exactly what a stand-in would get wrong.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

import json

import ezdxf

from wcad_workers.entities import ATTRIBUTE_APPID, MappingReport, map_entities, read_attributes


def _doc():
    doc = ezdxf.new("R2000")
    doc.appids.new(ATTRIBUTE_APPID)
    return doc


def _chunks(text: str, size: int = 255) -> list[tuple[int, str]]:
    return [(1000, text[i : i + size]) for i in range(0, len(text), size)]


def test_attributes_split_over_many_strings_are_joined_and_parsed():
    doc = _doc()
    attrs = {f"field_{i:02d}": f"value {i} " * 5 for i in range(40)}
    line = doc.modelspace().add_line((0, 0), (10, 0))
    line.set_xdata(ATTRIBUTE_APPID, _chunks(json.dumps(attrs)))
    assert len(line.get_xdata(ATTRIBUTE_APPID)) > 1  # really split
    assert read_attributes(line) == attrs


def test_mapped_entities_carry_attributes_and_keep_their_own_keys():
    doc = _doc()
    msp = doc.modelspace()
    text = msp.add_text("PARCEL 7", dxfattribs={"height": 2.5, "insert": (5, 5)})
    text.set_xdata(ATTRIBUTE_APPID, _chunks(json.dumps({"owner_type": "municipal", "text": "overridden?"})))
    plain = msp.add_line((0, 0), (1, 1))
    report = MappingReport()
    mapped = list(map_entities([text, plain], report))
    assert mapped[0].metadata["owner_type"] == "municipal"
    # A text's content is not an attribute any more (text spec §2): an attribute that happens to be
    # called "text" stays the user's own.
    assert mapped[0].text == "PARCEL 7"
    assert mapped[0].metadata["text"] == "overridden?"
    assert mapped[1].metadata is None
    assert report.with_attributes == 1 and report.reconciles()


def test_unreadable_attributes_do_not_lose_the_geometry():
    doc = _doc()
    line = doc.modelspace().add_line((0, 0), (1, 1))
    line.set_xdata(ATTRIBUTE_APPID, [(1000, '{"broken": ')])
    report = MappingReport()
    mapped = list(map_entities([line], report))
    assert len(mapped) == 1 and mapped[0].metadata is None
    assert report.attribute_errors == 1 and report.reconciles()


def test_other_applications_xdata_is_ignored():
    doc = _doc()
    doc.appids.new("OTHER")
    line = doc.modelspace().add_line((0, 0), (1, 1))
    line.set_xdata("OTHER", [(1000, "not ours")])
    assert read_attributes(line) is None
