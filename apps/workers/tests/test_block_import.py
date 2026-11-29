"""
Block import (knowledge/block-management-spec.md §2, §3): exact definitions, ATTDEF/ATTRIB in their
own columns, blocks inside blocks reported, MINSERT expanded, and the pre-import scan counts.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

from pathlib import Path

import ezdxf
import pytest

from wcad_workers.analyse import scan_dxf
from wcad_workers.blocks import definition_document, iter_block_definitions
from wcad_workers.entities import MappingReport, map_entities
from wcad_workers.importer import iter_dxf_entities


def _drawing(path: Path) -> None:
    doc = ezdxf.new("R2010")
    mh = doc.blocks.new("MANHOLE", base_point=(1, 2, 0))
    mh.add_circle((1, 2), 0.6, dxfattribs={"color": 0, "linetype": "BYBLOCK"})  # BYBLOCK colour
    mh.add_line((0, 2, 0.5), (2, 2, 0.5), dxfattribs={"layer": "0", "color": 1})
    mh.add_text("MH", height=0.3, dxfattribs={"insert": (1.2, 2.2)})
    mh.add_attdef("ASSET_ID", (1, 1), text="MH-?", dxfattribs={"prompt": "Asset id", "height": 0.25})
    mh.add_attdef("STATUS", (1, 0.6), text="ok", dxfattribs={"prompt": "Status", "flags": 1})
    outer = doc.blocks.new("OUTER")
    outer.add_line((0, 0), (1, 1))
    outer.add_blockref("MANHOLE", (0, 0))  # a block inside a block: not supported
    msp = doc.modelspace()
    ref = msp.add_blockref("MANHOLE", (500_000, 4_650_000), dxfattribs={"rotation": 30, "xscale": 2, "yscale": 2, "zscale": 3})
    ref.add_auto_attribs({"ASSET_ID": "MH-00125", "STATUS": "Operational"})
    grid = msp.add_blockref("MANHOLE", (100, 100))
    grid.dxf.row_count, grid.dxf.column_count = 2, 3
    grid.dxf.row_spacing, grid.dxf.column_spacing = 10, 5
    msp.add_blockref("OUTER", (0, 0))
    doc.saveas(path)


def test_definitions_are_exact_with_attdefs_and_nested_counted(tmp_path: Path) -> None:
    path = tmp_path / "b.dxf"
    _drawing(path)
    defs = {d.name: d for d in iter_block_definitions(str(path))}
    mh = definition_document(defs["MANHOLE"])
    assert mh["incomplete"] is False and mh["basePoint"] == [1.0, 2.0, 0.0]
    circle, line, text = mh["entities"]
    assert circle["kind"] == "circle" and circle["params"]["r"] == pytest.approx(0.6)
    assert (circle["color"], circle["linetype"]) == (0, "BYBLOCK")
    assert line["coords"] == [[0.0, 2.0, 0.5], [2.0, 2.0, 0.5]] and line["color"] == 1 and line["layer"] == "0"
    assert text["kind"] == "text" and text["text"] == "MH" and text["params"]["height"] == 0.3
    # Tags and placement for everyone; prompts and defaults separately (Owners only).
    assert [a["tag"] for a in mh["attributeDefinitions"]] == ["ASSET_ID", "STATUS"]
    assert mh["attributeDefinitions"][1]["invisible"] is True
    assert "prompt" not in mh["attributeDefinitions"][0]
    assert defs["MANHOLE"].attribute_defaults == {"ASSET_ID": {"prompt": "Asset id", "default": "MH-?"}, "STATUS": {"prompt": "Status", "default": "ok"}}
    assert defs["OUTER"].nested == 1 and len(defs["OUTER"].exact) == 1


def test_references_keep_placement_and_attribs_out_of_the_json_and_minsert_expands(tmp_path: Path) -> None:
    path = tmp_path / "b.dxf"
    _drawing(path)
    report = MappingReport()
    refs = list(map_entities(iter_dxf_entities(str(path)), report))
    one = refs[0]
    assert one.block_name == "MANHOLE" and one.metadata is None
    assert {k: one.block_ref[k] for k in ("rotation", "xscale", "yscale", "zscale")} == {"rotation": 30.0, "xscale": 2.0, "yscale": 2.0, "zscale": 3.0}
    assert [(a["tag"], a["value"]) for a in one.block_attributes] == [("ASSET_ID", "MH-00125"), ("STATUS", "Operational")]
    # MINSERT 2 rows × 3 columns: six references, one entity.
    grid = [r for r in refs if r.block_ref and "minsert" in r.block_ref]
    assert len(grid) == 6
    assert sorted(r.coords[0] for r in grid) == sorted((100.0 + 5 * c, 100.0 + 10 * r) for r in range(2) for c in range(3))
    assert report.minserts == 1 and report.minsert_extra == 5
    assert report.reconciles()
    assert len(refs) == report.mapped + report.minsert_extra


def test_the_scan_warns_before_import(tmp_path: Path) -> None:
    path = tmp_path / "b.dxf"
    _drawing(path)
    blocks = scan_dxf(str(path))["blocks"]
    assert blocks == {"nestedDefinitions": 1, "nestedReferences": 1, "minserts": 1, "minsertCopies": 6, "attributeValues": 2}
