"""
Import job runner — the queue and the importer joined together.

The interesting part is where the checkpoint is written: inside the importer's per-batch
transaction, via the `on_batch` hook. That is what makes a killed worker safe. The queue's record
of progress and the rows that progress refers to are the same commit, so there is no window in
which one exists without the other.

Reconciliation is enforced here rather than left to a test: a job whose numbers do not add up
fails loudly instead of reporting success over quietly incomplete data.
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
from typing import Optional

import psycopg

from .importer import import_dxf, update_project_extent
from .queue import Job, JobQueue

log = logging.getLogger(__name__)

DEFAULT_SRID = int(os.environ.get("PROJECT_SRID", "32635"))


def finish_import(conn: psycopg.Connection, project_id: int) -> None:
    """
    After the rows are in (knowledge/performance-and-sync-spec.md, K and O):

    - logs one bulk change, so every open client reloads instead of applying millions of changes;
    - rewrites the project's rows in map order and refreshes planner statistics. This locks the
      project's objects while it runs, which is fine here: nobody is using a project mid-import.

    Each step is best-effort: a database without migration 004 still imports.
    """
    for sql, what in (
        ("SELECT wcad_refresh_data_extent(%s)", "data extent"),
        ("SELECT wcad_log_bulk_change(%s)", "change log"),
        ("SELECT wcad_optimize_project(%s)", "map-order optimisation"),
    ):
        try:
            with conn.cursor() as cur:
                cur.execute(sql, (project_id,))
            conn.commit()
        except psycopg.Error as exc:
            conn.rollback()
            log.warning("%s skipped for project %s: %s", what, project_id, exc)


class ReconciliationError(RuntimeError):
    """Raised when the entities in the file do not account for the rows written."""


def ensure_project(conn: psycopg.Connection, name: str, crs: str) -> int:
    with conn.cursor() as cur:
        cur.execute("SELECT create_project(%s, %s)", (name, crs))
        project_id = int(cur.fetchone()[0])
    conn.commit()
    return project_id


def run_import_job(conn: psycopg.Connection, queue: JobQueue, job: Job) -> dict:
    """
    Executes one claimed import job, resuming from its checkpoint if it has one.

    Returns the reconciliation summary. Raises on failure so the caller can record it against the
    job and let the retry policy decide.
    """
    srid = int(job.params.get("srid", DEFAULT_SRID))
    crs = job.params.get("crs", f"EPSG:{srid}")

    project_id = job.project_id
    if project_id is None:
        project_id = ensure_project(conn, job.params.get("name", job.source_uri), crs)
        with conn.cursor() as cur:
            cur.execute("UPDATE import_jobs SET project_id = %s WHERE id = %s", (project_id, job.id))
        conn.commit()

    start_index = int(job.checkpoint.get("imported", 0)) if job.resuming else 0
    if start_index:
        log.info("job %s resuming after %s entities", job.id, f"{start_index:,}")
        queue.log(job.id, f"resuming after {start_index:,} entities", stage="entities")

    def on_batch(imported: int, seen: int, cur: psycopg.Cursor) -> None:
        # Same transaction as the rows: this is the resumability guarantee, not a convenience.
        queue.checkpoint(
            job.id,
            "entities",
            {"imported": start_index + imported, "seen": seen},
            start_index + imported,
            cursor=cur,
        )

    result = import_dxf(
        conn,
        job.source_uri,
        project_id,
        srid,
        start_index=start_index,
        on_batch=on_batch,
    )

    report = result.report
    total_written = start_index + result.imported

    # The contract: everything in the file is written, reported unsupported, or reported failed.
    if not report.reconciles():
        raise ReconciliationError(
            f"entities seen ({report.total}) != mapped ({report.mapped}) "
            f"+ unsupported ({report.unsupported_total}) + failed ({report.failed_total})"
        )

    extent = update_project_extent(conn, project_id)
    finish_import(conn, project_id)

    unsupported_detail = {**report.unsupported, **{f"{k} (failed)": v for k, v in report.failed.items()}}
    queue.succeed(
        job.id,
        imported=total_written,
        unsupported=report.unsupported_total + report.failed_total,
        unsupported_detail=unsupported_detail,
        total=report.total,
    )
    queue.log(
        job.id,
        f"imported {total_written:,} of {report.total:,} entities",
        stage="done",
        detail={"extent": extent, "degraded": result.degraded, **report.summary()},
    )
    if result.degraded:
        queue.log(
            job.id,
            f"{result.degraded:,} closed rings self-intersected and were stored as linework",
            level="warn",
            stage="done",
        )

    return {
        "project_id": project_id,
        "imported": total_written,
        "seen": report.total,
        "unsupported": report.unsupported_total,
        "failed": report.failed_total,
        "degraded": result.degraded,
        "blocks": result.blocks,
        "instances": result.instances,
        "dangling_instances": result.dangling_instances,
        "with_attributes": report.with_attributes,
        "attribute_errors": report.attribute_errors,
        "extent": extent,
        "memory": result.memory.summary() if result.memory else None,
    }


def run_job(conn: psycopg.Connection, queue: JobQueue, job: Job) -> dict:
    """Runs a claimed job of any kind (import spec §5.3)."""
    from . import project_import

    if job.kind == "dxf-analyse":
        return project_import.run_analyse_job(conn, queue, job)
    if job.kind == "dxf-import":
        return project_import.run_project_import_job(conn, queue, job)
    if job.kind == "import-undo":
        return project_import.run_undo_job(conn, queue, job)
    if job.kind in ("csv-analyse", "csv-import"):
        from . import csv_import

        if job.kind == "csv-analyse":
            return csv_import.run_csv_analyse_job(conn, queue, job)
        return csv_import.run_csv_import_job(conn, queue, job)
    return run_import_job(conn, queue, job)


def run_once(dsn: Optional[str] = None) -> Optional[dict]:
    """Claims and runs a single job. Returns None when the queue is empty."""
    from .queue import connect

    conn = connect(dsn)
    try:
        queue = JobQueue(conn)
        job = queue.claim()
        if job is None:
            return None
        try:
            return run_job(conn, queue, job)
        except Exception as exc:  # noqa: BLE001 - recorded against the job, then re-raised
            conn.rollback()
            error = f"{type(exc).__name__}: {exc}"
            status = queue.fail(job.id, error)
            from .project_import import record_failure

            record_failure(conn, job, error, status)
            log.exception("job %s failed (now %s)", job.id, status)
            raise
    finally:
        conn.close()
