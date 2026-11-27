"""Calls the tile service's internal endpoints after data changed (performance spec L, import spec §4)."""

# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.


from __future__ import annotations

import logging
import os
import urllib.request
from typing import Optional

log = logging.getLogger(__name__)


def after_change(project_id: int, bbox: Optional[tuple[float, float, float, float]]) -> None:
    """
    Tells the tile service that a project's data changed inside `bbox` (an import or its undo):
    it re-reads the project (extent and tile grid), evicts the affected detailed tiles and
    re-prepares the zoomed-out ones. Best-effort: a missed call only means tiles refresh lazily.
    """
    url = os.environ.get("TILES_URL")
    secret = os.environ.get("TILES_ADMIN_SECRET")
    if not url or not secret:
        return
    query = f"project={int(project_id)}"
    if bbox:
        query += "&bbox=" + ",".join(repr(float(v)) for v in bbox)
    try:
        req = urllib.request.Request(f"{url}/admin/after-change?{query}", method="POST", headers={"x-wcad-admin": secret})
        with urllib.request.urlopen(req, timeout=30) as resp:
            log.info("tile service refreshed: %s", resp.read().decode("utf-8", "replace"))
    except Exception as exc:  # noqa: BLE001 - must never fail the job
        log.warning("could not refresh the tile service after a change: %s", exc)
