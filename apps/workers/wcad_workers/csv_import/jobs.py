"""
The two queue jobs, csv-analyse and csv-import.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import json
import os
import re
import time
import psycopg
from ..queue import Job, JobQueue

from .values import log
from .analyse import analyse_csv
from .importing import import_csv_points


# ------------------------------------------------------------------------------------ jobs


def error_report_path(source_uri: str) -> str:
    return re.sub(r"\.(csv|dxf)$", "", source_uri) + ".errors.csv"


def run_csv_analyse_job(conn: psycopg.Connection, queue: JobQueue, job: Job) -> dict:
    params = job.params
    import_id = int(params["import_id"])
    with conn.cursor() as cur:
        cur.execute("UPDATE import_jobs SET entities_total = %s WHERE id = %s", (os.path.getsize(job.source_uri), job.id))
    conn.commit()

    def progress(done: int) -> None:
        queue.checkpoint(job.id, "checking", {}, done)

    analysis = analyse_csv(
        job.source_uri,
        params["options"],
        str(params["source_crs"]),
        str(params["target_crs"]),
        error_report=error_report_path(job.source_uri),
        on_progress=progress,
    )
    with conn.cursor() as cur:
        cur.execute("SELECT name FROM layers WHERE project_id = %s", (job.project_id,))
        from ..importer import layer_key

        existing = {layer_key(r[0]) for r in cur.fetchall()}
        analysis["layerIsNew"] = layer_key(str(params["options"]["layer"])) not in existing
        # Only the newest check counts: a check replaced by one with other options writes nothing.
        cur.execute(
            "UPDATE imports SET analysis = %s, status = 'ready' WHERE id = %s AND status = 'analysing' AND analyse_job_id = %s",
            (json.dumps(analysis), import_id, job.id),
        )
    conn.commit()
    queue.succeed(job.id, imported=analysis["valid"], total=analysis["records"])
    log.info(
        "import %s checked: %s records, %s valid, %s invalid, %s duplicates",
        import_id, f"{analysis['records']:,}", f"{analysis['valid']:,}", f"{analysis['invalid']:,}", f"{analysis['duplicates']:,}",
    )
    return {"project_id": job.project_id, "import_id": import_id, "kind": "csv-analyse", "valid": analysis["valid"]}


def run_csv_import_job(conn: psycopg.Connection, queue: JobQueue, job: Job) -> dict:
    from ..importer import update_project_extent
    from ..project_import import (
        ImportCancelled,
        _finish_change,
        _import_row,
        _set_import,
        release_file,
        remove_import_objects,
    )

    params = job.params
    import_id = int(params["import_id"])
    project_id = int(job.project_id)
    state = _import_row(conn, import_id)
    if state["status"] not in ("queued", "running"):
        queue.succeed(job.id, imported=0)
        return {"project_id": project_id, "import_id": import_id, "kind": "csv-import", "skipped": state["status"]}

    started = time.time()
    _set_import(conn, import_id, status="running")
    analysis = state["analysis"] or {}
    total = int(analysis.get("willImport", 0))
    with conn.cursor() as cur:
        cur.execute("UPDATE import_jobs SET entities_total = %s WHERE id = %s", (total, job.id))
    conn.commit()
    options = params["options"]
    source_crs, target_crs = str(params["source_crs"]), str(params["target_crs"])
    with conn.cursor() as cur:
        cur.execute("SELECT Box2D(extent::geometry)::text FROM projects WHERE id = %s", (project_id,))
        old_extent = (cur.fetchone() or [None])[0]
    start_index = int(job.checkpoint.get("imported", 0)) if job.resuming else 0

    def on_batch(written: int, cur: psycopg.Cursor) -> None:
        queue.checkpoint(job.id, "points", {"imported": written}, written, cursor=cur)
        cur.execute("SELECT cancel_requested FROM imports WHERE id = %s", (import_id,))
        if cur.fetchone()[0]:
            raise ImportCancelled()

    try:
        written, layers_created = import_csv_points(
            conn, job.source_uri, options, source_crs, target_crs, project_id, import_id,
            start_index=start_index, on_batch=on_batch,
        )
    except ImportCancelled:
        conn.rollback()
        removed, _ = remove_import_objects(conn, queue, job, project_id, import_id, keep_edited=False)
        _finish_change(conn, project_id, import_id)
        _set_import(
            conn, import_id, status="cancelled", finished_at="now",
            report={"cancelled": True, "removed": removed, "durationSeconds": round(time.time() - started, 1)},
        )
        release_file(conn, import_id, job.source_uri)
        queue.succeed(job.id, imported=0)
        return {"project_id": project_id, "import_id": import_id, "kind": "csv-import", "cancelled": True}

    new_extent = update_project_extent(conn, project_id)
    import_box = _finish_change(conn, project_id, import_id)
    final = {
        "format": "csv",
        "imported": written,
        "records": analysis.get("records"),
        "invalid": analysis.get("invalid", 0),
        "duplicates": analysis.get("duplicates", 0),
        "duplicateMode": options.get("duplicates", "keep-all"),
        "layer": options.get("layer"),
        "layersCreated": layers_created,
        "transformation": {"from": source_crs, "to": target_crs} if source_crs != target_crs else None,
        "extent": list(import_box) if import_box else None,
        "gridChanged": (old_extent or None) != (new_extent or None),
        "durationSeconds": round(time.time() - started, 1),
    }
    _set_import(conn, import_id, status="succeeded", finished_at="now", report=final)
    release_file(conn, import_id, job.source_uri)
    queue.succeed(job.id, imported=written, total=total)
    log.info("csv import %s into project %s: %s points in %.0fs", import_id, project_id, f"{written:,}", final["durationSeconds"])
    return {"project_id": project_id, "import_id": import_id, "kind": "csv-import", "imported": written}
