// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type Page, expect } from '@playwright/test';

/** Development users from docker/keycloak/realm/wcad-realm.json. */
export const DEV_PASSWORD = 'wcad-dev-password';
export const USERS = {
  admin: 'admin@wcad.local',
  owner: 'owner@wcad.local',
  editor: 'editor@wcad.local',
  viewer: 'viewer@wcad.local',
  geometry: 'geometry@wcad.local',
} as const;

/** Signs in through the real Keycloak page and lands on the project picker (or `path`). */
export async function signIn(page: Page, email: string = USERS.editor, path = '/app'): Promise<void> {
  await page.goto(path);
  await page.waitForURL(/\/realms\/wcad\//, { timeout: 30_000 });
  await page.locator('#username').fill(email);
  await page.locator('#password').fill(DEV_PASSWORD);
  await page.locator('#kc-login').click();
  await page.waitForURL(/localhost:5173\/app/, { timeout: 30_000 });
}

/** Creates a project from the picker and opens it; each test gets an empty drawing of its own. */
export async function openFreshProject(page: Page, email: string = USERS.editor): Promise<string> {
  await signIn(page, email);
  const name = `e2e ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await page.getByLabel('Project name').fill(name);
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.waitForSelector('.map canvas', { timeout: 30_000 });
  await expect(page).toHaveURL(/\/app\?project=\d+/);
  return name;
}

export async function signOut(page: Page): Promise<void> {
  // In a project: the Account menu. On the project picker: its own Sign out button.
  const account = page.getByRole('button', { name: 'Account' });
  if (await account.isVisible()) {
    await account.click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
  } else {
    await page.getByRole('button', { name: 'Sign out' }).click();
  }
  await page.waitForURL(/localhost:5173\/$/, { timeout: 30_000 });
}
