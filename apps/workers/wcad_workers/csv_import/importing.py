"""
csv-import: the same pass, writing the points that passed into the project in batches.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

from typing import Any, Iterator
import psycopg
from ..entities import MappedEntity

from .values import BATCH_SIZE, iter_lines
from .rows import CsvPoint, Duplicates, PointReader, _header_skip


# ------------------------------------------------------------------------------------ import


def iter_import_points(path: str, options: dict[str, Any], source_crs: str, target_crs: str) -> Iterator[CsvPoint]:
    """The points an import writes: valid ones, filtered by the duplicate rule."""
    mode = options.get("duplicates", "keep-all")
    tolerance = float(options.get("tolerance", 0.001))
    skip_rows: set[int] = set()
    if mode == "skip-all":
        # The first point of a group is only known to be one once a later point matches it.
        pre = PointReader(options, source_crs, target_crs)
        d = Duplicates(tolerance)
        for line_no, line, _ in _header_skip(iter_lines(path, options["encoding"]), options.get("header", True)):
            r = pre.read(line_no, line)
            if isinstance(r, CsvPoint):
                d.add(r.x, r.y, r.row)
        skip_rows = d.groups_first
    reader = PointReader(options, source_crs, target_crs)
    dups = Duplicates(tolerance) if mode != "keep-all" else None
    for line_no, line, _ in _header_skip(iter_lines(path, options["encoding"]), options.get("header", True)):
        r = reader.read(line_no, line)
        if not isinstance(r, CsvPoint):
            continue
        if dups is not None and (dups.add(r.x, r.y, r.row) is not None or r.row in skip_rows):
            continue
        yield r


def import_csv_points(
    conn: psycopg.Connection,
    path: str,
    options: dict[str, Any],
    source_crs: str,
    target_crs: str,
    project_id: int,
    import_id: int,
    *,
    start_index: int = 0,
    on_batch=None,
) -> tuple[int, list[str]]:
    """Writes the points (resuming after `start_index` written ones). Returns (written, layers created)."""
    from ..importer import LayerCache, Row, _copy_batch

    srid = int(target_crs.split(":")[1])
    layers = LayerCache(conn, project_id, match_existing=True)
    layer_id = layers.id_for(str(options["layer"]))
    conn.commit()
    written = 0
    batch: list[Row] = []

    def flush() -> None:
        nonlocal batch, written
        if not batch:
            return
        with conn.cursor() as cur:
            _copy_batch(cur, batch, project_id, srid, import_id)
            written += len(batch)
            if on_batch is not None:
                on_batch(start_index + written, cur)
        conn.commit()
        batch = []

    for i, p in enumerate(iter_import_points(path, options, source_crs, target_crs)):
        if i < start_index:
            continue
        entity = MappedEntity(
            "point",
            str(options["layer"]),
            [(p.x, p.y)],
            z_values=[p.z] if p.z is not None else None,
            metadata=p.attributes or None,
        )
        batch.append(Row(entity=entity, layer_id=layer_id))
        if len(batch) >= BATCH_SIZE:
            flush()
    flush()
    return start_index + written, list(layers.created)
