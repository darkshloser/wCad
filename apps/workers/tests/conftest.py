"""
Shared test setup for the worker suites.

The one job here is locating the fixtures directory, which is genuinely not the same place in
every context this test suite runs:

  * repo checkout / CI  — apps/workers/tests/… with fixtures/ three levels up
  * inside the container — apps/workers is mounted at /app, and fixtures at /fixtures

Hardcoding `parents[3]` works for the first and walks off the filesystem root in the second.
Resolving it once, here, keeps that knowledge out of every individual test.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

import pytest

# A fixtures directory is identified by its manifest, not by its name alone, so an unrelated
# directory called "fixtures" cannot be mistaken for the real one.
MANIFEST = "manifest.json"


def _candidates() -> list[Path]:
    found: list[Path] = []

    override = os.environ.get("WCAD_FIXTURES")
    if override:
        found.append(Path(override))

    # Walk up from this file: covers the repo checkout and any nesting depth.
    here = Path(__file__).resolve()
    found.extend(parent / "fixtures" for parent in here.parents)

    # The container mount.
    found.append(Path("/fixtures"))
    return found


def find_fixtures_dir() -> Optional[Path]:
    for candidate in _candidates():
        try:
            if (candidate / MANIFEST).is_file():
                return candidate
        except OSError:
            continue
    return None


FIXTURES_DIR: Optional[Path] = find_fixtures_dir()


def fixture_path(name: str) -> Optional[Path]:
    """Absolute path to a named fixture, or None when the fixture set is not present."""
    if FIXTURES_DIR is None:
        return None
    path = FIXTURES_DIR / name
    return path if path.exists() else None


# The TypeScript storage contract: packages/store-contract in a checkout, mounted read-only at
# /store-contract in the container. Its test-data/ holds the cases both languages run.
CONTRACT = "packages/store-contract"
CONTRACT_MOUNT = Path("/store-contract")


def contract_file(relative: str) -> Optional[Path]:
    """A file of packages/store-contract (e.g. "src/kinds.ts"), in a checkout or the container."""
    here = Path(__file__).resolve()
    for candidate in [parent / CONTRACT / relative for parent in here.parents] + [CONTRACT_MOUNT / relative]:
        if candidate.is_file():
            return candidate
    return None


def shared_case(name: str) -> Path:
    """Path to a shared test-case file (packages/store-contract/test-data)."""
    path = contract_file(f"test-data/{name}")
    if path is None:
        raise FileNotFoundError(f"shared test cases {name} not found ({CONTRACT}/test-data or {CONTRACT_MOUNT}/test-data)")
    return path


requires_fixtures = pytest.mark.skipif(
    FIXTURES_DIR is None,
    reason="fixture set not found; run `wcad.ps1 fixtures` (or set WCAD_FIXTURES)",
)


@pytest.fixture(scope="session")
def fixtures_dir() -> Path:
    if FIXTURES_DIR is None:
        pytest.skip("fixture set not found; run `wcad.ps1 fixtures` (or set WCAD_FIXTURES)")
    return FIXTURES_DIR
