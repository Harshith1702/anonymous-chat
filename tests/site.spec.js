const { test, expect } = require('@playwright/test');

test('header counters count a browser once across reloads and tabs, and update presence after closing a tab', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL });
  const first = await context.newPage();
  try {
    await first.goto('/');
    await expect(first.locator('[data-online-count]')).toHaveText(/^\d[\d,]*$/);
    await expect(first.locator('[data-unique-visitors]')).toHaveText(/^\d[\d,]*$/);
    const initialUnique = await first.locator('[data-unique-visitors]').textContent();
    await first.reload();
    await expect(first.locator('[data-unique-visitors]')).toHaveText(initialUnique);
    const second = await context.newPage();
    await second.goto('/');
    await expect(second.locator('[data-unique-visitors]')).toHaveText(initialUnique);
    await expect(first.locator('[data-online-count]')).toHaveText('2');
    await second.close();
    await expect(first.locator('[data-online-count]')).toHaveText('1');
    await first.setViewportSize({ width: 320, height: 850 });
    expect(await first.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    const wrongOrigin = await context.request.post('/api/visitors', { headers: { Origin: 'https://unrelated.example' } });
    expect(wrongOrigin.status()).toBe(403);
  } finally { await context.close(); }
});

test('public routes serve full pages without redirect loops and missing routes retain HTTP 404', async ({ page, request }) => {
  for (const [path, status, title] of [
    ['/', 200, /Open Chat \| Private/],
    ['/privacy', 200, /Privacy Policy/],
    ['/not-a-real-page', 404, /Page Not Found/],
  ]) {
    const response = await page.goto(path);
    expect(response.status()).toBe(status);
    await expect(page).toHaveTitle(title);
    await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /.+/);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', /^https:\/\/chat\.harshithp\.me\//);
  }
  for (const path of ['/robots.txt', '/sitemap.xml', '/og-image.png', '/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/site.webmanifest']) {
    expect((await request.get(path)).status()).toBe(200);
  }
});

test('mobile lobby hides topbar logo and extra row behind hamburger menu with logo inside', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(page.locator('.desktop-brand')).not.toBeVisible();
  await expect(page.locator('#topbarMenu')).not.toBeVisible();
  await expect(page.locator('#menuBtn')).toBeVisible();
  await page.locator('#menuBtn').click();
  await expect(page.locator('#topbarMenu')).toBeVisible();
  await expect(page.locator('#topbarMenu .brand')).toBeVisible();
  await expect(page.locator('#topbarMenu .brand')).toHaveText(/Open Chat/);
  await expect(page.locator('#topbarMenu [data-online-count]')).toHaveText(/^\d[\d,]*$/);
  await expect(page.locator('#topbarMenu [data-unique-visitors]')).toBeVisible();
  await expect(page.locator('#topbarMenu .js-theme-toggle')).toBeVisible();
  await expect(page.locator('#topbarMenu .menu-link')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('#topbarMenu')).not.toBeVisible();
  await expect(page.locator('#menuBtn')).toBeFocused();
});
