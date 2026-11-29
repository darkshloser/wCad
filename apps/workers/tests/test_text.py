"""
Text import (knowledge/text-spec.md §2, §3): the footprint shared with the browser, TEXT and MTEXT
mapping, the report counter and the transformation into another CRS.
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
from pathlib import Path

import ezdxf
import pytest

from conftest import shared_case
from wcad_workers.entities import MappingReport, map_entities
from wcad_workers.importer import iter_dxf_entities
from wcad_workers.reproject import Reprojector
from wcad_workers.text import text_bbox, text_params

CASES = json.loads(shared_case("text_cases.json").read_text(encoding="utf-8"))["boxes"]


@pytest.mark.parametrize("case", CASES, ids=lambda c: repr(c["content"]))
def test_box_matches_the_shared_cases(case: dict) -> None:
    got = text_bbox(tuple(case["anchor"]), case["content"], text_params(case["params"]))
    assert got == pytest.approx(tuple(case["expect"]), abs=1e-9)


def _texts(tmp_path: Path, build) -> tuple[list, MappingReport]:
    doc = ezdxf.new("R2010")
    build(doc.modelspace())
    path = tmp_path / "t.dxf"
    doc.saveas(path)
    report = MappingReport()
    return list(map_entities(iter_dxf_entities(str(path)), report)), report


def test_text_keeps_content_height_rotation_width_and_alignment(tmp_path: Path) -> None:
    def build(msp):
        msp.add_text("Left", height=2.5, rotation=30, dxfattribs={"insert": (100, 200), "width": 0.8})
        t = msp.add_text("Centre", height=1.5, dxfattribs={"insert": (0, 0)})
        t.set_placement((50, 60), align=ezdxf.enums.TextEntityAlignment.MIDDLE_CENTER)
        r = msp.add_text("Right top", height=1, dxfattribs={"insert": (0, 0)})
        r.set_placement((70, 80), align=ezdxf.enums.TextEntityAlignment.TOP_RIGHT)

    (left, centre, right), _ = _texts(tmp_path, build)
    assert (left.kind, left.text, left.coords) == ("text", "Left", [(100.0, 200.0)])
    assert left.params == {"height": 2.5, "rotation": 30.0, "widthFactor": 0.8, "halign": 0.0, "valign": 0.0}
    assert centre.coords == [(50.0, 60.0)] and (centre.params["halign"], centre.params["valign"]) == (1.0, 2.0)
    assert right.coords == [(70.0, 80.0)] and (right.params["halign"], right.params["valign"]) == (2.0, 3.0)
    # Content is not an attribute any more.
    assert not (left.metadata or {}).get("text")


def test_mtext_keeps_words_and_lines_and_counts_dropped_formatting(tmp_path: Path) -> None:
    def build(msp):
        msp.add_mtext("Plain\\Psecond line", dxfattribs={"insert": (10, 20), "char_height": 3, "attachment_point": 5})
        msp.add_mtext("{\\fArial|b1;Bold} and \\C1;red", dxfattribs={"insert": (0, 0), "char_height": 2, "attachment_point": 9})

    (plain, styled), report = _texts(tmp_path, build)
    assert plain.text == "Plain\nsecond line"
    assert (plain.params["height"], plain.params["halign"], plain.params["valign"]) == (3.0, 1.0, 2.0)
    assert styled.text == "Bold and red"
    assert (styled.params["halign"], styled.params["valign"]) == (2.0, 1.0)
    assert report.text_formatting_dropped == 1
    assert report.summary()["text_formatting_dropped"] == 1


def test_text_into_another_crs_turns_and_scales_with_the_grid(tmp_path: Path) -> None:
    def build(msp):
        msp.add_text("T", height=2, rotation=0, dxfattribs={"insert": (500_000, 4_650_000)})

    (t,), _ = _texts(tmp_path, build)
    out = Reprojector("EPSG:32635", "EPSG:7801").entity(t)
    assert out.text == "T"
    _, scale, conv = Reprojector("EPSG:32635", "EPSG:7801").local_frame(500_000, 4_650_000, 2.0)
    assert out.params["height"] == pytest.approx(2 * scale)
    assert out.params["rotation"] == pytest.approx(math.degrees(conv))
    assert abs(out.params["rotation"]) > 0.01  # UTM 35N and the Bulgarian grid are turned
