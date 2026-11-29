// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type Page, expect, test } from '@playwright/test';
import { openFreshProject } from './auth.ts';

/** Texts (knowledge/text-spec.md): the Text tool, the 100-character limit, Properties, reload. */

const status = (page: Page) => page.locator('.status-bar .message');

async function centre(page: Page) {
  const box = (await page.locator('.map').boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('place a text, edit it in Properties, and find it again after a reload', async ({ page }) => {
  test.setTimeout(120_000);
  await openFreshProject(page);
  const c = await centre(page);

  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await page.mouse.click(c.x, c.y);
  const input = page.getByLabel('Text', { exact: true });
  await expect(input).toBeFocused();
  // At most 100 characters can be typed.
  await input.fill('x'.repeat(120));
  await expect(input).toHaveValue('x'.repeat(100));
  await input.fill('Manhole 12');
  // 100 m tall: at the opening zoom (about 10 m per pixel) the text box is about 10 px high and
  // 60 px wide, so the click below lands on it.
  await page.getByLabel('Text height').fill('100');
  await page.keyboard.press('Enter');
  await expect(status(page)).toContainText('Text created');
  await expect(page.locator('.status-bar .count')).toContainText('1 elements');

  // Select it by clicking on its text, then edit it in Properties.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.mouse.click(c.x + 10, c.y - 5);
  await expect(page.locator('.status-bar .selection')).toHaveText(/1 selected/);
  await page.mouse.click(c.x + 10, c.y - 5, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Properties' }).click();
  await page.getByLabel('Text content').fill('Manhole 13');
  await page.getByRole('button', { name: 'Save text' }).click();
  await expect(status(page)).toContainText('Text saved');

  await page.reload();
  await page.waitForSelector('.map canvas');
  await expect(page.locator('.status-bar .count')).toContainText('1 elements', { timeout: 30_000 });
});

test('the TEXT command opens the Text tool', async ({ page }) => {
  await openFreshProject(page);
  await page.getByLabel('Coordinate').fill('TEXT');
  await page.keyboard.press('Enter');
  await expect(status(page)).toContainText('Text: click where the text starts');
});
