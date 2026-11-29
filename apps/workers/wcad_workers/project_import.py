"""
Jobs of "Import into the current project" (knowledge/import-into-project-spec.md): the quick scan,
the import itself and its undo. The API queues them (migration 005 functions, which check the
user's rights); this module runs them as the owner role and keeps the `imports` row current.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

import json
import logging
import os
import re
import time
from typing import Any, Optional

import psycopg

from . import tiles_client
from .analyse import layer_plan, scan_dxf
from .importer import import_dxf, update_project_extent
from .queue import Job, JobQueue
from .reproject import make_reprojector

log = logging.getLogger(__name__)

UNDO_BATCH = 50_000
# The report suggests `wcad.ps1 optimize` when an import grew the project by more than this.
OPTIMIZE_SUGGESTION_SHARE = 0.2


def delete_files_when_done() -> bool:
    """IMPORT_DELETE_FILE_ON_SUCCESS (default on): delete the upload once the import succeeded or was cancelled."""
    return os.environ.get("IMPORT_DELETE_FILE_ON_SUCCESS", "true").strip().lower() not in ("false", "0", "no", "off")


def release_file(conn: psycopg.Connection, import_id: int, path: str) -> bool:
    """
    Deletes an import's uploaded file (import spec §2.7), then records that it is gone.

    In that order, so a file can never be orphaned: if removing it fails, `file_path` stays set and
    the hourly retention clean-up deletes it later. Returns True when the file is gone.
    """
    if not delete_files_when_done() or not path:
        return False
    try:
        os.remove(path)
    except FileNotFoundError:
        pass
    except OSError as exc:
        log.warning("could not delete the upload of import %s (%s); retention will: %s", import_id, path, exc)
        return False
    # A CSV check's error report lives next to the upload and goes with it (spec §8.3).
    try:
        os.remove(re.sub(r"\.(csv|dxf)$", "", path) + ".errors.csv")
    except FileNotFoundError:
        pass
    except OSError as exc:
        log.warning("could not delete the upload of import %s (%s); retention will: %s", import_id, path, exc)
        return False
    with conn.cursor() as cur:
        cur.execute("UPDATE imports SET file_path = NULL WHERE id = %s", (import_id,))
    conn.commit()
    return True


class ImportCancelled(Exception):
    """The user cancelled a running import; raised between batches."""


def _set_import(conn: psycopg.Connection, import_id: int, **fields: Any) -> None:
    sets = ", ".join(f"{k} = %s" for k in fields)
    values = [json.dumps(v) if isinstance(v, (dict, list)) else v for v in fields.values()]
    with conn.cursor() as cur:
        cur.execute(f"UPDATE imports SET {sets} WHERE id = %s", (*values, import_id))
    conn.commit()


def _import_row(conn: psycopg.Connection, import_id: int) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT status, cancel_requested, analysis, report FROM imports WHERE id = %s",
            (import_id,),
        )
        row = cur.fetchone()
    if row is None:
        raise RuntimeError(f"import {import_id} not found")
    return {"status": row[0], "cancel_requested": row[1], "analysis": row[2], "report": row[3]}


def _box(text: Optional[str]) -> Optional[tuple[float, float, float, float]]:
    """'BOX(x0 y0,x1 y1)' -> (x0, y0, x1, y1)."""
    if not text:
        return None
    inner = text[text.index("(") + 1 : text.rindex(")")]
    a, b = inner.split(",")
    x0, y0 = (float(v) for v in a.split())
    x1, y1 = (float(v) for v in b.split())
    return (x0, y0, x1, y1)


# ---------------------------------------------------------------------------------- analyse


def run_analyse_job(conn: psycopg.Connection, queue: JobQueue, job: Job) -> dict:
    import_id = int(job.params["import_id"])
    analysis = scan_dxf(job.source_uri)
    with conn.cursor() as cur:
        cur.execute("SELECT name FROM layers WHERE project_id = %s ORDER BY id", (job.project_id,))
        project_layers = [str(r[0]) for r in cur.fetchall()]
    analysis["layers"] = layer_plan(analysis["layers"], project_layers)
    with conn.cursor() as cur:
        cur.execute(
            "UPDATE imports SET analysis = %s, status = 'ready' WHERE id = %s AND status = 'analysing'",
            (json.dumps(analysis), import_id),
        )
    conn.commit()
    queue.succeed(job.id, imported=0, total=analysis["objects"])
    log.info("import %s analysed: %s objects, %s layers", import_id, f"{analysis['objects']:,}", len(analysis["layers"]))
    return {"project_id": job.project_id, "import_id": import_id, "kind": "analyse", "objects": analysis["objects"]}


# ---------------------------------------------------------------------------------- import


def run_project_import_job(conn: psycopg.Connection, queue: JobQueue, job: Job) -> dict:
    params = job.params
    import_id = int(params["import_id"])
    project_id = int(job.project_id)
    state = _import_row(conn, import_id)
    if state["status"] not in ("queued", "running"):
        # Cancelled while it waited in the queue.
        queue.succeed(job.id, imported=0)
        return {"project_id": project_id, "import_id": import_id, "kind": "import", "skipped": state["status"]}

    started = time.time()
    _set_import(conn, import_id, status="running")
    total = int((state["analysis"] or {}).get("objects", 0))
    if total:
        with conn.cursor() as cur:
            cur.execute("UPDATE import_jobs SET entities_total = %s WHERE id = %s", (total, job.id))
        conn.commit()

    source_crs = str(params.get("source_crs") or params.get("target_crs"))
    target_crs = str(params["target_crs"])
    srid = int(target_crs.split(":")[1])
    reprojector = make_reprojector(source_crs, target_crs)
    with conn.cursor() as cur:
        cur.execute("SELECT Box2D(extent::geometry)::text FROM projects WHERE id = %s", (project_id,))
        old_extent = (cur.fetchone() or [None])[0]

    start_index = int(job.checkpoint.get("imported", 0)) if job.resuming else 0

    def on_batch(imported: int, seen: int, cur: psycopg.Cursor) -> None:
        queue.checkpoint(job.id, "entities", {"imported": start_index + imported, "seen": seen}, start_index + imported, cursor=cur)
        cur.execute("SELECT cancel_requested FROM imports WHERE id = %s", (import_id,))
        if cur.fetchone()[0]:
            raise ImportCancelled()

    try:
        result = import_dxf(
            conn,
            job.source_uri,
            project_id,
            srid,
            start_index=start_index,
            on_batch=on_batch,
            import_id=import_id,
            reprojector=reprojector,
            with_attributes=bool(params.get("attributes", True)),
            match_layers=True,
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
        return {"project_id": project_id, "import_id": import_id, "kind": "import", "cancelled": True}

    report = result.report
    if not report.reconciles():
        raise RuntimeError(
            f"entities seen ({report.total}) != mapped ({report.mapped}) + unsupported "
            f"({report.unsupported_total}) + failed ({report.failed_total})"
        )

    new_extent = update_project_extent(conn, project_id)
    import_box = _finish_change(conn, project_id, import_id)

    with conn.cursor() as cur:
        cur.execute("SELECT reltuples::bigint FROM pg_class WHERE relname = %s", (f"elements_p{project_id}",))
        estimated = int((cur.fetchone() or [0])[0] or 0)
    imported = start_index + result.imported
    summary = report.summary()
    final = {
        "imported": imported,
        "seen": report.total,
        "unsupported": summary["unsupported"],
        "failed": summary["failed"],
        "errors": summary["errors"],
        "degraded": result.degraded,
        "withAttributes": report.with_attributes,
        "attributeErrors": report.attribute_errors,
        "textFormattingDropped": report.text_formatting_dropped,
        "unreadableTexts": report.unreadable_texts,
        "attributesImported": bool(params.get("attributes", True)),
        "transformation": {"from": source_crs, "to": target_crs} if reprojector else None,
        "curvesAsPolylines": reprojector.curves_as_polylines if reprojector else 0,
        "layersCreated": result.layers_created,
        "blocks": result.blocks,
        # Block-management spec §1, §3: blocks inside blocks left out (not supported), MINSERT
        # grids expanded, references with ATTRIB values.
        "nestedBlocks": {"definitions": result.nested_definitions, "references": result.nested_references},
        "minserts": report.minserts,
        "minsertCopies": report.minserts + report.minsert_extra,
        "withBlockAttributes": result.with_block_attributes,
        "instances": result.instances,
        "extent": list(import_box) if import_box else None,
        "gridChanged": (old_extent or None) != (new_extent or None),
        "suggestOptimize": estimated > 0 and imported > OPTIMIZE_SUGGESTION_SHARE * max(estimated - imported, 1),
        "durationSeconds": round(time.time() - started, 1),
    }
    _set_import(conn, import_id, status="succeeded", finished_at="now", report=final)
    # Only now that the result is saved: a crash before this point resumes from the file.
    release_file(conn, import_id, job.source_uri)
    unsupported_detail = {**report.unsupported, **{f"{k} (failed)": v for k, v in report.failed.items()}}
    queue.succeed(
        job.id,
        imported=imported,
        unsupported=report.unsupported_total + report.failed_total,
        unsupported_detail=unsupported_detail,
        total=report.total,
    )
    log.info("import %s into project %s: %s objects in %.0fs", import_id, project_id, f"{imported:,}", final["durationSeconds"])
    return {"project_id": project_id, "import_id": import_id, "kind": "import", "imported": imported}


def refresh_data_extent(conn: psycopg.Connection, project_id: int) -> None:
    """Exact extent of the project's live objects, for Zoom to data (migration 007). Best-effort."""
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT wcad_refresh_data_extent(%s)", (project_id,))
        conn.commit()
    except psycopg.Error as exc:
        conn.rollback()
        log.warning("data extent not refreshed for project %s: %s", project_id, exc)


def _finish_change(conn: psycopg.Connection, project_id: int, import_id: int) -> Optional[tuple[float, float, float, float]]:
    """
    One bulk change (open clients reload), then the tile service refreshes the import's area —
    re-reading the extent, so a grown project gets its new tile grid.
    """
    refresh_data_extent(conn, project_id)
    with conn.cursor() as cur:
        cur.execute(
            "SELECT ST_Extent(geom)::text FROM elements WHERE project_id = %s AND import_id = %s",
            (project_id, import_id),
        )
        box = _box((cur.fetchone() or [None])[0])
        cur.execute("SELECT wcad_log_bulk_change(%s)", (project_id,))
    conn.commit()
    tiles_client.after_change(project_id, box)
    return box


# ---------------------------------------------------------------------------------- undo


def remove_import_objects(
    conn: psycopg.Connection,
    queue: JobQueue,
    job: Job,
    project_id: int,
    import_id: int,
    keep_edited: bool,
) -> tuple[int, int]:
    """
    Soft-deletes an import's live objects in batches (like a user's delete: history and change log
    stay meaningful). With `keep_edited`, objects edited since the import (version > 1) stay.
    Returns (removed, kept).
    """
    edited_filter = "AND version = 1" if keep_edited else ""
    removed = 0
    while True:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                WITH victims AS (
                  SELECT id FROM elements
                   WHERE project_id = %s AND import_id = %s AND deleted_at IS NULL {edited_filter}
                   LIMIT {UNDO_BATCH}
                )
                UPDATE elements e SET deleted_at = now(), version = e.version + 1
                  FROM victims v
                 WHERE e.project_id = %s AND e.id = v.id
                """,
                (project_id, import_id, project_id),
            )
            n = cur.rowcount
        conn.commit()
        removed += n
        queue.heartbeat(job.id)
        if n < UNDO_BATCH:
            break
    kept = 0
    if keep_edited:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT count(*) FROM elements WHERE project_id = %s AND import_id = %s AND deleted_at IS NULL",
                (project_id, import_id),
            )
            kept = int(cur.fetchone()[0])
    return removed, kept


def run_undo_job(conn: psycopg.Connection, queue: JobQueue, job: Job) -> dict:
    import_id = int(job.params["import_id"])
    keep_edited = bool(job.params.get("keep_edited", False))
    project_id = int(job.project_id)
    started = time.time()
    removed, kept = remove_import_objects(conn, queue, job, project_id, import_id, keep_edited)
    refresh_data_extent(conn, project_id)
    with conn.cursor() as cur:
        cur.execute("SELECT wcad_log_bulk_change(%s)", (project_id,))
        cur.execute("SELECT report FROM imports WHERE id = %s", (import_id,))
        report = (cur.fetchone() or [None])[0] or {}
    conn.commit()
    tiles_client.after_change(project_id, tuple(report["extent"]) if report.get("extent") else None)
    report["undo"] = {"removed": removed, "kept": kept, "keepEdited": keep_edited, "durationSeconds": round(time.time() - started, 1)}
    _set_import(conn, import_id, status="undone", undone_at="now", report=report)
    queue.succeed(job.id, imported=removed)
    log.info("import %s undone: %s removed, %s kept", import_id, f"{removed:,}", f"{kept:,}")
    return {"project_id": project_id, "import_id": import_id, "kind": "undo", "removed": removed}


# ---------------------------------------------------------------------------------- failures


def record_failure(conn: psycopg.Connection, job: Job, error: str, job_status: str) -> None:
    """A job that will not be retried leaves its import in a final, visible state."""
    if job_status != "dead" or "import_id" not in job.params:
        return
    import_id = int(job.params["import_id"])
    status = {
        "dxf-analyse": "analysis_failed",
        "csv-analyse": "analysis_failed",
        "dxf-import": "failed",
        "csv-import": "failed",
        "import-undo": "succeeded",
    }.get(job.kind)
    if status is None:
        return
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE imports
               SET status = %s,
                   finished_at = COALESCE(finished_at, now()),
                   report = COALESCE(report, '{}'::jsonb) || jsonb_build_object('error', %s::text)
             WHERE id = %s
            """,
            (status, error, import_id),
        )
    conn.commit()
