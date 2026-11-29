"""
Import into the current project (knowledge/import-into-project-spec.md): the quick scan, the
layer plan and the coordinate transformation. Database-backed parts (import, undo, rights) are
covered by the API integration tests and test_import_reconciliation.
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
from pyproj import Transformer

from wcad_workers.analyse import layer_plan, scan_dxf
from wcad_workers.crs import CRS_DEFINITIONS
from wcad_workers.entities import ATTRIBUTE_APPID, MappedEntity, MappingReport, map_entities, tessellate_arc
from wcad_workers.importer import iter_dxf_entities
from wcad_workers.reproject import CURVE_TOLERANCE, Reprojector, make_reprojector

FIXTURES = Path(__file__).resolve().parents[3] / "fixtures"


def _write_sample(path: Path) -> None:
    doc = ezdxf.new("R2000")
    doc.appids.new(ATTRIBUTE_APPID)
    msp = doc.modelspace()
    a = msp.add_line((500_000, 4_650_000), (500_100, 4_650_050), dxfattribs={"layer": "Roads"})
    a.set_xdata(ATTRIBUTE_APPID, [(1000, json.dumps({"owner": "Owner 1", "width_m": 7.5}))])
    msp.add_circle((500_050, 4_650_020), 10, dxfattribs={"layer": "roads "})
    msp.add_point((499_990, 4_649_990), dxfattribs={"layer": "0"})
    msp.add_spline([(500_000, 4_650_000), (500_010, 4_650_010), (500_020, 4_650_000)], dxfattribs={"layer": "Misc"})
    doc.saveas(path)


# ---------------------------------------------------------------------------------- scan


def test_scan_counts_types_layers_attributes_and_extent(tmp_path: Path) -> None:
    path = tmp_path / "sample.dxf"
    _write_sample(path)
    a = scan_dxf(str(path))
    assert a["objects"] == 4
    assert a["types"] == {"LINE": 1, "CIRCLE": 1, "POINT": 1}
    assert a["unsupported"] == {"SPLINE": 1}
    assert {(l["name"], l["objects"]) for l in a["layers"]} == {("Roads", 1), ("roads ", 1), ("0", 1), ("Misc", 1)}
    assert a["attributes"] == {"objects": 1, "fields": ["owner", "width_m"]}
    x0, y0, x1, y1 = a["extent"]
    assert x0 == pytest.approx(499_990) and y0 == pytest.approx(4_649_990)
    assert x1 == pytest.approx(500_100) and y1 == pytest.approx(4_650_050)


@pytest.mark.parametrize("name", ["tiny.dxf", "small.dxf"])
def test_scan_object_count_matches_the_full_reader(name: str) -> None:
    path = FIXTURES / name
    if not path.exists():
        pytest.skip(f"{name} not generated")
    report = MappingReport()
    for _ in map_entities(iter_dxf_entities(str(path)), report):
        pass
    a = scan_dxf(str(path))
    assert a["objects"] == report.total
    assert sum(a["types"].values()) == report.mapped + report.failed_total
    assert a["unsupported"] == dict(report.unsupported)


def test_layer_plan_merges_by_name_ignoring_case_and_spaces() -> None:
    plan = layer_plan(
        [{"name": "Roads", "objects": 1}, {"name": "roads ", "objects": 1}, {"name": "0", "objects": 1}, {"name": "Misc", "objects": 1}],
        ["default", "ROADS"],
    )
    assert [(p["name"], p["action"], p["projectLayer"]) for p in plan] == [
        ("Roads", "merge", "ROADS"),
        ("roads ", "merge", "ROADS"),
        ("0", "merge", "default"),
        ("Misc", "new", "Misc"),
    ]


# ---------------------------------------------------------------------------------- transform


def _truth(src: str, dst: str):
    from pyproj import CRS

    return Transformer.from_crs(CRS.from_proj4(CRS_DEFINITIONS[src]), CRS.from_proj4(CRS_DEFINITIONS[dst]), always_xy=True)


def test_no_transformation_when_the_systems_match() -> None:
    assert make_reprojector("EPSG:7801", "EPSG:7801") is None
    assert make_reprojector(None, "EPSG:7801") is None


def test_vertices_agree_with_proj() -> None:
    r = Reprojector("EPSG:32635", "EPSG:7801")
    truth = _truth("EPSG:32635", "EPSG:7801")
    coords = [(500_000.123, 4_650_000.456), (512_345.6789, 4_701_234.5)]
    out = r.entity(MappedEntity("polyline", "L", coords)).coords
    for (x, y), (tx, ty) in zip(coords, out):
        ex, ey = truth.transform(x, y)
        assert math.hypot(tx - ex, ty - ey) < 1e-6


def test_small_circle_stays_a_circle_within_a_millimetre() -> None:
    r = Reprojector("EPSG:32635", "EPSG:7801")
    truth = _truth("EPSG:32635", "EPSG:7801")
    cx, cy, radius = 500_050.0, 4_650_020.0, 10.0
    m = MappedEntity("circle", "L", tessellate_arc(cx, cy, radius, 0, 2 * math.pi), params={"cx": cx, "cy": cy, "r": radius})
    out = r.entity(m)
    assert out.kind == "circle" and r.curves_as_polylines == 0
    p = out.params
    for i in range(16):
        t = 2 * math.pi * i / 16
        ex, ey = truth.transform(cx + radius * math.cos(t), cy + radius * math.sin(t))
        assert abs(math.hypot(ex - p["cx"], ey - p["cy"]) - p["r"]) <= CURVE_TOLERANCE


def test_arc_angles_follow_the_grid_convergence() -> None:
    r = Reprojector("EPSG:32635", "EPSG:7801")
    truth = _truth("EPSG:32635", "EPSG:7801")
    cx, cy, radius = 500_000.0, 4_650_000.0, 20.0
    params = {"cx": cx, "cy": cy, "r": radius, "startAngle": 0.3, "endAngle": 1.9, "ccw": 1.0}
    out = r.entity(MappedEntity("arc", "L", tessellate_arc(cx, cy, radius, 0.3, 1.9), params=params))
    assert out.kind == "arc"
    p = out.params
    sx, sy = truth.transform(cx + radius * math.cos(0.3), cy + radius * math.sin(0.3))
    assert math.hypot(sx - (p["cx"] + p["r"] * math.cos(p["startAngle"])), sy - (p["cy"] + p["r"] * math.sin(p["startAngle"]))) <= CURVE_TOLERANCE
    # The stored outline starts at the new start point.
    assert math.hypot(out.coords[0][0] - sx, out.coords[0][1] - sy) <= CURVE_TOLERANCE


def test_a_curve_too_distorted_becomes_a_polyline_and_is_counted() -> None:
    # A 2-degree circle in WGS84 projected to UTM is far from a circle.
    r = Reprojector("EPSG:4326", "EPSG:32635")
    params = {"cx": 27.0, "cy": 42.0, "r": 2.0}
    out = r.entity(MappedEntity("circle", "L", tessellate_arc(27.0, 42.0, 2.0, 0, 2 * math.pi, 0.01), params=params))
    assert out.kind == "polyline" and out.params is None
    assert r.curves_as_polylines == 1


def test_block_insert_rotation_and_scale_follow_the_local_frame() -> None:
    r = Reprojector("EPSG:32635", "EPSG:7801")
    m = MappedEntity(
        "insert", "L", [(500_000.0, 4_650_000.0)], block_name="B", block_ref={"xscale": 2.0, "yscale": 2.0, "rotation": 30.0, "zscale": 1.0}
    )
    out = r.entity(m)
    _, scale, conv = r.local_frame(500_000.0, 4_650_000.0, 1.0)
    assert out.block_ref["xscale"] == pytest.approx(2.0 * scale)
    assert out.block_ref["rotation"] == pytest.approx(30.0 + math.degrees(conv))
    assert out.block_name == "B"


# ---------------------------------------------------------------------------------- file release


class _FakeConn:
    """Records the SQL the release step runs; no database needed."""

    def __init__(self) -> None:
        self.sql: list[tuple[str, tuple]] = []
        self.commits = 0

    def cursor(self):
        conn = self

        class _Cur:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def execute(self, sql, args=()):
                conn.sql.append((sql, args))

        return _Cur()

    def commit(self) -> None:
        self.commits += 1


def test_the_file_is_deleted_then_recorded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from wcad_workers.project_import import release_file

    monkeypatch.delenv("IMPORT_DELETE_FILE_ON_SUCCESS", raising=False)
    f = tmp_path / "up.dxf"
    f.write_text("x")
    conn = _FakeConn()
    assert release_file(conn, 7, str(f)) is True
    assert not f.exists()
    assert conn.sql == [("UPDATE imports SET file_path = NULL WHERE id = %s", (7,))] and conn.commits == 1


def test_a_file_that_cannot_be_deleted_stays_recorded_for_the_cleanup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from wcad_workers import project_import

    def refuse(_path):
        raise PermissionError("busy")

    monkeypatch.setattr(project_import.os, "remove", refuse)
    conn = _FakeConn()
    assert project_import.release_file(conn, 7, str(tmp_path / "up.dxf")) is False
    assert conn.sql == []  # file_path stays set; the hourly retention deletes it later


def test_the_setting_keeps_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from wcad_workers.project_import import release_file

    monkeypatch.setenv("IMPORT_DELETE_FILE_ON_SUCCESS", "false")
    f = tmp_path / "up.dxf"
    f.write_text("x")
    assert release_file(_FakeConn(), 7, str(f)) is False
    assert f.exists()
