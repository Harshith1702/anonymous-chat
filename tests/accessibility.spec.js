const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;

for (const theme of ['light', 'dark']) {
  test(`${theme}: public pages and room dialogs have no automated WCAG A/AA violations`, async ({ page }) => {
    for (const path of ['/', '/privacy', '/missing-page']) {
      await page.goto(path);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(result.violations.map(v => ({ id: v.id, impact: v.impact, targets: v.nodes.map(n => n.target) }))).toEqual([]);
    }
    await page.goto('/');
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await page.locator('#createRoomBtn').click();
    const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(result.violations.map(v => ({ id: v.id, impact: v.impact, targets: v.nodes.map(n => n.target) }))).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.locator('#createRoomBtn')).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#menuBtn').click();
    const mobileMenuResult = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(mobileMenuResult.violations.map(v => ({ id: v.id, impact: v.impact, targets: v.nodes.map(n => n.target) }))).toEqual([]);
    await page.keyboard.press('Escape');
  });
}
