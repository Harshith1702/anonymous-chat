const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyTurnstile } = require('../src/turnstile.mjs');
const { ChatCoordinator, LobbyShard, RoomDirectory } = require('../src/worker.mjs');
const { ChatEngine } = require('../src/chat-engine.mjs');
const { SiteMetrics, visitorHash, visitorCookie } = require('../src/site-metrics.mjs');
const RoomCrypto = require('../uiLayer/room-crypto');

test('production gate accepts correctly verified tokens, rejects replay, and still enforces room credentials', async t => {
  const used = new Set();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { response } = JSON.parse(options.body);
    if (used.has(response)) return Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] });
    used.add(response);
    return Response.json({ success: true, hostname: 'chat.harshithp.me', action: response.startsWith('create') ? 'create-room' : 'join-room' });
  });
  const socket = () => ({ attachment: null, sent: [], serializeAttachment(x) { this.attachment = x; }, deserializeAttachment() { return this.attachment; }, send(x) { this.sent.push(JSON.parse(x)); } });
  const host = socket(), guest = socket();
  const coordinator = new ChatCoordinator({ getWebSockets: () => [host, guest] }, {
    TURNSTILE_SITE_KEY: 'configured', TURNSTILE_SECRET_KEY: 'test-secret', TURNSTILE_HOSTNAME: 'chat.harshithp.me',
  });
  coordinator.engine.onOpen(host);
  coordinator.engine.onOpen(guest);
  const salt = RoomCrypto.createSalt();
  const credentials = await RoomCrypto.derive('test room password', salt);
  const send = (ws, type, data, id) => coordinator.webSocketMessage(ws, JSON.stringify({ type, data, id }));
  const ack = (ws, id) => ws.sent.find(frame => frame.type === 'ack' && frame.id === id).data;
  await send(host, 'create-room', { roomName: 'Verified room', owner: 'Host', maxUsers: 3, version: 1, salt, verifier: credentials.verifier, turnstileToken: 'create-once' }, 1);
  assert.equal(ack(host, 1).ok, true);
  await send(guest, 'join-room', { roomId: 'verified room', username: 'Guest', verifier: credentials.verifier, turnstileToken: 'create-once' }, 2);
  assert.match(ack(guest, 2).error, /verification failed/);
  await send(guest, 'join-room', { roomId: 'verified room', username: 'Guest', verifier: 'A'.repeat(44), turnstileToken: 'join-wrong-password' }, 3);
  assert.match(ack(guest, 3).error, /password is incorrect/);
  await send(guest, 'join-room', { roomId: 'verified room', username: 'Guest', verifier: credentials.verifier, turnstileToken: 'join-correct' }, 4);
  assert.equal(ack(guest, 4).ok, true);
  assert.equal(coordinator.engine.rooms.get('verified room').users.length, 2);
});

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

test('Siteverify accepts a shorter remaining budget and caps the deadline at three seconds', async t => {
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  const verify = async () => Response.json({ success: true, hostname: 'host', action: 'join-room' });
  for (const budget of [undefined, 650, 9000, -1, 'bad']) {
    assert.equal(await verifyTurnstile('token', 'secret', 'host', 'join-room', verify, budget), true);
  }
  assert.deepEqual(timeouts, [3000, 650, 3000, 1, 3000]);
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

test('public room verification survives hibernation and never skips production Turnstile', async () => {
  const host = fakeSocket(), guest = fakeSocket();
  const ctx = { getWebSockets: () => [host, guest] };
  const send = (coordinator, socket, type, data) => coordinator.webSocketMessage(socket, JSON.stringify({ type, data, id: 1 }));
  const gated = new ChatCoordinator(ctx, {});
  gated.engine.onOpen(host);
  gated.engine.onOpen(guest);
  const salt = RoomCrypto.createSalt();
  const create = { roomName: 'Open', owner: 'Host', maxUsers: 4, isPrivate: false, version: 1, salt };
  const join = { roomId: 'open', username: 'Guest', isPrivate: false, salt };
  await send(gated, host, 'create-room', create);
  assert.match(host.sent.at(-1).data.error, /verification failed/);
  const local = { TURNSTILE_DISABLED: 'true' };
  await send(new ChatCoordinator(ctx, local), host, 'create-room', create);
  const key = host.sent.find(frame => frame.type === 'joined-room').data.publicRoomKey;
  await send(new ChatCoordinator(ctx, {}), guest, 'join-room', join);
  assert.match(guest.sent.at(-1).data.error, /verification failed/);
  assert.equal(JSON.stringify(guest.sent).includes(key), false);
  await send(new ChatCoordinator(ctx, local), guest, 'join-room', join);
  assert.equal(guest.sent.find(frame => frame.type === 'joined-room').data.publicRoomKey, key);
});

test('room directory paginates beyond 101 rooms and searches across all active rooms', async () => {
  const storageMap = new Map();
  const directory = new RoomDirectory({
    storage: {
      list: async () => new Map(storageMap),
      put: async (key, val) => storageMap.set(key, val),
      delete: async key => storageMap.delete(key),
    },
  }, {});
  for (let i = 1; i <= 150; i++) {
    await directory.fetch(new Request('https://dir.internal/room/upsert', {
      method: 'POST',
      body: JSON.stringify({ room: { id: 'room-' + i, name: 'Room ' + i, owner: 'Host', isPrivate: true, maxUsers: 10, userCount: 1, encryption: { version: 1, salt: 's' } } }),
    }));
  }
  const page = await (await directory.fetch(new Request('https://dir.internal/rooms?limit=50'))).json();
  assert.equal(page.rooms.length, 50);
  assert.equal(page.total, 150);
  assert.equal(page.hasMore, true);
  assert.equal(page.onlineCount, 150);

  const search = await (await directory.fetch(new Request('https://dir.internal/rooms?q=Room%20149'))).json();
  assert.equal(search.rooms.length, 1);
  assert.equal(search.rooms[0].name, 'Room 149');

  const engine = new ChatEngine({
    getSockets: () => [], getAttachment: () => null, setAttachment: () => {}, send: () => {}, close: () => {},
  });
  assert.equal(engine.maxRooms, 10000);
});

test('sharded LobbyShard and ChatCoordinator sync room discovery, preflight, and aggregate presence', async () => {
  const dirStorage = new Map();
  const shards = new Map();
  const rooms = new Map();
  const makeStub = (nsMap, key, factory) => ({
    fetch: req => {
      if (!nsMap.has(key)) nsMap.set(key, factory(key));
      return nsMap.get(key).fetch(req);
    },
  });
  const env = {
    TURNSTILE_DISABLED: 'true',
    ROOM_DIRECTORY: { idFromName: name => name, get: name => makeStub(new Map([['global', directory]]), name, () => directory) },
    LOBBY_SHARD: { idFromName: name => name, get: name => makeStub(shards, name, () => null) },
    CHAT_COORDINATOR: { idFromName: name => name, get: name => makeStub(rooms, name, () => null) },
  };
  const directory = new RoomDirectory({
    storage: {
      list: async () => new Map(dirStorage),
      put: async (k, v) => dirStorage.set(k, v),
      delete: async k => dirStorage.delete(k),
    },
  }, env);

  const makeShard = shardId => {
    const sockets = [];
    const shardStore = new Map([['shardId', shardId]]);
    const shard = new LobbyShard({
      getWebSockets: () => sockets,
      waitUntil: () => {},
      storage: { get: async k => shardStore.get(k), put: async (k, v) => shardStore.set(k, v) },
    }, env);
    shards.set(shardId, shard);
    return { shard, sockets };
  };
  const s0 = makeShard('lobby-0');
  const s1 = makeShard('lobby-1');
  const mkWs = () => ({ attachment: null, sent: [], serializeAttachment(x) { this.attachment = x; }, deserializeAttachment() { return this.attachment; }, send(x) { this.sent.push(JSON.parse(x)); }, close() {} });
  const ws0 = mkWs();
  const ws1 = mkWs();
  s0.sockets.push(ws0);
  await s0.shard.reportPresence(1, ws0);
  s1.sockets.push(ws1);
  await s1.shard.reportPresence(1, ws1);
  assert.equal(ws0.sent.at(-1).type, 'site-stats');
  assert.equal(ws0.sent.at(-1).data.online, 2);

  const roomSockets = [];
  const hostWs = mkWs();
  roomSockets.push(hostWs);
  const roomCoordinator = new ChatCoordinator({ getWebSockets: () => roomSockets, waitUntil: p => p }, env);
  rooms.set('room:alpha room', roomCoordinator);
  roomCoordinator.engine.onOpen(hostWs);
  hostWs.serializeAttachment({ ...hostWs.deserializeAttachment(), endpointRoomId: 'alpha room' });
  const salt = RoomCrypto.createSalt();
  const creds = await RoomCrypto.derive('strong sharded password', salt);
  await roomCoordinator.webSocketMessage(hostWs, JSON.stringify({
    type: 'create-room', id: 1,
    data: { roomName: 'Alpha Room', owner: 'Host', maxUsers: 10, version: 1, salt, verifier: creds.verifier },
  }));
  await roomCoordinator.syncQueue;

  assert.equal(hostWs.sent.find(f => f.type === 'ack' && f.id === 1).data.ok, true);
  assert.equal(ws1.sent.some(f => f.type === 'rooms-list' && f.data.some(r => r.id === 'alpha room')), true);
  assert.equal(ws1.sent.filter(f => f.type === 'site-stats').at(-1).data.online, 3);

  await s0.shard.webSocketMessage(ws0, JSON.stringify({
    type: 'check-join-room', id: 2,
    data: { roomId: 'alpha room', username: 'Guest', verifier: RoomCrypto.createSalt() },
  }));
  assert.equal(ws0.sent.find(f => f.type === 'ack' && f.id === 2).data.error, 'That password is incorrect.');

  await s0.shard.webSocketMessage(ws0, JSON.stringify({
    type: 'check-join-room', id: 3,
    data: { roomId: 'alpha room', username: 'Guest', verifier: creds.verifier },
  }));
  assert.equal(ws0.sent.find(f => f.type === 'ack' && f.id === 3).data.ok, true);
});

test('lobby search normalizes queries and bounds directory lookups per broadcast', async () => {
  // Directory: case and surrounding spaces are ignored, and the query is capped at 30 characters.
  const storageMap = new Map();
  const directory = new RoomDirectory({
    storage: {
      list: async () => new Map(storageMap),
      put: async (key, value) => storageMap.set(key, value),
      delete: async key => storageMap.delete(key),
    },
  }, {});
  const roomName = 'x'.repeat(30);
  await directory.fetch(new Request('https://dir.internal/room/upsert', {
    method: 'POST',
    body: JSON.stringify({ room: { id: roomName, name: roomName, owner: 'Host', userCount: 1, maxUsers: 10, encryption: { version: 1, salt: 's' } } }),
  }));
  const padded = await (await directory.fetch(new Request('https://dir.internal/rooms?q=' + encodeURIComponent('  ' + roomName.toUpperCase() + '  ')))).json();
  assert.equal(padded.total, 1);
  const overlong = await (await directory.fetch(new Request('https://dir.internal/rooms?q=' + 'x'.repeat(45)))).json();
  assert.equal(overlong.total, 1);

  // Shard: one broadcast serves the default page from the snapshot and at most 20 searches.
  const lookups = [];
  const directoryStub = {
    fetch: async request => {
      const url = new URL(request.url);
      if (url.pathname === '/rooms') lookups.push(url);
      return Response.json({ rooms: [], total: 0, hasMore: false, onlineCount: 1 });
    },
  };
  const sockets = [];
  const env = { ROOM_DIRECTORY: { idFromName: name => name, get: () => directoryStub } };
  const shard = new LobbyShard({
    getWebSockets: () => sockets,
    waitUntil: () => {},
    storage: { get: async () => null, put: async () => {} },
  }, env);
  const mkWs = () => ({ attachment: null, sent: [], serializeAttachment(x) { this.attachment = x; }, deserializeAttachment() { return this.attachment; }, send(x) { this.sent.push(JSON.parse(x)); }, close() {} });
  const ask = async (query, count) => {
    for (let i = 0; i < count; i++) {
      const ws = mkWs();
      sockets.push(ws);
      if (query !== undefined) {
        await shard.webSocketMessage(ws, JSON.stringify({ type: 'list-rooms', data: { query } }));
      }
      if (ws.sent.length) ws.sent.length = 0;
    }
  };
  const plain = mkWs();
  sockets.push(plain);
  for (let i = 0; i < 24; i++) await ask('Search ' + i, 1);
  const fooGroup = [];
  for (const variant of ['  FOO ', 'foo', 'Foo', 'fOo', ' FOO']) {
    const ws = mkWs();
    sockets.push(ws);
    await shard.webSocketMessage(ws, JSON.stringify({ type: 'list-rooms', data: { query: variant } }));
    ws.sent.length = 0;
    fooGroup.push(ws);
  }
  lookups.length = 0;

  const snapshot = { rooms: [{ id: 'snapshot room', name: 'Snapshot room' }], total: 1, hasMore: false };
  await shard.fetch(new Request('https://lobby.internal/broadcast', {
    method: 'POST',
    body: JSON.stringify({ changed: ['snapshot room'], removed: [], online: null, snapshot }),
  }));

  assert.equal(lookups.length, 20);
  assert.equal(new Set(lookups.map(url => url.searchParams.get('q'))).size, 20);
  assert.equal(lookups.every(url => (url.searchParams.get('q') || '').length > 0), true);
  assert.equal(lookups.filter(url => url.searchParams.get('q') === 'foo').length, 1);
  assert.deepEqual(plain.sent.at(-1), { type: 'rooms-list', data: snapshot.rooms });
  for (const ws of fooGroup) {
    assert.equal(ws.sent.filter(f => f.type === 'rooms-meta').at(-1).data.query, 'foo');
  }
});

const fakeSocket = () => ({ attachment: null, sent: [], serializeAttachment(x) { this.attachment = x; }, deserializeAttachment() { return this.attachment; }, send(x) { this.sent.push(JSON.parse(x)); }, close() {} });

test('wrong-password guessing is capped per room across connections, and the lock hides correct passwords', async () => {
  const stored = new Map();
  const sockets = [];
  const ctx = { getWebSockets: () => sockets, storage: { get: async k => stored.get(k), put: async (k, v) => stored.set(k, v) } };
  const host = fakeSocket();
  sockets.push(host);
  const coordinator = new ChatCoordinator(ctx, { TURNSTILE_DISABLED: 'true' });
  coordinator.engine.onOpen(host);
  const salt = RoomCrypto.createSalt();
  const creds = await RoomCrypto.derive('lockout test password', salt);
  await coordinator.webSocketMessage(host, JSON.stringify({ type: 'create-room', id: 1, data: { roomName: 'Lock room', owner: 'Host', maxUsers: 5, version: 1, salt, verifier: creds.verifier } }));
  assert.equal(host.sent.find(f => f.type === 'ack' && f.id === 1).data.ok, true);
  const check = (target, verifier) => target.fetch(new Request('https://room.internal/check-join', {
    method: 'POST', body: JSON.stringify({ roomId: 'lock room', username: 'Guest', verifier }),
  })).then(r => r.json());
  for (let i = 0; i < 20; i++) assert.match((await check(coordinator, RoomCrypto.createSalt())).error, /password is incorrect/);
  assert.match((await check(coordinator, creds.verifier)).error, /Too many incorrect passwords/);
  assert.match((await check(coordinator, RoomCrypto.createSalt())).error, /Too many incorrect passwords/);
  // A cold start (hibernation) keeps the counter because it lives in storage.
  const woke = new ChatCoordinator(ctx, { TURNSTILE_DISABLED: 'true' });
  assert.match((await check(woke, creds.verifier)).error, /Too many incorrect passwords/);
  // The final join path is locked as well.
  const guest = fakeSocket();
  sockets.push(guest);
  coordinator.engine.onOpen(guest);
  await coordinator.webSocketMessage(guest, JSON.stringify({ type: 'join-room', id: 2, data: { roomId: 'lock room', username: 'Guest', verifier: creds.verifier } }));
  assert.match(guest.sent.find(f => f.type === 'ack' && f.id === 2).data.error, /Too many incorrect passwords/);
  assert.equal(coordinator.engine.rooms.get('lock room').users.length, 1);
});

test('room access fails closed when the Turnstile site key is blank, unless explicitly disabled for tests', async () => {
  const attempt = async env => {
    const ws = fakeSocket();
    const coordinator = new ChatCoordinator({ getWebSockets: () => [ws] }, env);
    coordinator.engine.onOpen(ws);
    const salt = RoomCrypto.createSalt();
    const creds = await RoomCrypto.derive('blank key password', salt);
    await coordinator.webSocketMessage(ws, JSON.stringify({ type: 'create-room', id: 1, data: { roomName: 'Blank key', owner: 'Host', maxUsers: 3, version: 1, salt, verifier: creds.verifier } }));
    return ws.sent.find(f => f.type === 'ack' && f.id === 1).data;
  };
  assert.match((await attempt({ TURNSTILE_SITE_KEY: '', TURNSTILE_HOSTNAME: 'chat.harshithp.me' })).error, /verification failed/);
  assert.match((await attempt({})).error, /verification failed/);
  assert.equal((await attempt({ TURNSTILE_DISABLED: 'true' })).ok, true);
});

test('new-visitor writes are capped per minute so cookie-less floods cannot grow storage', async () => {
  const stored = new Map();
  const storage = { get: async key => stored.get(key), put: async entries => { for (const [key, value] of Object.entries(entries)) stored.set(key, value); }, transaction: async fn => fn(storage) };
  const object = new SiteMetrics({ storage });
  let total = 0;
  for (let i = 0; i < 350; i++) {
    const body = await visitorHash('flood-visitor-' + i);
    total = (await object.fetch(new Request('https://internal/', { method: 'POST', body })).then(r => r.json())).uniqueVisitors;
  }
  assert.equal(total, 300);
  assert.equal([...stored.keys()].filter(key => key.startsWith('seen:')).length, 300);
});

test('preflight for an unknown or malformed room never instantiates a room object', async () => {
  const ws = fakeSocket();
  let woken = 0;
  const env = {
    ROOM_DIRECTORY: { idFromName: name => name, get: () => ({ fetch: async () => new Response('{}', { status: 404 }) }) },
    CHAT_COORDINATOR: { idFromName: name => name, get: () => { woken++; return { fetch: async () => Response.json({ ok: true }) }; } },
  };
  const shard = new LobbyShard({ getWebSockets: () => [ws], waitUntil() {}, storage: { get: async () => null, put: async () => {} } }, env);
  for (const [id, roomId] of [[1, 'no-such-room'], [2, 'x'.repeat(5000)], [3, '']]) {
    await shard.webSocketMessage(ws, JSON.stringify({ type: 'check-join-room', id, data: { roomId } }));
    assert.match(ws.sent.find(f => f.type === 'ack' && f.id === id).data.error, /room has closed/);
  }
  assert.equal(woken, 0);
});

test('one address is rate limited on websocket upgrades and visitor calls at the edge', async () => {
  const worker = (await import('../src/worker.mjs')).default;
  const env = { ALLOWED_ORIGINS: 'https://chat.harshithp.me' };
  const call = (path, ip) => worker.fetch(new Request('https://chat.harshithp.me' + path, { headers: { host: 'chat.harshithp.me', 'CF-Connecting-IP': ip } }), env);
  let last;
  for (let i = 0; i < 61; i++) last = await call('/ws', '203.0.113.9');
  assert.equal(last.status, 429);
  assert.notEqual((await call('/ws', '203.0.113.10')).status, 429);
});
