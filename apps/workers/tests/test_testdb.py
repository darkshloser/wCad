"""The test-database helper (wcad_workers.testdb): pure parts, no database needed."""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import pytest
from psycopg.conninfo import conninfo_to_dict

from wcad_workers.testdb import dsn_for, find_init_sql, recreate


def test_the_test_database_is_the_same_server_with_another_name():
    target = conninfo_to_dict(dsn_for("postgres://wcad:secret@postgis:5432/wcad", "wcad_test"))
    assert target == {"user": "wcad", "password": "secret", "host": "postgis", "port": "5432", "dbname": "wcad_test"}


def test_it_refuses_to_recreate_the_development_database(tmp_path):
    with pytest.raises(SystemExit, match="refusing"):
        recreate("postgres://wcad:secret@postgis:5432/wcad", "wcad", tmp_path / "init.sql")


def test_init_sql_is_found_in_the_checkout_or_the_container():
    path = find_init_sql()
    assert path is not None and path.name == "init.sql"
