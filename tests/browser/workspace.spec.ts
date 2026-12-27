import { test, expect } from '@playwright/test';
test('workspace, local preview, navigation and roadmap filters work', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const uploads: string[] = [];
  page.on('request', request => { if (request.method() !== 'GET') uploads.push(request.url()); });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.getByLabel('Choose JSON file').setInputFiles({ name: 'example.json', mimeType: 'application/json', buffer: Buffer.from('{"review":"synthetic"}') });
  await expect(page.getByRole('status')).toContainText('example.json');
  await expect(page.getByRole('status')).toContainText('1 top-level fields');
  await page.getByRole('button', { name: 'Clear preview' }).click();
  await expect(page.getByRole('status')).toHaveCount(0);
  await page.getByLabel('Choose JSON file').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{') });
  await expect(page.getByRole('alert')).toContainText('valid JSON');
  await page.getByRole('link', { name: 'Roadmap', exact: true }).click();
  await page.getByLabel('Search tasks').fill('C40');
  await expect(page.locator('.tasks > li')).toHaveCount(1);
  await expect(page.locator('.tasks')).toContainText('C40');
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(uploads).toEqual([]); expect(errors).toEqual([]);
});
test('configuration failure blocks workspace startup', async ({ page }) => {
  await page.route('**/runtime-config.json', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"engineEnabled":true}' }));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Workspace unavailable' })).toBeVisible();
  await expect(page.getByLabel('Choose JSON file')).toHaveCount(0);
});

test('the sample plan uses only the local checker and excludes preview bytes', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Choose JSON file').setInputFiles({
    name: 'private.json', mimeType: 'application/json', buffer: Buffer.from('{"private":"never-send"}'),
  });
  await expect(page.getByRole('status')).toContainText('private.json');
  const check = page.getByRole('button', { name: 'Check plan' });
  const request = page.waitForRequest('**/api/v1/plan/check');
  await check.click();
  expect((await request).postDataJSON()).toEqual({
    schema_version: 1, template: 'template-harmless-v1', capability: 'observe-health', ttl_seconds: 900,
  });
  await expect(page.getByText('Plan accepted by the local engine v0.0.1. No lab started.')).toBeVisible();
  await page.getByLabel('Duration in seconds').fill('1801');
  await check.click();
  await expect(page.getByText('Enter a whole number of seconds from 1 to 1800.')).toBeVisible();
  await page.route('**/api/v1/plan/check', route => route.fulfill({status: 503, body: '{}'}));
  await check.click();
  await expect(page.getByText(/Plan check unavailable/)).toBeVisible();
});
