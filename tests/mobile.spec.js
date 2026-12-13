const { test, expect } = require('@playwright/test');

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test('lobby explains retention, respects reduced motion and supports narrow screens', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.locator('.session-note')).toContainText('Leaving clears the chat from your tab');
  await expect(page.locator('.reply-bubble')).toHaveCSS('animation-name', 'none');
  await page.getByText('What does Open Chat keep?', { exact: true }).click();
  await expect(page.locator('details[open] p')).toContainText('visitor counter');
  for (const width of [320, 390, 600, 601, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 720 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(page.locator('.reply-bubble')).toHaveCSS('animation-name', 'appear');
});

test('keyboard resizing, panning and closing preserve the draft and normal chat size', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('meta[name="viewport"]')).not.toHaveAttribute('content', /user-scalable=no|maximum-scale/);
  await page.locator('#createRoomBtn').tap();
  await page.locator('#createUsername').fill('Host');
  await page.locator('#newRoomName').fill('Keyboard ' + Date.now().toString(36));
  await page.locator('#publicRoom').check();
  await page.locator('#confirmCreateRoom').tap();
  const input = page.locator('#message-input');
  await expect(input).toBeVisible({ timeout: 12000 });
  await input.tap();
  await input.fill('Keep my draft');
  expect(await input.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
  // Browser automation doesn't launch a real OS keyboard. Replay visual viewport events,
  // including Android Back where the input stays focused, and a separate pinch zoom.
  async function resize(height, offsetTop, scale = 1) {
    await page.evaluate(values => {
      for (const [name, value] of Object.entries(values)) {
        Object.defineProperty(visualViewport, name, { configurable: true, value });
      }
      visualViewport.dispatchEvent(new Event('resize'));
      visualViewport.dispatchEvent(new Event('scroll'));
    }, { height, offsetTop, scale });
  }
  const chat = page.locator('#chat-view');
  await resize(339, 45);
  await expect(chat).toHaveCSS('height', '339px');
  await expect(chat).toHaveCSS('top', '45px');
  const box = await input.boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual(384);
  await resize(844, 0);
  await expect(chat).toHaveCSS('height', '844px');
  await expect(chat).toHaveCSS('top', '0px');
  await resize(310, 30);
  await expect(chat).toHaveCSS('height', '310px');
  await resize(422, 30, 2);
  await expect(chat).toHaveCSS('height', '844px');
  await input.blur();
  await resize(844, 0);
  await expect(input).toHaveValue('Keep my draft');
  await expect(chat).toHaveCSS('top', '0px');
  await page.locator('#send-btn').tap();
  await expect(page.locator('.message')).toContainText('Keep my draft');
});
