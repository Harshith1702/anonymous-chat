const { test, expect } = require('@playwright/test');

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
