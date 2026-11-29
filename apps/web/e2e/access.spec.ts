// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type Page, expect, test } from '@playwright/test';
import { USERS, openFreshProject, signIn, signOut } from './auth.ts';

/**
 * Project rights in the browser (access-control spec §3). The database enforcement itself is
 * tested in packages/access/test/rls.integration.test.ts; this checks that each role sees the
 * right screen.
 */

async function addMember(page: Page, email: string, role: string) {
  await page.getByRole('button', { name: 'Project' }).click();
  await page.getByRole('menuitem', { name: 'Members…' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Role', { exact: true }).selectOption({ label: role });
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByText(email)).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();
}

async function openProject(page: Page, email: string, name: string) {
  await signIn(page, email);
  await page.getByRole('button', { name: new RegExp(name) }).click();
  await page.waitForSelector('.map canvas', { timeout: 30_000 });
}

test.describe.serial('roles', () => {
  let project = '';

  test('an owner draws, adds a Viewer and a Geometry viewer', async ({ page }) => {
    project = await openFreshProject(page, USERS.owner);
    const box = (await page.locator('.map').boundingBox())!;
    await page.getByRole('button', { name: 'Polyline', exact: true }).click();
    await page.mouse.click(box.x + box.width / 2 - 80, box.y + box.height / 2);
    await page.mouse.click(box.x + box.width / 2 + 80, box.y + box.height / 2);
    await page.keyboard.press('Enter');
    await expect(page.locator('.status-bar .message')).toContainText('Polyline created');

    await addMember(page, USERS.viewer, 'Viewer');
    await addMember(page, USERS.geometry, 'Geometry viewer');

    // The last owner cannot step down.
    await page.getByRole('button', { name: 'Project' }).click();
    await page.getByRole('menuitem', { name: 'Members…' }).click();
    await page.getByLabel(`Role of ${USERS.owner}`).selectOption({ label: 'Editor' });
    await expect(page.getByRole('alert')).toContainText('at least one owner');
    await page.getByRole('button', { name: 'Close' }).click();
    await signOut(page);
  });

  test('a Viewer sees the drawing but cannot draw or delete', async ({ page }) => {
    await openProject(page, USERS.viewer, project);
    await expect(page.getByRole('button', { name: 'Polyline', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Point', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Select', exact: true })).toBeEnabled();
    await expect(page.locator('.status-bar .count')).toContainText('1');
    const box = (await page.locator('.map').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
    await expect(page.locator('.context-menu').getByRole('menuitem', { name: 'Properties' })).toBeVisible();
    await expect(page.locator('.context-menu').getByRole('menuitem', { name: 'Delete' })).toHaveCount(0);
    await page.locator('.context-menu').getByRole('menuitem', { name: 'Properties' }).click();
    await expect(page.locator('.properties textarea')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save attributes' })).toHaveCount(0);
  });

  test('a Geometry viewer sees the drawing but no attributes', async ({ page }) => {
    await openProject(page, USERS.geometry, project);
    // The drawing is loaded before the right-click looks for it (as in the Viewer test).
    await expect(page.locator('.status-bar .count')).toContainText('1');
    const box = (await page.locator('.map').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
    await page.locator('.context-menu').getByRole('menuitem', { name: 'Properties' }).click();
    await expect(page.getByText('does not include access to attributes')).toBeVisible();
    await expect(page.locator('.properties textarea')).toHaveCount(0);
  });

  test('someone who is not a member does not see the project', async ({ page }) => {
    await signIn(page, USERS.editor);
    await expect(page.getByRole('button', { name: new RegExp(project) })).toHaveCount(0);
  });
});
