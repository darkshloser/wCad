// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { expect, test } from '@playwright/test';
import { DEV_PASSWORD, USERS, signIn, signOut } from './auth.ts';

/** Public pages and sign-in (access-control spec §1). */
test.describe('landing, register and sign-in', () => {
  test('Sign in goes through Keycloak and lands on the project picker', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Precision drawing');
    await page.getByRole('navigation').getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL(/\/realms\/wcad\//);
    await page.locator('#username').fill(USERS.editor);
    await page.locator('#password').fill(DEV_PASSWORD);
    await page.locator('#kc-login').click();
    await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible({ timeout: 30_000 });
  });

  test('/app without a session redirects to sign-in, and back to the same address after', async ({ page }) => {
    await signIn(page, USERS.editor, '/app?project=999999');
    // Unknown project: back on the picker with an explanation.
    await expect(page.getByText('That project does not exist or you are not a member.')).toBeVisible();
  });

  test('a wrong password is refused by Keycloak', async ({ page }) => {
    await page.goto('/app');
    await page.waitForURL(/\/realms\/wcad\//);
    await page.locator('#username').fill(USERS.editor);
    await page.locator('#password').fill('not-the-password');
    await page.locator('#kc-login').click();
    await expect(page.locator('#username')).toBeVisible();
    await expect(page).toHaveURL(/\/realms\/wcad\//);
  });

  test('register creates an account, then signs in with the email filled in', async ({ page }) => {
    const email = `new.${Date.now().toString(36)}@example.com`;
    await page.goto('/register');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByText('Enter your full name.')).toBeVisible();

    await page.getByLabel('Full name').fill('New Person');
    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill('a-long-enough-password-1');
    await page.getByLabel('Confirm password').fill('a-long-enough-password-1');
    await page.getByLabel('I agree to the terms of use and the privacy notice.').check();
    await page.getByRole('button', { name: 'Create account' }).click();

    await page.waitForURL(/\/realms\/wcad\//, { timeout: 30_000 });
    await expect(page.locator('#username')).toHaveValue(email);
    await page.locator('#password').fill('a-long-enough-password-1');
    await page.locator('#kc-login').click();
    await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('You are not a member of any project yet.')).toBeVisible();
  });

  test('registering an existing email is explained on the field', async ({ page }) => {
    await page.goto('/register');
    await page.getByLabel('Full name').fill('Ed Again');
    await page.getByLabel('Work email').fill(USERS.editor);
    await page.getByLabel('Password', { exact: true }).fill('a-long-enough-password-1');
    await page.getByLabel('Confirm password').fill('a-long-enough-password-1');
    await page.getByLabel('I agree to the terms of use and the privacy notice.').check();
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByText('An account with this email already exists.')).toBeVisible();
  });

  test('sign out ends the session', async ({ page }) => {
    await signIn(page);
    await signOut(page);
    await page.goto('/app');
    await page.waitForURL(/\/realms\/wcad\//);
  });
});
