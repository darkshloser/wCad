// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type Page, expect, test } from '@playwright/test';
import { openFreshProject } from './auth.ts';

/**
 * The editable copy in cells (knowledge/performance-and-sync-spec.md R, S, V, Y): loading waits
 * for the view to settle, objects come back from cells after a reload, and selection works the
 * same whichever renderer draws them.
 */

const status = (page: Page) => page.locator('.status-bar .message');

async function centre(page: Page) {
  const box = (await page.locator('.map').boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function drawLine(page: Page, from: [number, number], to: [number, number]) {
  await page.getByRole('button', { name: 'Line', exact: true }).click();
  await page.mouse.click(from[0], from[1]);
  await page.mouse.click(to[0], to[1]);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Select', exact: true }).click();
}

const requestsTitle = (page: Page) => page.locator('.status-bar .perf').first().getAttribute('title');

test('objects come back from cells after a reload and stay selectable (S, V)', async ({ page }) => {
  test.setTimeout(120_000);
  await openFreshProject(page);
  const c = await centre(page);
  await drawLine(page, [c.x - 80, c.y], [c.x + 80, c.y]);
  await expect(page.locator('.status-bar .count')).toContainText('1 elements');

  await page.reload();
  await page.waitForSelector('.map canvas');
  // Loaded from a cell (from the server, or kept in this browser).
  await expect(page.locator('.status-bar .count')).toContainText('1 elements', { timeout: 30_000 });
  // A reload opens in Pan, where a click never selects (selection spec §1–2).
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.mouse.click(c.x, c.y);
  await expect(page.locator('.status-bar .selection')).toHaveText(/1 selected/);
  expect(await requestsTitle(page)).toMatch(/Editable cells: \d+ requested/);
});

test('nothing loads while the view moves; it loads once the view has settled (R)', async ({ page }) => {
  test.setTimeout(120_000);
  await openFreshProject(page);
  const before = (await requestsTitle(page)) ?? '';
  const started = (t: string) => Number(/Editable cells: (\d+) requested/.exec(t)?.[1] ?? 0);
  const c = await centre(page);
  // Several wheel notches in a row: one load at the end, not one per notch.
  for (let i = 0; i < 5; i++) {
    await page.mouse.move(c.x, c.y);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(100);
  }
  await page.waitForTimeout(2500);
  const after = (await requestsTitle(page)) ?? '';
  // The status-bar title refreshes every second.
  await expect.poll(async () => started((await requestsTitle(page)) ?? after)).toBeGreaterThan(started(before));
  expect(started(after) - started(before)).toBeLessThanOrEqual(20);
  await expect(status(page)).not.toContainText('Could not load');
});
