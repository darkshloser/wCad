"""
CSV / TXT point import (knowledge/import-into-project-spec.md §8): value and line rules shared with
the browser (packages/store-contract/test-data/csv_cases.json), the validation summary, duplicates and the error report.
Writing into the database reuses the DXF path (_copy_batch, LayerCache) and is covered there.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

import csv
import json
from pathlib import Path

import pytest
from pyproj import Transformer

from conftest import shared_case
from wcad_workers.csv_import import (
    Duplicates,
    analyse_csv,
    error_report_path,
    iter_import_points,
    iter_lines,
    parse_angle,
    parse_number,
    split_line,
    unique_names,
)

CASES = json.loads(shared_case("csv_cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES["numbers"], ids=lambda c: repr(c["text"]) + c["decimal"])
def test_numbers_match_the_shared_cases(case: dict) -> None:
    got = parse_number(case["text"], case["decimal"])
    assert got == (pytest.approx(case["expect"], abs=1e-12) if case["expect"] is not None else None)


@pytest.mark.parametrize("case", CASES["angles"], ids=lambda c: repr(c["text"]))
def test_angles_match_the_shared_cases(case: dict) -> None:
    got = parse_angle(case["text"], case["axis"], case["decimal"])
    assert got == (pytest.approx(case["expect"], abs=1e-12) if case["expect"] is not None else None)


@pytest.mark.parametrize("case", CASES["lines"], ids=lambda c: repr(c["line"]))
def test_lines_match_the_shared_cases(case: dict) -> None:
    assert split_line(case["line"], case["delimiter"], case["qualifier"]) == case["expect"]


def _options(**over) -> dict:
    o = {
        "encoding": "utf-8",
        "delimiter": ",",
        "qualifier": '"',
        "decimal": ".",
        "header": True,
        "skipEmpty": True,
        "columns": ["id", "x", "y", "z", "description"],
        "names": ["PointID", "East", "North", "Elevation", "Description"],
        "dms": False,
        "layer": "Survey",
        "duplicates": "keep-all",
        "tolerance": 0.001,
        "invalidRows": "skip",
    }
    o.update(over)
    return o


EXAMPLE_A = (
    "PointID,East,North,Elevation,Description\n"
    "P001,468250.50,4721500.25,125.40,Manhole\n"
    "P002,468270.20,4721520.10,126.10,Water Valve\n"
    "\n"
    "P003,468290.80,4721540.50,127.20,Electric Pole\n"
    "P004,abc,4721540.50,127.20,Broken\n"
    "P005,468290.8005,4721540.5,,Same place as P003\n"
    "P006,468300\n"
)


def test_example_a_is_validated_with_reasons_and_duplicates(tmp_path: Path) -> None:
    f = tmp_path / "a.csv"
    f.write_text(EXAMPLE_A, encoding="utf-8")
    report = tmp_path / "a.errors.csv"
    a = analyse_csv(str(f), _options(), "EPSG:32635", "EPSG:32635", error_report=str(report))
    assert (a["records"], a["valid"], a["invalid"], a["duplicates"], a["skippedEmpty"]) == (6, 4, 2, 1, 1)
    assert [(e["row"], e["reason"]) for e in a["errors"]] == [
        (6, "X is not a number: 'abc'"),
        (8, "Y is missing"),
    ]
    assert a["extent"] == [468250.5, 4721500.25, 468290.8005, 4721540.5]
    rows = list(csv.reader(report.open(encoding="utf-8-sig")))
    assert rows[0] == ["Row", "Problem", "Reason", "Line"]
    assert [r[:2] for r in rows[1:]] == [["6", "invalid"], ["7", "duplicate"], ["8", "invalid"]]
    assert rows[2][2] == "same position as row 5"


@pytest.mark.parametrize(
    "mode, rows",
    [("keep-all", [2, 3, 5, 7]), ("keep-first", [2, 3, 5]), ("skip-all", [2, 3])],
)
def test_duplicate_modes(tmp_path: Path, mode: str, rows: list[int]) -> None:
    f = tmp_path / "a.csv"
    f.write_text(EXAMPLE_A, encoding="utf-8")
    pts = list(iter_import_points(str(f), _options(duplicates=mode), "EPSG:32635", "EPSG:32635"))
    assert [p.row for p in pts] == rows
    a = analyse_csv(str(f), _options(duplicates=mode), "EPSG:32635", "EPSG:32635")
    assert a["willImport"] == len(rows)


def test_attributes_keep_column_names_and_skip_empty_values(tmp_path: Path) -> None:
    f = tmp_path / "a.csv"
    f.write_text(EXAMPLE_A, encoding="utf-8")
    first, *_, last = iter_import_points(str(f), _options(), "EPSG:32635", "EPSG:32635")
    assert first.attributes == {"PointID": "P001", "Description": "Manhole"}
    assert (first.x, first.y, first.z) == (468250.5, 4721500.25, 125.4)
    assert last.z is None


def test_semicolon_decimal_comma_windows_1251(tmp_path: Path) -> None:
    f = tmp_path / "b.txt"
    f.write_bytes("ID;X;Y;Z;Код\n101;468250,50;4721500,25;125,40;Шахта\n".encode("cp1251"))
    o = _options(encoding="windows-1251", delimiter=";", decimal=",", names=["ID", "X", "Y", "Z", "Код"])
    (p,) = iter_import_points(str(f), o, "EPSG:32635", "EPSG:32635")
    assert (p.x, p.y, p.z) == (468250.5, 4721500.25, 125.4)
    assert p.attributes == {"ID": "101", "Код": "Шахта"}


def test_lon_lat_with_dms_is_transformed_with_proj(tmp_path: Path) -> None:
    f = tmp_path / "c.txt"
    f.write_text("Name\tLongitude\tLatitude\nPoint1\t24°44'42.4\"E\t42.1352\nPoint2\t200\t42\n", encoding="utf-8")
    o = _options(delimiter="\t", columns=["id", "x", "y"], names=["Name", "Longitude", "Latitude"], dms=True)
    a = analyse_csv(str(f), o, "EPSG:4326", "EPSG:32635")
    assert (a["valid"], a["invalid"]) == (1, 1)
    assert a["errors"][0]["reason"] == "longitude must be within ±180 and latitude within ±90"
    (p,) = iter_import_points(str(f), o, "EPSG:4326", "EPSG:32635")
    ex, ey = Transformer.from_crs("EPSG:4326", "+proj=utm +zone=35 +datum=WGS84 +units=m +no_defs", always_xy=True).transform(
        24 + 44 / 60 + 42.4 / 3600, 42.1352
    )
    assert p.x == pytest.approx(ex, abs=1e-6) and p.y == pytest.approx(ey, abs=1e-6)


def test_dms_is_refused_for_a_projected_crs(tmp_path: Path) -> None:
    f = tmp_path / "c.txt"
    f.write_text("E,N\n24°44'42.4\"E,42.1352\n", encoding="utf-8")
    o = _options(columns=["x", "y"], names=["E", "N"], dms=True)
    assert analyse_csv(str(f), o, "EPSG:32635", "EPSG:32635")["invalid"] == 1


def test_swapped_axes_are_flagged_as_outside_the_crs_area(tmp_path: Path) -> None:
    f = tmp_path / "d.csv"
    # Bulgarian practice: X = northing. Read as X = easting, the points land far outside UTM 35N.
    f.write_text("X,Y\n4721500.25,468250.50\n", encoding="utf-8")
    o = _options(columns=["x", "y"], names=["X", "Y"])
    assert analyse_csv(str(f), o, "EPSG:32635", "EPSG:32635")["outsideArea"] is True
    f.write_text("X,Y\n468250.50,4721500.25\n", encoding="utf-8")
    assert analyse_csv(str(f), o, "EPSG:32635", "EPSG:32635")["outsideArea"] is False


def test_lines_across_chunks_and_line_endings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import wcad_workers.csv_import as m

    monkeypatch.setattr(m, "READ_CHUNK", 3)
    f = tmp_path / "e.csv"
    f.write_bytes("ab\r\ncd\ref\nжз\r\n".encode("utf-8"))
    assert [(n, t) for n, t, _ in iter_lines(str(f), "utf-8")] == [(1, "ab"), (2, "cd"), (3, "ef"), (4, "жз")]
    f.write_bytes("﻿x\r\ny".encode("utf-16-le"))
    assert [t for _, t, _ in iter_lines(str(f), "utf-16le")] == ["x", "y"]


def test_duplicates_use_the_tolerance_across_cell_borders() -> None:
    d = Duplicates(0.001)
    assert d.add(0.0009, 0.0, 1) is None
    assert d.add(0.0011, 0.0, 2) == 1  # 0.2 mm away, in the next cell
    assert d.add(0.0040, 0.0, 3) is None
    assert d.groups_first == {1}


def test_repeated_column_names_stay_apart() -> None:
    assert unique_names(["Code", "code", "Note", "Code"]) == ["Code", "code (2)", "Note", "Code (3)"]


def test_error_report_sits_next_to_the_upload() -> None:
    assert error_report_path("/o/uploads/3/abc.csv") == "/o/uploads/3/abc.errors.csv"
