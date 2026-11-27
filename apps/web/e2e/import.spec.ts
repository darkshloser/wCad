// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { USERS, openFreshProject } from './auth.ts';

/**
 * Import into the current project, end to end through the running stack: upload, quick check,
 * options, background import by the workers, report, undo (knowledge/import-into-project-spec.md).
 */

const TINY = fileURLToPath(new URL('../../../fixtures/tiny.dxf', import.meta.url));

test('an editor imports a DXF into the open project and undoes it', async ({ page }) => {
  test.setTimeout(180_000);
  await openFreshProject(page, USERS.editor);

  await page.getByRole('button', { name: 'Project' }).click();
  await page.getByRole('menuitem', { name: 'Import into this project…' }).click();
  await page.getByLabel('DXF file').setInputFiles(TINY);

  // Quick check done: options with object counts and layers.
  const crs = page.getByLabel('Coordinate system of the file');
  await expect(crs).toBeVisible({ timeout: 60_000 });
  await crs.selectOption('EPSG:7801');
  await page.getByRole('button', { name: /^Import \d+ objects$/ }).click();

  // Runs in the background; the status bar reports the end.
  await expect(page.locator('.status-bar .message')).toContainText('Import “tiny.dxf”: imported', { timeout: 120_000 });

  await page.getByRole('button', { name: 'Project' }).click();
  await page.getByRole('menuitem', { name: 'Imports…' }).click();
  await expect(page.locator('.import-status').first()).toContainText('Imported');
  await page.getByRole('button', { name: 'Undo import' }).click();
  await page.getByRole('button', { name: /^Remove all/ }).click();
  await expect(page.locator('.import-status').first()).toContainText('Undone', { timeout: 120_000 });
});

test('refuses files that are not DXF before uploading', async ({ page }) => {
  await openFreshProject(page, USERS.editor);
  await page.getByRole('button', { name: 'Project' }).click();
  await page.getByRole('menuitem', { name: 'Import into this project…' }).click();
  await page.getByLabel('DXF file').setInputFiles({ name: 'drawing.dwg', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
  await expect(page.getByRole('alert')).toContainText('Only DXF files');
});
