# wCAD — CAD/GIS Web Application
# Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
# SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
#
# Proprietary and confidential. Unauthorized copying, use, modification or distribution
# is prohibited. See the LICENSE file at the root of this repository.

# `make help` on Windows, where awk is usually missing: lists the Makefile's commands from their
# `## description` comments, grouped by the `## ---- name` lines. Same output as the awk version.
param([string]$Makefile = 'Makefile')

$seen = [System.Collections.Generic.HashSet[string]]::new()  # `help` is defined once per OS branch

Write-Host ''
Write-Host '  wCAD commands   (usage: make <command> [VAR=value])' -ForegroundColor Cyan
foreach ($line in Get-Content -LiteralPath $Makefile) {
    if ($line -match '^## -+ (.+)$') {
        Write-Host ''
        Write-Host "  $($Matches[1])" -ForegroundColor White
    }
    elseif ($line -match '^([A-Za-z0-9_-]+):.*?## (.+)$' -and $seen.Add($Matches[1])) {
        Write-Host ('    {0,-18} ' -f $Matches[1]) -ForegroundColor Cyan -NoNewline
        Write-Host $Matches[2]
    }
}
Write-Host ''
Write-Host '  Variables: FILE=fixtures/small.dxf (seed, import)   PROJECT=<id> (optimize, prepare-tiles)'
Write-Host '  First run: make up, make fixtures, make seed FILE=fixtures/blocks.dxf'
Write-Host '  On Windows the same commands also run as: .\wcad.ps1 <command>   (.\wcad.ps1 -h)'
Write-Host ''
