"""
A fresh test database for the worker suites, so they never touch the development data.

    python -m wcad_workers.testdb pytest -q

Drops and recreates `wcad_test` (WCAD_TEST_DB) on the server DATABASE_URL points at, builds the
baseline (`init.sql`) and applies every migration, then runs the given command with DATABASE_URL
pointing at the test database. The suites truncate the job queue and create and delete projects;
against the development database that emptied its queue and could clear import history.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from typing import Optional

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo

from .migrate import migrate

log = logging.getLogger("wcad_workers.testdb")

DEFAULT_TEST_DB = "wcad_test"


def find_init_sql() -> Optional[Path]:
    """WCAD_INIT_SQL, the container mount /init.sql (docker-compose.yml), or the repo checkout."""
    explicit = os.environ.get("WCAD_INIT_SQL")
    candidates = [Path(explicit)] if explicit else []
    candidates.append(Path("/init.sql"))
    # Walk up rather than parents[N]: in the container this file is /app/wcad_workers/testdb.py.
    candidates.extend(p / "docker" / "postgis" / "init.sql" for p in Path(__file__).resolve().parents)
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def dsn_for(dsn: str, name: str) -> str:
    """The same server and credentials, another database."""
    return make_conninfo(dsn, dbname=name)


def recreate(dsn: str, name: str, init_sql: Path) -> str:
    """Drops and recreates the test database, builds the baseline and migrates it. Returns its DSN."""
    if name == conninfo_to_dict(dsn).get("dbname"):
        raise SystemExit(f"refusing to recreate {name}: it is the database DATABASE_URL points at")
    with psycopg.connect(dsn, autocommit=True) as admin:
        admin.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    target = dsn_for(dsn, name)
    with psycopg.connect(target) as conn:
        conn.execute(init_sql.read_text(encoding="utf-8"))
        conn.commit()
    code = migrate(target)
    if code != 0:
        raise SystemExit(f"migrating {name} failed ({code})")
    return target


def main(argv: list[str]) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    dsn = os.environ["DATABASE_URL"]
    name = os.environ.get("WCAD_TEST_DB", DEFAULT_TEST_DB)
    init_sql = find_init_sql()
    if init_sql is None:
        log.error("init.sql not found (mount it at /init.sql or set WCAD_INIT_SQL)")
        return 2
    target = recreate(dsn, name, init_sql)
    log.info("test database %s ready", name)
    if not argv:
        return 0
    os.environ["DATABASE_URL"] = target
    os.execvp(argv[0], argv)
    return 0  # not reached


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
