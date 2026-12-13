// Render the static social card using the same artwork and theme as the lobby.
const { chromium } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const assets = path.join(__dirname, '..', 'uiLayer');

async function render() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, reducedMotion: 'reduce' });
    const source = fs.readFileSync(path.join(assets, 'homeView.html'), 'utf8');
    await page.setContent('<!doctype html><html lang="en" data-theme="dark"><body></body></html>');
    const css = fs.readFileSync(path.join(assets, 'design.css'), 'utf8').trimStart();
    await page.addStyleTag({ content: css });
    await page.addStyleTag({ content: `
      body { padding: 66px 74px; height: 630px; display: flex; flex-direction: column; justify-content: space-between; }
      .brand { font-size: 34px; letter-spacing: -1px; gap: 16px; }
      .brand svg { width: 46px; height: 46px; }
      .lobby-heading { padding: 0; }
      .lobby-heading h1 { font-size: 90px; }
      .lobby-heading h1 span { display: block; }
      .conversation-art { width: 420px; max-width: none; }
      footer { padding-top: 28px; border-top: 2px solid var(--border); color: var(--muted); font-size: 30px; }
    ` });
    await page.evaluate(html => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      for (const selector of ['.svg-defs', '.desktop-brand', '.lobby-heading']) document.body.append(doc.querySelector(selector));
      document.querySelector('.lobby-subtitle').remove();
      const footer = document.createElement('footer');
      footer.textContent = 'Public and private rooms. No sign-up.';
      document.body.append(footer);
    }, source);
    await page.screenshot({ path: path.join(assets, 'og-image.png') });
  } finally { await browser.close(); }
}
render().catch(error => { console.error(error); process.exitCode = 1; });
