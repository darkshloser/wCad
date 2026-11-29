"""
Text read from a DXF (import spec §2.9): unreadable bytes never stop an import, UTF-8 written into
an older file is recovered, and an older file that names no code page is read as Windows-1251.
"""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

from __future__ import annotations

import re
from pathlib import Path

import pytest
from conftest import fixture_path

from wcad_workers.dxf_text import DxfTextDecoder
from wcad_workers.entities import MappingReport, map_entities
from wcad_workers.importer import iter_dxf_entities

SURROGATE = re.compile("[\udc80-\udcff]")
TEXT = "Кадастър 地籍 ✓"


def as_ezdxf_reads(raw: bytes, encoding: str) -> str:
    """What ezdxf hands over for these bytes: decoded with the file's code page, bad bytes escaped."""
    return raw.decode(encoding, "surrogateescape")


def test_utf8_in_a_file_that_names_no_code_page_is_recovered():
    d = DxfTextDecoder("cp1252", codepage_declared=False)
    assert d.fix(as_ezdxf_reads(TEXT.encode("utf-8"), "cp1252")) == (TEXT, False)


def test_utf8_in_a_file_that_names_a_code_page_is_recovered_too():
    d = DxfTextDecoder("cp1251", codepage_declared=True)
    assert d.fix(as_ezdxf_reads("Шахта №3".encode("utf-8"), "cp1251")) == ("Шахта №3", False)


def test_an_older_file_without_a_code_page_is_read_as_windows_1251():
    d = DxfTextDecoder("cp1252", codepage_declared=False)
    assert d.fix(as_ezdxf_reads("Кадастрален план".encode("cp1251"), "cp1252")) == ("Кадастрален план", False)


def test_a_declared_code_page_is_kept():
    d = DxfTextDecoder("cp1252", codepage_declared=True)
    assert d.fix(as_ezdxf_reads("café 45°".encode("cp1252"), "cp1252")) == ("café 45°", False)
    d1251 = DxfTextDecoder("cp1251", codepage_declared=True)
    assert d1251.fix(as_ezdxf_reads("Улица".encode("cp1251"), "cp1251")) == ("Улица", False)


def test_bytes_that_cannot_be_read_become_the_replacement_character_and_are_reported():
    # 0x98 is not a character in Windows-1251.
    d = DxfTextDecoder("cp1251", codepage_declared=True)
    text, bad = d.fix(as_ezdxf_reads(b"A\x98B", "cp1251"))
    assert (text, bad) == ("A�B", True)
    # From AutoCAD 2007 on, files are UTF-8: invalid UTF-8 is replaced, never decoded otherwise.
    utf8 = DxfTextDecoder("utf-8")
    text, bad = utf8.fix(as_ezdxf_reads(b"ok \xff", "utf-8"))
    assert (text, bad) == ("ok �", True)


def test_plain_ascii_and_values_inside_structures():
    d = DxfTextDecoder("cp1252", codepage_declared=False)
    assert d.fix("LAYER-01") == ("LAYER-01", False)
    misread = as_ezdxf_reads("Шахта".encode("utf-8"), "cp1252")
    value, bad = d.fix_value({"tag": misread, "rows": [misread, 3, (misread, 1.5)], misread: None})
    assert value == {"tag": "Шахта", "rows": ["Шахта", 3, ("Шахта", 1.5)], "Шахта": None}
    assert bad is False


def _header(tmp_path: Path, version: str, codepage: str | None) -> str:
    lines = ["0", "SECTION", "2", "HEADER", "9", "$ACADVER", "1", version]
    if codepage:
        lines += ["9", "$DWGCODEPAGE", "3", codepage]
    lines += ["0", "ENDSEC", "0", "EOF"]
    path = tmp_path / "h.dxf"
    path.write_text("\n".join(lines) + "\n", encoding="ascii")
    return str(path)


@pytest.mark.parametrize(
    "version,codepage,expected",
    [
        ("AC1015", None, DxfTextDecoder("cp1252", False)),
        ("AC1015", "ANSI_1251", DxfTextDecoder("cp1251", True)),
        ("AC1018", "ANSI_1252", DxfTextDecoder("cp1252", True)),
        ("AC1021", "ANSI_1251", DxfTextDecoder("utf-8", True)),
        ("AC1032", None, DxfTextDecoder("utf-8", True)),
    ],
)
def test_the_decoder_follows_the_file_header(tmp_path: Path, version, codepage, expected):
    assert DxfTextDecoder.for_file(_header(tmp_path, version, codepage)) == expected


def test_the_pathological_fixture_maps_with_readable_text_and_no_surrogates():
    path = fixture_path("pathological.dxf")
    if path is None:
        pytest.skip("pathological.dxf missing")
    report = MappingReport()
    decoder = DxfTextDecoder.for_file(str(path))
    texts = []
    for mapped in map_entities(iter_dxf_entities(str(path)), report, text=decoder):
        for value in (mapped.text, mapped.layer, mapped.block_name, repr(mapped.metadata), repr(mapped.block_ref)):
            assert not (isinstance(value, str) and SURROGATE.search(value)), value
        if mapped.text:
            texts.append(mapped.text)
    assert TEXT in texts
    assert report.unreadable_texts == 0
