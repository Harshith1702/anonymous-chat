const { test, expect } = require('@playwright/test');

// Only browser tests intercept this third-party script. Production requires real tokens.
const mockApi = `window.turnstile = {
  render(host, options) {
    window.__renders = (window.__renders || 0) + 1;
    window.__challengeOptions = options;
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = 'Complete test security check';
    button.onclick = () => options.callback('test-token'); host.append(button);
    return 'test-widget';
  }, remove() {}
}; window.openChatTurnstileReady();`;

async function openCreate(page) {
  await page.locator('#createRoomBtn').click();
  await page.locator('#createUsername').fill('Test host');
  await page.locator('#newRoomName').fill('Loading ' + Date.now().toString(36));
  await page.locator('#roomPassword').fill('temporary room password');
}

async function config(page) {
  await page.route('**/site-config.json', route => route.fulfill({ json: { turnstileSiteKey: 'mock-site-key' } }));
}

// Control the deadline independently of CPU time spent deriving private room keys.
async function pauseDeadlineClock(page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(new Date(now + 1000));
}

test('stalled Turnstile loading shows a spinner, times out, and successfully retries with a fresh script', async ({ page }) => {
  await page.clock.install();
  await pauseDeadlineClock(page);
  await config(page);
  let scripts = 0;
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js**', route => route.fulfill({
    contentType: 'application/javascript', body: ++scripts === 1 ? '/* Simulate a loaded script that never becomes ready. */' : mockApi,
  }));
  await page.goto('/');
  await openCreate(page);
  await expect.poll(() => scripts).toBe(1);
  await page.locator('#confirmCreateRoom').click();
  await expect(page.locator('#confirmCreateRoom')).toHaveText('Verifying…');
  await expect(page.locator('#createForm')).toHaveAttribute('aria-busy', 'true');
  expect(await page.locator('#confirmCreateRoom').evaluate(el => getComputedStyle(el, '::before').animationName)).toBe('loading-spin');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await page.locator('#confirmCreateRoom').evaluate(el => getComputedStyle(el, '::before').animationName)).toBe('none');
  await page.clock.fastForward(2600);
  await expect(page.locator('#createForm .form-error')).toHaveText(/taking longer/);
  await expect(page.locator('#confirmCreateRoom')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await page.clock.fastForward(8000);
  await expect(page.locator('#createForm .security-status')).toContainText('could not load');
  await page.clock.resume();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('button', { name: 'Complete test security check' }).click();
  await expect(page.locator('#chat-view')).toBeVisible({ timeout: 15000 });
  expect(scripts).toBe(2);
});

test('stalled public room verification retries without a password and clears on close', async ({ page }) => {
  await page.clock.install();
  await config(page);
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js**', route => route.fulfill({ contentType: 'application/javascript', body: mockApi }));
  await page.goto('/');
  await openCreate(page);
  await page.locator('#publicRoom').check();
  await page.locator('#confirmCreateRoom').click();
  const complete = page.getByRole('button', { name: 'Complete test security check' });
  await expect(complete).toBeVisible();
  await expect(page.locator('#confirmCreateRoom')).toHaveText('Verifying…');
  await page.clock.fastForward(2600);
  await expect(page.locator('#createForm .form-error')).toContainText('taking longer');
  await expect(page.locator('#roomPassword')).toBeDisabled();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(complete).toBeVisible();
  expect(await page.evaluate(() => window.__renders)).toBe(2);
  await page.evaluate(() => window.__challengeOptions['error-callback']('110200'));
  await expect(page.locator('#createForm .form-error')).toContainText('not configured');
  await page.keyboard.press('Escape');
  await page.locator('#createRoomBtn').click();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.locator('#roomPassword')).toBeEnabled();
});

test('challenge failure and cancellation restore the form and ignore late success callbacks', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 850 });
  await config(page);
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js**', route => route.fulfill({ contentType: 'application/javascript', body: mockApi }));
  await page.goto('/');
  await openCreate(page);
  await page.locator('#confirmCreateRoom').click();
  await expect(page.getByRole('button', { name: 'Complete test security check' })).toBeVisible();
  expect(await page.evaluate(() => window.__challengeOptions.size)).toBe('compact');
  await page.evaluate(() => window.__challengeOptions['error-callback']('110200'));
  await expect(page.locator('#createForm .form-error')).toHaveText(/not configured for this domain/);
  await expect(page.locator('#confirmCreateRoom')).toBeEnabled();
  await page.locator('#confirmCreateRoom').click();
  await expect(page.getByRole('button', { name: 'Complete test security check' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__challengeOptions.callback('late-token'));
  await expect(page.locator('#chat-view')).not.toBeVisible();
  await expect(page.locator('#createRoomBtn')).toBeEnabled();
  await expect(page.locator('#roomPassword')).toHaveValue('');
});

async function withChallenge(page) {
  await config(page);
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js**', route => route.fulfill({ contentType: 'application/javascript', body: mockApi }));
  await page.goto('/');
}

test('opening each form prepares its own token and only valid submissions consume it', async ({ page, context }) => {
  await withChallenge(page);
  await openCreate(page);
  const name = await page.locator('#newRoomName').inputValue();
  await page.getByRole('button', { name: 'Complete test security check' }).click();
  expect(await page.evaluate(() => window.__challengeOptions.action)).toBe('create-room');
  await expect(page.locator('#chat-view')).toBeHidden();
  await page.locator('#confirmCreateRoom').click();
  await expect(page.locator('#chat-view')).toBeVisible();
  expect(await page.evaluate(() => window.__renders)).toBe(1);

  const guest = await context.newPage();
  const sent = [];
  guest.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    const frame = JSON.parse(payload);
    if (frame.data?.turnstileToken) sent.push(frame.type);
  }));
  await withChallenge(guest);
  await guest.getByRole('button', { name: 'Join room: ' + name, exact: true }).click();
  await guest.getByRole('button', { name: 'Complete test security check' }).click();
  expect(await guest.evaluate(() => window.__challengeOptions.action)).toBe('join-room');
  await guest.locator('#joinUsername').fill('Guest');
  await guest.locator('#joinPassword').fill('wrong password');
  await guest.locator('#confirmJoinRoom').click();
  await expect(guest.locator('#joinForm .form-error')).toContainText('incorrect');
  expect(sent).toEqual([]);
  await guest.locator('#joinPassword').fill('temporary room password');
  await guest.locator('#confirmJoinRoom').click();
  await expect(guest.locator('#chat-view')).toBeVisible();
  expect(await guest.evaluate(() => window.__renders)).toBe(1);
  expect(sent).toEqual(['join-room']);
});

test('an interactive check unlocks the form within three seconds and never submits late', async ({ page }) => {
  await page.clock.install();
  await withChallenge(page);
  await openCreate(page);
  const complete = page.getByRole('button', { name: 'Complete test security check' });
  await expect(complete).toBeVisible();
  expect(await page.evaluate(() => window.__challengeOptions.appearance)).toBe('interaction-only');
  await page.evaluate(() => window.__challengeOptions['before-interactive-callback']());
  const submit = page.locator('#confirmCreateRoom');
  await pauseDeadlineClock(page);
  await submit.click();
  await expect(submit).toHaveText('Verifying…');
  await page.clock.fastForward(2499);
  await expect(submit).toBeDisabled();
  await page.clock.fastForward(1);
  await expect(submit).toBeEnabled();
  await page.clock.resume();
  await expect(page.locator('#createForm .form-error')).toContainText('Finish the check');
  await complete.click();
  await expect(page.locator('#createForm .form-error')).toBeEmpty();
  await expect(page.locator('.security-status')).toContainText('complete');
  await expect(page.locator('#chat-view')).toBeHidden();
  await submit.click();
  await expect(page.locator('#chat-view')).toBeVisible();
  expect(await page.evaluate(() => window.__renders)).toBe(1);
});

test('a token prepared more than four minutes ago is replaced before admission', async ({ page }) => {
  await page.clock.install();
  await withChallenge(page);
  await openCreate(page);
  const complete = page.getByRole('button', { name: 'Complete test security check' });
  await complete.click();
  await page.clock.fastForward(241000);
  await pauseDeadlineClock(page);
  await page.locator('#confirmCreateRoom').click();
  await complete.click();
  await page.clock.resume();
  await expect(page.locator('#chat-view')).toBeVisible();
  expect(await page.evaluate(() => window.__renders)).toBe(2);
});

test('room preflight and final replies taking six seconds do not trigger the old five-second timeout', async ({ page }) => {
  await page.routeWebSocket('**/ws*', client => {
    const server = client.connectToServer();
    const accessIds = new Set();
    client.onMessage(message => {
      const frame = JSON.parse(message.toString());
      if (['check-create-room', 'create-room'].includes(frame.type)) accessIds.add(frame.id);
      server.send(message);
    });
    server.onMessage(message => {
      const frame = JSON.parse(message.toString());
      if (frame.type === 'joined-room' || (frame.type === 'ack' && accessIds.has(frame.id))) {
        setTimeout(() => client.send(message), 6000);
      } else client.send(message);
    });
  });
  await page.goto('/');
  await openCreate(page);
  await page.locator('#confirmCreateRoom').click();
  await expect(page.locator('#chat-view')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#notice')).not.toContainText('expired');
});
