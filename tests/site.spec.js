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
    const card = await page.locator('meta[property="og:image"]').getAttribute('content');
    expect(card).toMatch(/^https:\/\/chat\.harshithp\.me\/og-image\.png/);
    await expect(page.locator('meta[name="twitter:image"]')).toHaveAttribute('content', card);
    await expect(page.locator('meta[property="og:image:alt"]')).toHaveAttribute('content', /Public and private rooms/);
    await expect(page.locator('meta[property="og:image:width"]')).toHaveAttribute('content', '1200');
    await expect(page.locator('meta[property="og:image:height"]')).toHaveAttribute('content', '630');
    const image = await request.get(new URL(card).pathname + new URL(card).search);
    expect(image.headers()['content-type']).toContain('image/png');
    const bytes = await image.body();
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1200, 630]);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', /^https:\/\/chat\.harshithp\.me\//);
  }
  for (const path of ['/robots.txt', '/sitemap.xml', '/og-image.png', '/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/site.webmanifest']) {
    expect((await request.get(path)).status()).toBe(200);
  }
});

test('lobby links stay visible at the right, with labels on desktop and icons on phones', async ({ page }) => {
  await page.goto('/');
  const links = page.getByRole('navigation', { name: 'Follow and support Open Chat' });
  await expect(links.getByRole('link', { name: 'Follow @harshith_irl on X' })).toHaveAttribute('href', 'https://x.com/harshith_irl');
  await expect(links.getByRole('link', { name: 'GitHub repository' })).toHaveAttribute('href', 'https://github.com/Harshith1702/anonymous-chat');
  for (const width of [1440, 1024, 768, 601, 390, 320]) {
    await page.setViewportSize({ width, height: 812 });
    await expect(links.locator('svg:visible')).toHaveCount(3);
    const style = el => {
      const { backgroundColor, color, borderColor, borderRadius, height } = getComputedStyle(el);
      return { backgroundColor, color, borderColor, borderRadius, height };
    };
    const reference = await page.locator(width <= 600 ? '#menuBtn' : '#topbarMenu .js-theme-toggle').evaluate(style);
    for (const link of await links.locator('.project-link').all()) expect(await link.evaluate(style)).toEqual(reference);
    await expect(links.locator('span:visible')).toHaveCount(width >= 1024 ? 3 : 0);
    const box = await links.boundingBox();
    const bar = await page.locator('.topbar').boundingBox();
    expect(Math.abs(box.x + box.width - bar.x - bar.width)).toBeLessThan(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  const coffee = links.getByRole('link', { name: 'Buy me a coffee' });
  const url = 'https://buymeacoffee.com/harshith_irl';
  await expect(coffee).toHaveAttribute('href', url);
  await expect(coffee).toHaveAttribute('rel', 'noopener noreferrer');
  await page.context().route(url, route => route.fulfill({ body: 'Support page' }));
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 812 });
    const opened = page.waitForEvent('popup');
    await coffee.click();
    const tab = await opened;
    await expect(tab).toHaveURL(url);
    await tab.close();
    await expect(page.locator('#lobby-view')).toBeVisible();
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
