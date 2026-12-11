const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyTurnstile } = require('../src/turnstile.mjs');
const { ChatCoordinator } = require('../src/worker.mjs');
const { SiteMetrics, visitorHash, visitorCookie } = require('../src/site-metrics.mjs');

test('visitor totals deduplicate cookies and survive object recreation without storing raw identifiers', async () => {
  const stored = new Map();
  const storage = { get: async key => stored.get(key), put: async entries => { for (const [key, value] of Object.entries(entries)) stored.set(key, value); }, transaction: async fn => fn(storage) };
  const visitor = visitorCookie(new Request('https://chat.harshithp.me'));
  assert.match(visitor.cookie, /HttpOnly; SameSite=Strict; Secure/);
  assert.equal(visitorCookie(new Request('https://chat.harshithp.me', { headers: { cookie: visitor.cookie.split(';')[0] } })).id, visitor.id);
  const hash = await visitorHash(visitor.id);
  const visit = object => object.fetch(new Request('https://internal/', { method: 'POST', body: hash })).then(r => r.json());
  const object = new SiteMetrics({ storage });
  assert.equal((await visit(object)).uniqueVisitors, 1);
  assert.equal((await visit(new SiteMetrics({ storage }))).uniqueVisitors, 1);
  assert.equal(JSON.stringify([...stored]).includes(visitor.id), false);
  assert.equal((await object.fetch(new Request('https://internal/', { method: 'POST', body: 'invalid' }))).status, 400);
});

test('Turnstile fails closed for missing, forged, expired, wrong-host and wrong-action tokens', async () => {
  const verify = (token, payload, secret = 'test-secret') => verifyTurnstile(token, secret, 'chat.harshithp.me', 'join-room',
    async () => Response.json(payload));
  assert.equal(await verify('', { success: true }), false);
  assert.equal(await verify('token', {}, ''), false);
  assert.equal(await verify('token', { success: false, 'error-codes': ['timeout-or-duplicate'] }), false);
  assert.equal(await verify('token', { success: true, hostname: 'evil.example', action: 'join-room' }), false);
  assert.equal(await verify('token', { success: true, hostname: 'chat.harshithp.me', action: 'create-room' }), false);
  assert.equal(await verify('token', { success: true, hostname: 'chat.harshithp.me', action: 'join-room' }), true);
  assert.equal(await verifyTurnstile('token', 'secret', 'host', 'action', async () => { throw Error('offline'); }), false);
});

test('production room access fails closed without a server secret, before engine membership changes', async () => {
  const ws = { attachment: null, sent: [], serializeAttachment(x) { this.attachment = x; }, deserializeAttachment() { return this.attachment; }, send(x) { this.sent.push(JSON.parse(x)); } };
  const coordinator = new ChatCoordinator({ getWebSockets: () => [ws] }, { TURNSTILE_SITE_KEY: 'configured', TURNSTILE_HOSTNAME: 'chat.harshithp.me' });
  coordinator.engine.onOpen(ws);
  for (const type of ['create-room', 'join-room']) {
    await coordinator.webSocketMessage(ws, JSON.stringify({ type, id: 1, data: { turnstileToken: 'forged' } }));
    assert.match(ws.sent.at(-1).data.error, /verification failed/);
  }
  assert.equal(coordinator.engine.rooms.size, 0);
});
