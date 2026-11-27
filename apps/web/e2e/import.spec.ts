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

  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.getByRole('button', { name: /^DXF drawing/ }).click();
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
  await page.getByRole('menuitem', { name: 'Import…' }).click();
  await page.getByRole('button', { name: /^DXF drawing/ }).click();
  await page.getByLabel('DXF file').setInputFiles({ name: 'drawing.dwg', mimeType: 'application/octet-stream', buffer: Buffer.from('x') });
  await expect(page.getByRole('alert')).toContainText('Only DXF files');
});

test('an editor imports CSV points with the wizard (spec §8)', async ({ page }) => {
  test.setTimeout(180_000);
  await openFreshProject(page, USERS.editor);
  const csv = ['ID;X;Y;Z;Code', '101;468250,50;4721500,25;125,40;MH', '102;468270,20;4721520,10;126,10;WV', '103;abc;4721540,50;127,20;EP', ''].join('\n');

  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.getByRole('button', { name: /^CSV \/ TXT points/ }).click();
  await page.getByLabel('CSV or TXT file').setInputFiles({ name: 'survey.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });

  // Step 1: detected semicolon, decimal comma, header; the preview marks the bad row.
  await expect(page.getByLabel('Column separator')).toHaveValue(';');
  await expect(page.getByLabel('Decimal separator')).toHaveValue(',');
  await expect(page.locator('.csv-preview tr.warn')).toHaveCount(1);
  await page.getByRole('button', { name: 'Next →' }).click();

  // Step 2: roles suggested from the names.
  await expect(page.getByLabel('Destination of X')).toHaveValue('x');
  await expect(page.getByLabel('Destination of Code')).toHaveValue('description');
  await page.getByRole('button', { name: 'Next →' }).click();

  // Step 3: the user names the CRS (several fit these numbers).
  await page.getByLabel('Coordinate system of the file').selectOption('EPSG:32635');
  await page.getByRole('button', { name: 'Next →' }).click();

  // Step 4: the server's check, then the import.
  await expect(page.locator('.csv-summary')).toContainText('Invalid records', { timeout: 60_000 });
  await expect(page.locator('.csv-summary tr.bad .num')).toHaveText('1');
  await page.getByRole('button', { name: 'Import 2 points' }).click();
  await expect(page.locator('.status-bar .message')).toContainText('Import “survey.csv”: imported', { timeout: 120_000 });
});
