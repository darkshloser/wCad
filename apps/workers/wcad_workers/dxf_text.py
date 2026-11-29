"""
Text read from a DXF, made safe and readable (knowledge/import-into-project-spec.md §2.9).

ezdxf decodes a file with the code page its header names (`$DWGCODEPAGE`; Windows-1252 when there
is none; always UTF-8 from AutoCAD 2007, `AC1021`). Bytes that code page cannot represent come
through as lone surrogates (`errors="surrogateescape"`), which PostgreSQL refuses — one such text
used to stop a whole import. Because surrogateescape keeps every original byte, the bytes can be
recovered and decoded again:

1. bytes that are valid UTF-8 are UTF-8 (files from tools that write UTF-8 into older formats);
2. otherwise, a file that names no code page is read as Windows-1251 (FALLBACK_CODEPAGE), the
   usual case for this product's users; a file that names one keeps it;
3. whatever still cannot be read becomes U+FFFD "�" and is counted as an unreadable text.

Pure Python, no database: unit-tested in tests/test_dxf_text.py.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Final

# Used for older files (before AutoCAD 2007) that name no code page and are not UTF-8.
FALLBACK_CODEPAGE: Final[str] = "cp1251"

# What ezdxf assumes when a file names no code page.
EZDXF_DEFAULT_CODEPAGE: Final[str] = "cp1252"

_SURROGATE = re.compile("[\udc80-\udcff]")


@dataclass(frozen=True)
class DxfTextDecoder:
    """Repairs strings that ezdxf decoded from one file. `encoding` is the codec ezdxf used."""

    encoding: str = "utf-8"
    codepage_declared: bool = True

    @classmethod
    def for_file(cls, path: str) -> "DxfTextDecoder":
        """The decoder for a DXF file, from its HEADER section (the same rules ezdxf applies)."""
        version, codepage = _header_values(path)
        if version >= "AC1021":
            return cls("utf-8", True)
        if codepage is None:
            return cls(EZDXF_DEFAULT_CODEPAGE, False)
        from ezdxf.tools.codepage import toencoding

        return cls(toencoding(codepage), True)

    def fix(self, s: str) -> tuple[str, bool]:
        """The readable string, and whether some of it could not be read (replaced by "\ufffd")."""
        if s.isascii():
            return s, False
        if self.encoding.replace("_", "-").lower() in ("utf-8", "utf8"):
            return _replace_surrogates(s)
        try:
            raw = s.encode(self.encoding, "surrogateescape")
        except UnicodeEncodeError:
            # Characters outside the code page (from \\U+XXXX escapes) mixed with undecodable
            # bytes: keep the characters, replace the bytes.
            return _replace_surrogates(s)
        try:
            return raw.decode("utf-8"), False
        except UnicodeDecodeError:
            pass
        if self.codepage_declared:
            return _replace_surrogates(s)
        text = raw.decode(FALLBACK_CODEPAGE, "replace")
        return text, "\ufffd" in text

    def fix_value(self, value: Any) -> tuple[Any, bool]:
        """`fix` applied to every string inside a value (dicts, lists, tuples); keys included."""
        if isinstance(value, str):
            return self.fix(value)
        if isinstance(value, dict):
            bad = False
            out: dict[Any, Any] = {}
            for k, v in value.items():
                k2, b1 = self.fix_value(k)
                v2, b2 = self.fix_value(v)
                out[k2] = v2
                bad = bad or b1 or b2
            return out, bad
        if isinstance(value, (list, tuple)):
            items = [self.fix_value(v) for v in value]
            fixed = [v for v, _ in items]
            return (fixed if isinstance(value, list) else type(value)(fixed)), any(b for _, b in items)
        return value, False


def _replace_surrogates(s: str) -> tuple[str, bool]:
    fixed, n = _SURROGATE.subn("�", s)
    return fixed, n > 0


def _header_values(path: str) -> tuple[str, str | None]:
    """$ACADVER and $DWGCODEPAGE from the HEADER section ("AC1009" and None when absent)."""
    version = "AC1009"
    codepage: str | None = None
    wanted: str | None = None
    with open(path, "r", encoding="latin-1", newline=None) as f:
        code: str | None = None
        for i, line in enumerate(f):
            if i > 20_000:  # the header is at the start; never scan a whole 1 GB file
                break
            value = line.strip()
            if code is None:
                code = value
                continue
            if code == "0" and value in ("ENDSEC", "EOF"):
                break
            if code == "9":
                wanted = value if value in ("$ACADVER", "$DWGCODEPAGE") else None
            elif wanted == "$ACADVER":
                version, wanted = value, None
            elif wanted == "$DWGCODEPAGE":
                codepage, wanted = value, None
            code = None
    return version, codepage
