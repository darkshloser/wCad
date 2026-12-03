"""
The Rust version of the import geometry helpers (`wcad_geom`, apps/workers/rust/geom), used only
when it gives exactly the same results as the Python code.

The Python functions stay the reference: importer.to_wkb / lod_geometries / bounds,
simplify.simplify and entities/geometry.tessellate_arc. On first use this module runs a fixed set
of cases through both and compares them bit for bit; any difference, a missing module or an error
means the Python code is used for the whole run, with a warning in the log.

`WCAD_RUST_GEOMETRY` (environment):
  auto  — use the module when it is installed and agrees (default);
  off   — always Python;
  check — use Python for the result but also run Rust on every row and count disagreements, to
          prove parity on a real file (slower than either alone).
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import logging
import math
import os
import random
import time
from typing import Any, Callable, Optional

log = logging.getLogger(__name__)

MODES = ("auto", "off", "check")


def mode() -> str:
    m = os.environ.get("WCAD_RUST_GEOMETRY", "auto").strip().lower()
    return m if m in MODES else "auto"


_module: Any = None
_decided = False


class Stats:
    """Time spent in the geometry helpers during an import, and check-mode disagreements."""

    def __init__(self) -> None:
        self.seconds = 0.0
        self.rows = 0
        self.mismatches = 0

    def engine(self) -> str:
        if mode() == "check" and rust() is not None:
            return "python, checked against rust"
        return "rust" if rust() is not None else "python"


stats = Stats()


def rust() -> Any:
    """The checked Rust module, or None when the Python code is to be used."""
    global _module, _decided
    if not _decided:
        _decided = True
        _module = _load()
    return _module


def reset_for_tests(module: Any = None, decided: bool = False) -> None:
    global _module, _decided
    _module = module
    _decided = decided


def _load() -> Any:
    if mode() == "off":
        log.info("import geometry: Python (WCAD_RUST_GEOMETRY=off)")
        return None
    try:
        import wcad_geom  # type: ignore[import-not-found]
    except ImportError:
        log.info("import geometry: Python (the Rust module wcad_geom is not installed)")
        return None
    try:
        problem = self_check(wcad_geom)
    except Exception as exc:  # noqa: BLE001 — any failure means: do not use it
        problem = f"error: {exc!r}"
    if problem:
        log.warning("import geometry: the Rust module disagrees with Python (%s); using Python", problem)
        return None
    log.info("import geometry: Rust (wcad_geom %s), checked against Python", getattr(wcad_geom, "VERSION", "?"))
    return wcad_geom


# ------------------------------------------------------------------------------------ the check

def _python_row(kind: str, coords: list[tuple[float, float]], srid: int):
    from .importer import lod_geometries, to_wkb

    return to_wkb(kind, coords, srid), lod_geometries(kind, coords, srid)


def check_cases(seed: int = 20261202, count: int = 150) -> list[tuple[str, list[tuple[float, float]]]]:
    """Rows shaped like real imports: survey-sized coordinates, closed rings, repeats, degenerates."""
    from .entities.geometry import tessellate_arc_py

    r = random.Random(seed)
    cases: list[tuple[str, list[tuple[float, float]]]] = [
        ("point", [(500000.123, 4600000.456)]),
        ("text", [(1.0, 2.0)]),
        ("insert", [(-0.0, 0.0)]),
        ("line", [(1.0, 1.0), (1.0, 1.0)]),
        ("line", [(0.0, 0.0), (-0.0, 0.0)]),
        ("polyline", [(5.0, 5.0)] * 6),
        ("polygon", [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0)]),
        ("polygon", [(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 0.0)]),
        ("polygon", [(0.0, 0.0), (0.5, 0.0), (0.5, 0.5)]),
        ("polyline", [(0.0, 0.0), (1e-300, 1e-300), (3e-308, 0.0), (1.0, 0.0)]),
    ]
    for _ in range(count):
        kind = r.choice(("line", "polyline", "polyline", "polygon", "circle", "arc"))
        x0 = r.uniform(300000, 700000)
        y0 = r.uniform(4400000, 4800000)
        size = 10 ** r.uniform(-2, 4)
        if kind in ("circle", "arc"):
            start = r.uniform(-7, 7)
            end = start + (2 * math.pi if kind == "circle" else r.uniform(-7, 7))
            pts = tessellate_arc_py(x0, y0, size, start, end, r.choice((0.01, 0.001, size / 3)))
        else:
            n = 2 if kind == "line" else r.randint(3, 300)
            pts = [(x0 + r.uniform(-size, size), y0 + r.uniform(-size, size)) for _ in range(n)]
            if kind == "polygon" and r.random() < 0.5:
                pts.append(pts[0])  # an explicitly closed ring: the hypot branch of simplify
            if r.random() < 0.2:
                pts.insert(r.randrange(len(pts)), pts[r.randrange(len(pts))])  # a repeated vertex
        cases.append((kind, pts))
    return cases


def arc_cases(seed: int = 20261202, count: int = 100) -> list[tuple[float, float, float, float, float, float]]:
    r = random.Random(seed + 1)
    out = [
        (0.0, 0.0, 1.0, 0.0, 2 * math.pi, 0.01),
        (0.0, 0.0, 1.0, 1.0, 1.0, 0.01),
        (0.0, 0.0, 1.0, 0.0, 1.0, 0.0),
        (0.0, 0.0, 1.0, 0.0, 1.0, -1.0),
        (0.0, 0.0, 1.0, 0.0, 1.0, 5.0),
        (5.0, 5.0, 1e-9, 0.0, 3.0, 0.01),
        (5.0, 5.0, 1e7, 0.0, 6.0, 0.01),
    ]
    for _ in range(count):
        out.append((
            r.uniform(300000, 700000),
            r.uniform(4400000, 4800000),
            10 ** r.uniform(-3, 5),
            r.uniform(-10, 10),
            r.uniform(-10, 10),
            r.choice((0.01, 0.001, 0.1, 1.0)),
        ))
    return out


def self_check(mod: Any) -> Optional[str]:
    """None when `mod` gives exactly the Python results on every case, else what differs."""
    from .entities.geometry import tessellate_arc_py
    from .entities.model import MAX_ARC_SEGMENTS
    from .importer import bounds
    from .simplify import LOD_TOLERANCES, simplify

    srid = 32635
    for i, (kind, pts) in enumerate(check_cases()):
        if mod.geometry_row(kind, pts, srid) != _python_row(kind, pts, srid):
            return f"geometry_row case {i} ({kind}, {len(pts)} points)"
        if tuple(mod.bounds(pts)) != bounds(pts):
            return f"bounds case {i}"
        for t in LOD_TOLERANCES:
            if mod.simplify(pts, t) != simplify(pts, t):
                return f"simplify case {i} at {t}"
    for i, (cx, cy, rad, s, e, tol) in enumerate(arc_cases()):
        if mod.tessellate_arc(cx, cy, rad, s, e, tol, MAX_ARC_SEGMENTS) != tessellate_arc_py(cx, cy, rad, s, e, tol):
            return f"tessellate_arc case {i}"
    hr = random.Random(7)
    for _ in range(2000):
        x, y = hr.uniform(-1, 1) * 10 ** hr.uniform(-5, 7), hr.uniform(-1, 1) * 10 ** hr.uniform(-5, 7)
        if mod.hypot(x, y) != math.hypot(x, y):
            return f"hypot({x!r}, {y!r})"
    try:
        mod.geometry_row("line", [], srid)
        return "no error for a geometry without coordinates"
    except ValueError:
        pass
    return None


# ------------------------------------------------------------------------------------ use

def geometry_row(kind: str, coords: list[tuple[float, float]], srid: int, python: Callable[[], Any]):
    """(geom, lods) for one row; `python()` computes the reference result."""
    t0 = time.perf_counter()
    mod = rust()
    try:
        if mod is None:
            return python()
        if mode() != "check":
            return mod.geometry_row(kind, coords, srid)
        expected = python()
        try:
            got = mod.geometry_row(kind, coords, srid)
        except Exception:  # noqa: BLE001 — a difference like any other
            got = None
        if got != expected:
            stats.mismatches += 1
            if stats.mismatches <= 10:
                log.warning("Rust geometry differs from Python for a %s with %s points", kind, len(coords))
        return expected
    finally:
        stats.seconds += time.perf_counter() - t0
        stats.rows += 1
