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
 * Block management, phase 1 (knowledge/block-management-spec.md): blocks imported from a DXF are
 * listed with their reference counts, and drawn as their shape in the editable copy.
 */

const BLOCKS = fileURLToPath(new URL('../../../fixtures/blocks.dxf', import.meta.url));

test('imported blocks are listed with reference counts in the Blocks panel', async ({ page }) => {
  test.setTimeout(240_000);
  await openFreshProject(page, USERS.editor); // the creator is the project's Owner

  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await page.getByRole('button', { name: /^DXF drawing/ }).click();
  await page.getByLabel('DXF file').setInputFiles(BLOCKS);
  const crs = page.getByLabel('Coordinate system of the file');
  await expect(crs).toBeVisible({ timeout: 120_000 });
  await crs.selectOption({ index: 1 });
  await page.getByRole('button', { name: /^Import \d[\d,]* objects$/ }).click();
  await expect(page.locator('.status-bar .message')).toContainText('imported', { timeout: 180_000 });

  await page.getByRole('button', { name: 'Blocks', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Blocks' });
  await expect(panel).toContainText('block definitions');
  // Every definition in the fixture is used at least once.
  await expect(panel.locator('tbody tr').first()).toBeVisible();
  await expect(panel.locator('tbody tr.unused')).toHaveCount(0);
});
