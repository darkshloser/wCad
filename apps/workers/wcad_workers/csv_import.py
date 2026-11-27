"""
CSV / TXT point import (knowledge/import-into-project-spec.md §8).

The browser shows a live preview of the first rows and proposes the options (separator,
encoding, column roles, ...). Everything that is decided about the WHOLE file happens here, with
exactly those options:

  csv-analyse  a full pass that writes nothing: valid / invalid / duplicate counts, extent, the
               first invalid rows with reasons, and the full error report next to the upload.
  csv-import   the same pass, writing every point that passed (and that the duplicate rule
               keeps) into the project, like a DXF import: import_id, batches, cancel, undo.

The value and line rules (parse_number, parse_angle, split_line) are shared with the browser's
preview by test cases in tests/data/csv_cases.json; change both or neither.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

import codecs
import csv
import json
import logging
import math
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator, Optional

import psycopg

from .entities import MappedEntity
from .queue import Job, JobQueue

log = logging.getLogger(__name__)

# Python codec for each encoding the wizard offers (spec §8.1).
ENCODINGS = {
    "utf-8": "utf-8-sig",
    "windows-1251": "cp1251",
    "windows-1252": "cp1252",
    "iso-8859-1": "latin-1",
    "iso-8859-5": "iso8859_5",
    "utf-16le": "utf-16-le",
    "utf-16be": "utf-16-be",
}

# Invalid rows shown in the dialog; the downloadable report has all of them.
ERRORS_SHOWN = 100
READ_CHUNK = 1 << 20
PROGRESS_EVERY = 50_000
BATCH_SIZE = 10_000

# ------------------------------------------------------------------------------------ values

_NUMBER = re.compile(r"^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$")
_DMS_SYMBOLS = re.compile(r"(''|[°º:′″'\"])")
_UNSIGNED = re.compile(r"^\d+(\.\d+)?$")


def parse_number(text: str, decimal: str) -> Optional[float]:
    """A plain decimal in the chosen notation; None when it is anything else (no thousands separators)."""
    s = text.strip()
    if decimal == ",":
        if "." in s or s.count(",") > 1:
            return None
        s = s.replace(",", ".")
    elif "," in s:
        return None
    if not _NUMBER.match(s):
        return None
    v = float(s)
    return v if math.isfinite(v) else None


def parse_angle(text: str, axis: str, decimal: str) -> Optional[float]:
    """
    Degrees as a decimal number or as degrees-minutes-seconds, with an optional hemisphere
    letter before or after (N/S for latitude = axis "y", E/W for longitude = axis "x").
    """
    plain = parse_number(text, decimal)
    if plain is not None:
        return plain
    s = text.strip()
    hemi = None
    if s[:1].upper() in ("N", "S", "E", "W"):
        hemi, s = s[:1].upper(), s[1:].strip()
    if s[-1:].upper() in ("N", "S", "E", "W"):
        if hemi is not None:
            return None
        hemi, s = s[-1:].upper(), s[:-1].strip()
    if hemi is not None and hemi not in (("N", "S") if axis == "y" else ("E", "W")):
        return None
    if decimal == ",":
        if "." in s:
            return None
        s = s.replace(",", ".")
    elif "," in s:
        return None
    negative = s.startswith("-")
    if s[:1] in ("+", "-"):
        s = s[1:]
    if negative and hemi is not None:
        return None
    parts = _DMS_SYMBOLS.sub(" ", s).split()
    if not 1 <= len(parts) <= 3 or not all(_UNSIGNED.match(p) for p in parts):
        return None
    values = [float(p) for p in parts]
    # Only the last part may have decimals; minutes and seconds stay below 60.
    if any(not v.is_integer() for v in values[:-1]) or any(v >= 60 for v in values[1:]):
        return None
    deg = values[0]
    if len(values) > 1:
        deg = deg + values[1] / 60
    if len(values) > 2:
        deg = deg + values[2] / 3600
    if negative or hemi in ("S", "W"):
        deg = -deg
    return deg


def split_line(line: str, delimiter: str, qualifier: str) -> list[str]:
    """
    One line into fields. `delimiter` " " means runs of spaces and tabs. A field starting with the
    qualifier runs to the closing qualifier (doubled = literal); unquoted fields are trimmed.
    Quoted values do not span lines.
    """
    fields: list[str] = []
    i, n = 0, len(line)
    spaces = delimiter == " "

    def is_sep(ch: str) -> bool:
        return ch in " \t" if spaces else ch == delimiter

    if spaces:
        line = line.strip(" \t")
        n = len(line)
        if n == 0:
            return []
    while True:
        # Skip leading blanks of a field (never the delimiter itself).
        while i < n and line[i] in " \t" and not is_sep(line[i]):
            i += 1
        if qualifier and i < n and line[i] == qualifier:
            i += 1
            buf = []
            while i < n:
                ch = line[i]
                if ch == qualifier:
                    if i + 1 < n and line[i + 1] == qualifier:
                        buf.append(qualifier)
                        i += 2
                        continue
                    i += 1
                    break
                buf.append(ch)
                i += 1
            # Anything between the closing qualifier and the next separator belongs to the field.
            start = i
            while i < n and not is_sep(line[i]):
                i += 1
            value = "".join(buf) + line[start:i].strip()
        else:
            start = i
            while i < n and not is_sep(line[i]):
                i += 1
            value = line[start:i].strip()
        fields.append(value)
        if i >= n:
            return fields
        # Consume the separator (a whole run in spaces mode).
        i += 1
        if spaces:
            while i < n and line[i] in " \t":
                i += 1
        elif i == n:
            fields.append("")
            return fields


def iter_lines(path: str, encoding: str) -> Iterator[tuple[int, str, int]]:
    """(line number from 1, text, bytes read so far), decoding as it goes; \\r\\n, \\n and \\r all end a line."""
    decoder = codecs.getincrementaldecoder(ENCODINGS.get(encoding, "utf-8-sig"))(errors="replace")
    pending = ""
    number = 0
    done = 0
    first = True
    with open(path, "rb") as f:
        while True:
            chunk = f.read(READ_CHUNK)
            done += len(chunk)
            text = decoder.decode(chunk, final=not chunk)
            if first and text:
                text = text.lstrip("﻿") if text.startswith("﻿") else text
                first = False
            pending += text
            if chunk:
                # Keep a trailing \r: it may be the first half of \r\n in the next chunk.
                lines = re.split(r"\r\n|\n|\r", pending[:-1] if pending.endswith("\r") else pending)
                pending = lines.pop() + ("\r" if pending.endswith("\r") else "")
            else:
                lines = re.split(r"\r\n|\n|\r", pending) if pending else []
                if lines and lines[-1] == "":
                    lines.pop()  # the file ends with a line break
                pending = ""
            for line in lines:
                number += 1
                yield number, line, done
            if not chunk:
                return


# ------------------------------------------------------------------------------------ rows


@dataclass
class CsvPoint:
    row: int
    x: float
    y: float
    z: Optional[float]
    attributes: dict[str, str]


@dataclass
class CsvProblem:
    row: int
    reason: str
    line: str


def unique_names(names: list[str]) -> list[str]:
    """Attribute names, made unique: a repeated column name gets " (2)", " (3)", …"""
    seen: dict[str, int] = {}
    out = []
    for n in names:
        k = n.casefold()
        seen[k] = seen.get(k, 0) + 1
        out.append(n if seen[k] == 1 else f"{n} ({seen[k]})")
    return out


@dataclass
class PointReader:
    """Turns lines into points or problems, with the options of the import."""

    options: dict[str, Any]
    source_crs: str
    target_crs: str
    rows: int = 0
    skipped_empty: int = 0
    source_extent: list[float] = field(default_factory=lambda: [math.inf, math.inf, -math.inf, -math.inf])

    def __post_init__(self) -> None:
        from .reproject import _crs, make_reprojector

        o = self.options
        roles = list(o["columns"])
        self.ix, self.iy = roles.index("x"), roles.index("y")
        self.iz = roles.index("z") if "z" in roles else None
        names = unique_names([str(n) for n in o["names"]])
        self.attrs = [(i, names[i]) for i, r in enumerate(roles) if r in ("id", "description", "attribute")]
        self.decimal = o.get("decimal", ".")
        self.geographic = bool(_crs(self.source_crs).is_geographic)
        self.dms = bool(o.get("dms")) and self.geographic
        self.reprojector = make_reprojector(self.source_crs, self.target_crs)

    def _coord(self, text: str, axis: str) -> Optional[float]:
        return parse_angle(text, axis, self.decimal) if self.dms else parse_number(text, self.decimal)

    def read(self, line_no: int, line: str) -> Optional[CsvPoint | CsvProblem]:
        """None for a line that is not a data record (empty and skipped)."""
        o = self.options
        if not line.strip():
            if o.get("skipEmpty", True):
                self.skipped_empty += 1
                return None
            self.rows += 1
            return CsvProblem(line_no, "empty row", line)
        f = split_line(line, o["delimiter"], o.get("qualifier", '"'))
        if o.get("skipEmpty", True) and not any(v.strip() for v in f):
            self.skipped_empty += 1
            return None
        self.rows += 1
        axes = ("Longitude", "Latitude") if self.geographic else ("X", "Y")
        coords = []
        for idx, axis, label in ((self.ix, "x", axes[0]), (self.iy, "y", axes[1])):
            if idx >= len(f) or f[idx].strip() == "":
                return CsvProblem(line_no, f"{label} is missing", line)
            v = self._coord(f[idx], axis)
            if v is None:
                return CsvProblem(line_no, f"{label} is not a number: {f[idx][:40]!r}", line)
            coords.append(v)
        x, y = coords
        if self.geographic and not (-180 <= x <= 180 and -90 <= y <= 90):
            return CsvProblem(line_no, "longitude must be within ±180 and latitude within ±90", line)
        z = None
        if self.iz is not None and self.iz < len(f) and f[self.iz].strip():
            z = parse_number(f[self.iz], self.decimal)
            if z is None:
                return CsvProblem(line_no, f"Z is not a number: {f[self.iz][:40]!r}", line)
        e = self.source_extent
        e[0], e[1], e[2], e[3] = min(e[0], x), min(e[1], y), max(e[2], x), max(e[3], y)
        if self.reprojector is not None:
            try:
                x, y = self.reprojector.point(x, y)
            except Exception:  # noqa: BLE001 - PROJ errors vary by version
                return CsvProblem(line_no, f"cannot be transformed into {self.target_crs}", line)
        attrs = {name: f[i].strip() for i, name in self.attrs if i < len(f) and f[i].strip()}
        return CsvPoint(line_no, x, y, z, attrs)


class Duplicates:
    """Points within `tolerance` of an earlier point (grid of cells one tolerance wide)."""

    def __init__(self, tolerance: float) -> None:
        self.t = tolerance
        self.cells: dict[tuple[int, int], list[tuple[float, float, int]]] = {}
        self.groups_first: set[int] = set()
        self.count = 0

    def add(self, x: float, y: float, row: int) -> Optional[int]:
        """The row this point duplicates, or None (then it is remembered)."""
        cx, cy = math.floor(x / self.t), math.floor(y / self.t)
        t2 = self.t * self.t
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for px, py, prow in self.cells.get((cx + dx, cy + dy), ()):
                    if (px - x) ** 2 + (py - y) ** 2 <= t2:
                        self.count += 1
                        self.groups_first.add(prow)
                        return prow
        self.cells.setdefault((cx, cy), []).append((x, y, row))
        return None


def _header_skip(lines: Iterator[tuple[int, str, int]], header: bool) -> Iterator[tuple[int, str, int]]:
    """Drops the header: the first non-empty line, when the file has one."""
    pending_header = header
    for item in lines:
        if pending_header and item[1].strip():
            pending_header = False
            continue
        yield item


# ------------------------------------------------------------------------------------ analyse


def analyse_csv(
    path: str,
    options: dict[str, Any],
    source_crs: str,
    target_crs: str,
    error_report: Optional[str] = None,
    on_progress: Optional[Callable[[int], None]] = None,
) -> dict[str, Any]:
    """The validation summary (spec §8.1 step 4); writes the full error report when given a path."""
    reader = PointReader(options, source_crs, target_crs)
    dups = Duplicates(float(options.get("tolerance", 0.001)))
    valid = invalid = 0
    errors: list[dict[str, Any]] = []
    extent = [math.inf, math.inf, -math.inf, -math.inf]
    out = open(error_report, "w", encoding="utf-8-sig", newline="") if error_report else None
    writer = csv.writer(out) if out else None
    if writer:
        writer.writerow(["Row", "Problem", "Reason", "Line"])
    try:
        for n, (line_no, line, done) in enumerate(_header_skip(iter_lines(path, options["encoding"]), options.get("header", True))):
            if on_progress and n % PROGRESS_EVERY == 0:
                on_progress(done)
            r = reader.read(line_no, line)
            if r is None:
                continue
            if isinstance(r, CsvProblem):
                invalid += 1
                if len(errors) < ERRORS_SHOWN:
                    errors.append({"row": r.row, "reason": r.reason, "line": r.line[:200]})
                if writer:
                    writer.writerow([r.row, "invalid", r.reason, r.line])
                continue
            valid += 1
            first = dups.add(r.x, r.y, r.row)
            if first is not None and writer:
                writer.writerow([r.row, "duplicate", f"same position as row {first}", line])
            extent = [min(extent[0], r.x), min(extent[1], r.y), max(extent[2], r.x), max(extent[3], r.y)]
    finally:
        if out:
            out.close()

    mode = options.get("duplicates", "keep-all")
    in_groups = len(dups.groups_first)
    will_import = valid if mode == "keep-all" else valid - dups.count if mode == "keep-first" else valid - dups.count - in_groups
    has_points = valid > 0
    return {
        "format": "csv",
        "objects": will_import,
        "records": reader.rows,
        "valid": valid,
        "invalid": invalid,
        "duplicates": dups.count,
        "duplicateGroups": in_groups,
        "willImport": will_import,
        "skippedEmpty": reader.skipped_empty,
        "errors": errors,
        "errorsTruncated": invalid > len(errors),
        "extent": extent if has_points else None,
        "sourceExtent": reader.source_extent if has_points else None,
        "outsideArea": outside_area(reader.source_extent, source_crs) if has_points else False,
        "sourceCrs": source_crs,
        "targetCrs": target_crs,
        "layer": options.get("layer"),
    }


def outside_area(extent: list[float], crs: str) -> bool:
    """True when the points' extent reaches outside the source CRS's area of use (a warning)."""
    try:
        from pyproj import CRS, Transformer

        # The EPSG database, not the registry's proj string: only the former knows the area of use.
        c = CRS.from_user_input(crs)
        area = c.area_of_use
        if area is None:
            return False
        to_geo = Transformer.from_crs(c, "EPSG:4326", always_xy=True)
        for x in (extent[0], extent[2]):
            for y in (extent[1], extent[3]):
                lon, lat = to_geo.transform(x, y)
                if not (math.isfinite(lon) and math.isfinite(lat)):
                    return True
                if not (area.west - 0.5 <= lon <= area.east + 0.5 and area.south - 0.5 <= lat <= area.north + 0.5):
                    return True
        return False
    except Exception:  # noqa: BLE001 - only a warning
        return False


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
    from .importer import LayerCache, Row, _copy_batch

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
        from .importer import layer_key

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
    from .importer import update_project_extent
    from .project_import import (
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
