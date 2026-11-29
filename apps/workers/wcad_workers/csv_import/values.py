"""
CSV options and the value and line rules shared with the browser preview (import spec §8):
numbers, angles, splitting a line, reading the file in its encoding.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import codecs
import logging
import math
import re
from typing import Iterator, Optional


log = logging.getLogger("wcad_workers.csv_import")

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
