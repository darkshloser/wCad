"""
The Rust import geometry module (apps/workers/rust/geom) against the Python reference, and the
rules for when it is used (wcad_workers/native.py).

The parity tests run only where the module is installed (the workers image builds it); the rest
run everywhere, with a stand-in module.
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
import random
import types

import pytest
from conftest import fixture_path

from wcad_workers import native
from wcad_workers.entities.geometry import tessellate_arc, tessellate_arc_py
from wcad_workers.entities.model import MAX_ARC_SEGMENTS
from wcad_workers.importer import bounds, geometry_row, lod_geometries, to_wkb
from wcad_workers.simplify import simplify

try:
    import wcad_geom  # type: ignore[import-not-found]
except ImportError:
    wcad_geom = None

needs_module = pytest.mark.skipif(wcad_geom is None, reason="Rust module wcad_geom not installed (built in the workers image)")


def python_twin(**override):
    """A stand-in for wcad_geom that calls the Python reference (optionally with one function changed)."""
    funcs = dict(
        geometry_row=lambda kind, coords, srid: (to_wkb(kind, coords, srid), lod_geometries(kind, coords, srid)),
        simplify=simplify,
        bounds=bounds,
        tessellate_arc=lambda cx, cy, r, s, e, t, _max: tessellate_arc_py(cx, cy, r, s, e, t),
        hypot=math.hypot,
        VERSION=0,
    )
    funcs.update(override)
    return types.SimpleNamespace(**funcs)


@pytest.fixture(autouse=True)
def fresh_choice(monkeypatch):
    monkeypatch.delenv("WCAD_RUST_GEOMETRY", raising=False)
    native.reset_for_tests()
    native.stats = native.Stats()
    yield
    native.reset_for_tests()


# ------------------------------------------------------------------------------------ the rules

def test_an_identical_module_passes_the_check():
    assert native.self_check(python_twin()) is None


def test_one_different_byte_fails_the_check():
    def off_by_one(kind, coords, srid):
        geom, lods = to_wkb(kind, coords, srid), lod_geometries(kind, coords, srid)
        return geom[:-1] + bytes([geom[-1] ^ 1]), lods

    assert "geometry_row" in native.self_check(python_twin(geometry_row=off_by_one))


def test_a_different_last_bit_in_an_arc_fails_the_check():
    def nudged(cx, cy, r, s, e, t, _max):
        pts = tessellate_arc_py(cx, cy, r, s, e, t)
        x, y = pts[1]
        return [pts[0], (math.nextafter(x, math.inf), y), *pts[2:]]

    assert "tessellate_arc" in native.self_check(python_twin(tessellate_arc=nudged))


def test_off_mode_uses_python_without_looking(monkeypatch):
    monkeypatch.setenv("WCAD_RUST_GEOMETRY", "off")
    assert native.rust() is None


def test_without_the_module_python_is_used_and_results_are_unchanged():
    native.reset_for_tests(None, decided=True)
    pts = [(0.0, 0.0), (5.0, 0.2), (10.0, 0.0)]
    assert geometry_row("polyline", pts, 32635) == (to_wkb("polyline", pts, 32635), lod_geometries("polyline", pts, 32635))
    assert tessellate_arc(0.0, 0.0, 1.0, 0.0, 1.0) == tessellate_arc_py(0.0, 0.0, 1.0, 0.0, 1.0)
    assert native.stats.engine() == "python"


def test_check_mode_stores_python_and_counts_differences(monkeypatch):
    monkeypatch.setenv("WCAD_RUST_GEOMETRY", "check")
    native.reset_for_tests(python_twin(geometry_row=lambda k, c, s: (b"x", [None, None, None])), decided=True)
    pts = [(0.0, 0.0), (1.0, 1.0)]
    assert geometry_row("line", pts, 32635) == (to_wkb("line", pts, 32635), lod_geometries("line", pts, 32635))
    assert native.stats.mismatches == 1
    assert native.stats.rows == 1


def test_errors_stay_errors():
    native.reset_for_tests(python_twin(), decided=True)
    with pytest.raises(ValueError):
        geometry_row("line", [], 32635)


# ------------------------------------------------------------------------------------ parity (real module)

@needs_module
def test_the_rust_module_passes_the_check():
    assert native.self_check(wcad_geom) is None


@needs_module
def test_rust_is_chosen_when_installed():
    assert native.rust() is wcad_geom


@needs_module
def test_rust_simplify_matches_the_typescript_reference_cases():
    fixture = fixture_path("simplify-cases.json")
    if fixture is None:
        pytest.skip("simplify-cases.json missing; run `wcad.ps1 fixtures`")
    for case in json.loads(fixture.read_text(encoding="utf-8"))["cases"]:
        pts = [(p[0], p[1]) for p in case["input"]]
        assert wcad_geom.simplify(pts, case["tolerance"]) == simplify(pts, case["tolerance"]), case["name"]


@needs_module
def test_rust_hypot_is_pythons():
    r = random.Random(3)
    for _ in range(200_000):
        x, y = r.uniform(-1, 1) * 10 ** r.uniform(-300, 300), r.uniform(-1, 1) * 10 ** r.uniform(-300, 300)
        assert wcad_geom.hypot(x, y) == math.hypot(x, y), (x, y)
    for x, y in [(0.0, 0.0), (-0.0, 3.0), (math.inf, math.nan), (math.nan, 1.0), (5e-324, 5e-324), (1e308, 1e308)]:
        got, want = wcad_geom.hypot(x, y), math.hypot(x, y)
        assert got == want or (math.isnan(got) and math.isnan(want)), (x, y)


@needs_module
def test_rust_rows_match_on_many_random_shapes():
    for i, (kind, pts) in enumerate(native.check_cases(seed=99, count=3000)):
        assert wcad_geom.geometry_row(kind, pts, 2154) == (to_wkb(kind, pts, 2154), lod_geometries(kind, pts, 2154)), i


@needs_module
def test_rust_arcs_match_bit_for_bit():
    for case in native.arc_cases(seed=99, count=3000):
        assert wcad_geom.tessellate_arc(*case, MAX_ARC_SEGMENTS) == tessellate_arc_py(*case), case


@needs_module
def test_rust_accepts_lists_and_rejects_bad_points():
    assert wcad_geom.bounds([[1.0, 2.0], (3, 4)]) == (1.0, 2.0, 3.0, 4.0)
    with pytest.raises(ValueError):
        wcad_geom.bounds([(1.0, 2.0, 3.0)])
