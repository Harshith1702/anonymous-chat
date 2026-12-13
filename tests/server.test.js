const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { WebSocket } = require('ws');
const { createChatServer } = require('../rtrpServer');
const { ChatEngine } = require('../src/chat-engine.mjs');
const RoomCrypto = require('../uiLayer/room-crypto');

const password = 'correct horse room test';

function connectWs(baseURL, { headers } = {}) {
  const emitter = new EventEmitter();
  const wsUrl = baseURL.replace(/^http/, 'ws') + '/ws';
  const ws = new WebSocket(wsUrl, { headers });
  const pending = new Map();
  let nextId = 1;

  emitter.id = null;
  emitter.connected = false;
  emitter.emitEvent = (type, data) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const frame = { type };
    if (data !== undefined) frame.data = data;
    ws.send(JSON.stringify(frame));
  };
  emitter.request = (type, data, timeoutMs = 3000) =>
    new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error('Not connected'));
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Request timed out'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      const frame = { type, id };
      if (data !== undefined) frame.data = data;
      ws.send(JSON.stringify(frame));
    });
  emitter.disconnect = () => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  };

  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === 'welcome') {
      emitter.id = frame.data.id;
      emitter.connected = true;
      emitter.emit('connect');
      return;
    }
    if (frame.type === 'ack') {
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      entry.resolve(frame.data);
      return;
    }
    emitter.emit(frame.type, frame.data);
  });

  ws.on('unexpected-response', (_req, res) => {
    emitter.emit('connect_error', new Error('HTTP ' + res.statusCode));
  });
  ws.on('error', err => {
    if (!emitter.connected) emitter.emit('connect_error', err);
  });
  ws.on('close', () => {
    emitter.connected = false;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error('Disconnected'));
    }
    emitter.emit('disconnect');
  });

  return emitter;
}

const request = (socket, event, data) => socket.request(event, data);

async function fixture(t, options = {}) {
  const wire = [];
  const { server, wss, engine, close } = createChatServer({
    ...options,
    onEvent: (_id, event, data) => wire.push({ event, data }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const clients = [];
  const secrets = new Map();
  const membership = new Map();
  t.after(async () => {
    clients.forEach(client => client.disconnect());
    await close();
  });

  async function client() {
    const socket = connectWs(baseURL);
    clients.push(socket);
    await once(socket, 'rooms-list');
    return socket;
  }

  async function create(socket, name = 'Study room', extra = {}) {
    const salt = RoomCrypto.createSalt();
    const credentials = await RoomCrypto.derive(password, salt);
    const id = name.toLowerCase();
    const result = await request(socket, 'create-room', {
      roomName: name,
      owner: 'Host',
      maxUsers: 10,
      version: 1,
      salt,
      verifier: credentials.verifier,
      ...extra,
    });
    if (result.ok) {
      secrets.set(id, credentials);
      membership.set(socket.id, id);
    }
    return result;
  }

  async function join(socket, id = 'study room', username = 'Guest', extra = {}) {
    const result = await request(socket, 'join-room', {
      roomId: id,
      username,
      verifier: secrets.get(id)?.verifier,
      ...extra,
    });
    if (result.ok) membership.set(socket.id, id);
    return result;
  }

  async function envelope(socket, text = 'Hello', clientId = randomUUID()) {
    const id = membership.get(socket.id);
    return RoomCrypto.encrypt(secrets.get(id).key, text, id, socket.id, clientId);
  }

  async function send(socket, text = 'Hello') {
    return request(socket, 'chat-message', await envelope(socket, text));
  }

  return { wss, engine, client, create, join, send, envelope, secrets, wire, baseURL };
}

test('preflight validates credentials without granting access, and final joining rechecks changed capacity', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  const other = await f.client();
  await f.create(host, 'Preflight room', { maxUsers: 2 });
  const data = { roomId: 'preflight room', username: 'Guest', verifier: f.secrets.get('preflight room').verifier };
  const metadata = await guest.request('room-access-info', { roomId: data.roomId });
  assert.equal(metadata.room.encryption.salt.length, 44);
  assert.equal(metadata.room.verifier, undefined);
  assert.equal(metadata.room.users, undefined);
  assert.match((await guest.request('check-join-room', { ...data, salt: 'outdated' })).error, /encryption settings changed/);
  assert.match((await guest.request('check-join-room', { ...data, verifier: 'A'.repeat(44) })).error, /password is incorrect/);
  assert.match((await guest.request('check-join-room', { ...data, username: 'Host' })).error, /name is already/);
  assert.deepEqual(await guest.request('check-join-room', data), { ok: true });
  assert.equal(f.engine.rooms.get('preflight room').users.length, 1);
  assert.ok((await guest.request('chat-message', {})).error);
  await f.join(other, 'preflight room', 'Other');
  assert.match((await guest.request('join-room', data)).error, /room is full/);
  assert.equal(f.engine.rooms.get('preflight room').users.length, 2);
});

test('creation joins atomically; discovery exposes salt but no password, key, or join verifier', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const lobby = await f.client();
  const changed = once(lobby, 'room-changed');
  const joined = once(host, 'joined-room');
  assert.deepEqual(await f.create(host), { ok: true });
  const [room] = await joined;
  const [summary] = await changed;
  assert.equal(room.userCount, 1);
  assert.equal(summary.userCount, 1);
  assert.equal(summary.isPrivate, true);
  assert.equal(summary.encryption.version, 1);
  assert.equal(summary.users, undefined);
  for (const value of [room, summary]) {
    assert.equal(value.password, undefined);
    assert.equal(value.verifier, undefined);
    assert.equal(value.key, undefined);
    assert.equal(JSON.stringify(value).includes(password), false);
    assert.equal(JSON.stringify(value).includes(f.secrets.get('study room').verifier), false);
  }
});

test('public rooms disclose keys only on admission and enforce capacity, name and instance checks', async t => {
  const f = await fixture(t);
  const host = await f.client(), guest = await f.client(), lobby = await f.client();
  const salt = RoomCrypto.createSalt();
  const create = { roomName: 'Cafe', owner: 'Host', maxUsers: 2, version: 1, salt, isPrivate: false };
  const join = { roomId: 'cafe', username: 'Guest', isPrivate: false, salt };
  assert.ok((await host.request('create-room', { ...create, isPrivate: 'false' })).error);
  assert.ok((await host.request('create-room', { ...create, isPrivate: undefined })).error);
  assert.deepEqual(await host.request('check-create-room', create), { ok: true });
  const joined = once(host, 'joined-room'), changed = once(lobby, 'room-changed');
  assert.deepEqual(await host.request('create-room', create), { ok: true });
  const [{ publicRoomKey }] = await joined;
  assert.equal(Buffer.from(publicRoomKey, 'base64').length, 32);
  const [summary] = await changed;
  assert.equal(summary.isPrivate, false);
  assert.equal(summary.publicRoomKey, undefined);
  assert.deepEqual((await guest.request('room-access-info', { roomId: 'cafe' })).room, summary);
  assert.ok((await guest.request('join-room', { ...join, salt: 'stale' })).error);
  assert.ok((await guest.request('join-room', { ...join, verifier: RoomCrypto.createSalt() })).error);
  assert.match((await guest.request('join-room', { ...join, username: 'host' })).error, /already/);
  assert.deepEqual(await guest.request('check-join-room', join), { ok: true });
  const admitted = once(guest, 'joined-room'), updated = once(host, 'room-updated');
  assert.deepEqual(await guest.request('join-room', join), { ok: true });
  assert.equal((await admitted)[0].publicRoomKey, publicRoomKey);
  assert.equal((await updated)[0].publicRoomKey, undefined);
  assert.match((await lobby.request('join-room', { ...join, username: 'Third' })).error, /full/);
  assert.ok((await guest.request('chat-message', { text: 'plain' })).error);
  await host.request('leave-room');
  await f.create(host, 'Cafe');
  const privateSalt = f.engine.rooms.get('cafe').salt;
  assert.match((await lobby.request('join-room', { ...join, salt: privateSalt })).error, /password is incorrect/);
});

test('malformed, mixed-mode, and legacy plaintext requests fail closed', async t => {
  const f = await fixture(t);
  const host = await f.client();
  assert.ok((await request(host, 'create-room', null)).error);
  assert.ok((await f.create(host, 'Invalid', { maxUsers: null })).error);
  assert.ok((await f.create(host, 'Invalid', { maxUsers: 2.5 })).error);
  assert.ok((await f.create(host, 'Invalid', { isPrivate: false })).error);
  assert.ok((await f.create(host, 'Invalid', { password })).error);
  await f.create(host);
  assert.ok((await request(host, 'chat-message', 'Readable plaintext')).error);
  assert.ok((await request(host, 'chat-message', { text: 'Readable plaintext', clientId: randomUUID() })).error);
  assert.ok((await request(host, 'chat-message', { ...await f.envelope(host), iv: 'bad' })).error);
  assert.ok((await request(host, 'chat-message', { ...await f.envelope(host), clientId: '' })).error);
});

test('password verifier, capacity, and case-insensitive usernames are enforced', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  const third = await f.client();
  await f.create(host, 'Small', { maxUsers: 2 });
  assert.ok((await f.join(guest, 'small', 'Guest', { verifier: RoomCrypto.createSalt() })).error);
  assert.ok((await f.join(guest, 'small', 'Guest', { password })).error);
  assert.ok((await f.join(guest, 'small', 'host')).error);
  assert.deepEqual(await f.join(guest, 'small'), { ok: true });
  assert.ok((await f.join(guest, 'small', 'Another')).error);
  assert.ok((await f.join(third, 'small', 'Third')).error);
});

test('wire data contains ciphertext only, members can decrypt, and outsiders receive nothing', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  const outside = await f.client();
  const otherRoom = await f.client();
  await f.create(host);
  await f.join(guest);
  await f.create(otherRoom, 'Unrelated room');
  const outsideMessages = [];
  outside.on('room-message', m => outsideMessages.push(m));
  otherRoom.on('room-message', m => outsideMessages.push(m));
  const typing = [];
  guest.on('typing-users', users => typing.push(users));
  for (let i = 0; i < 100; i++) host.emitEvent('typing', true);
  const received = once(guest, 'room-message');
  const text = '<img src=x onerror=alert(1)> private content';
  assert.deepEqual(await f.send(host, text), { ok: true });
  const [message] = await received;
  assert.equal(message.text, undefined);
  assert.equal(message.v, 1);
  assert.equal(await RoomCrypto.decrypt(f.secrets.get('study room').key, message, 'study room'), text);
  await f.send(guest, 'Barrier');
  assert.deepEqual(typing, [['Host'], []]);
  assert.equal(outsideMessages.length, 0);
  assert.equal(JSON.stringify(f.wire).includes(text), false);
  assert.equal(JSON.stringify(f.wire).includes(password), false);
  assert.ok((await request(outside, 'chat-message', { ...await f.envelope(host), roomId: 'study room' })).error);
});

test('late joiners receive no message history', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  await f.create(host);
  await f.send(host, 'This must not be replayed');
  const messages = [];
  guest.on('room-message', m => messages.push(m));
  await f.join(guest);
  await f.send(guest, 'Barrier');
  assert.equal(messages.filter(m => m.type === 'user').length, 1);
  assert.equal(
    await RoomCrypto.decrypt(f.secrets.get('study room').key, messages.find(m => m.type === 'user'), 'study room'),
    'Barrier'
  );
});

test('host departure revokes active membership and removes the room', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  const lobby = await f.client();
  await f.create(host);
  await f.join(guest);
  const deleted = once(guest, 'room-deleted');
  const removed = once(lobby, 'room-removed');
  host.disconnect();
  assert.equal((await deleted)[0], 'study room');
  assert.equal((await removed)[0], 'study room');
  assert.ok((await f.send(guest, 'Stale message')).error);
  const list = once(guest, 'rooms-list');
  guest.emitEvent('list-rooms');
  assert.deepEqual((await list)[0], []);
});

test('switching rooms removes old membership; chat members get no lobby updates', async t => {
  const f = await fixture(t);
  const first = await f.client();
  const second = await f.client();
  const guest = await f.client();
  await f.create(first, 'First');
  await f.create(second, 'Second', { owner: 'Second host' });
  await f.join(guest, 'first');
  let updates = 0;
  guest.on('room-changed', () => updates++);
  await f.join(guest, 'second');
  const list = once(first, 'rooms-list');
  await first.request('leave-room');
  assert.deepEqual((await list)[0].map(room => room.id), ['second']);
  assert.equal(updates, 0);
});

test('retrying encrypted messages does not deliver duplicates', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  await f.create(host);
  await f.join(guest);
  const messages = [];
  guest.on('room-message', m => messages.push(m));
  const envelope = await f.envelope(host, 'Send once');
  assert.deepEqual(await request(host, 'chat-message', envelope), { ok: true });
  assert.deepEqual(await request(host, 'chat-message', envelope), { ok: true });
  await f.send(guest, 'Barrier');
  assert.equal(messages.filter(m => m.clientId === envelope.clientId).length, 1);
});

test('quick encrypted conversations remain accepted', async t => {
  const f = await fixture(t);
  const host = await f.client();
  await f.create(host);
  for (let i = 0; i < 30; i++) assert.deepEqual(await f.send(host, 'Short message ' + i), { ok: true });
});

test('HTML cannot be cached as a restorable session', async t => {
  const f = await fixture(t);
  const response = await fetch(f.baseURL);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
});

test('Web Crypto authenticates message data and uses non-exportable room keys', async () => {
  const salt = RoomCrypto.createSalt();
  const a = await RoomCrypto.derive(password, salt);
  const b = await RoomCrypto.derive(password, salt);
  const wrong = await RoomCrypto.derive('a different strong password', salt);
  assert.equal(a.verifier, b.verifier);
  assert.equal(a.key.extractable, false);
  const payload = await RoomCrypto.encrypt(a.key, 'Private message', 'room', 'sender', 'id');
  const message = { ...payload, senderId: 'sender' };
  assert.equal(await RoomCrypto.decrypt(b.key, message, 'room'), 'Private message');
  await assert.rejects(() => RoomCrypto.decrypt(wrong.key, message, 'room'));
  await assert.rejects(() => RoomCrypto.decrypt(b.key, message, 'other room'));
  await assert.rejects(() => RoomCrypto.decrypt(b.key, { ...message, senderId: 'impostor' }, 'room'));
  await assert.rejects(() => RoomCrypto.decrypt(b.key, { ...message, clientId: 'changed' }, 'room'));
  const bytes = Buffer.from(message.ciphertext, 'base64');
  bytes[0] ^= 1;
  await assert.rejects(() => RoomCrypto.decrypt(b.key, { ...message, ciphertext: bytes.toString('base64') }, 'room'));
  await assert.rejects(() => RoomCrypto.derive('short', salt), /6–128/);
  assert.equal((await RoomCrypto.derive('six-ok', salt)).key.extractable, false);
});

test('unrelated and opaque browser origins cannot connect through either HTTP or WebSocket', async t => {
  const f = await fixture(t);
  for (const origin of ['https://untrusted.example', 'null', f.baseURL + '/fake-path']) {
    const socket = connectWs(f.baseURL, { headers: { Origin: origin } });
    await once(socket, 'connect_error');
    socket.disconnect();
    const response = await fetch(f.baseURL + '/ws', { headers: { Origin: origin } });
    assert.equal(response.status, 403);
  }
  const sameOrigin = connectWs(f.baseURL, { headers: { Origin: f.baseURL } });
  await once(sameOrigin, 'connect');
  sameOrigin.disconnect();
});

test('static routing and response policies do not expose server files or saved sessions', async t => {
  const f = await fixture(t);
  const response = await fetch(f.baseURL);
  const csp = response.headers.get('content-security-policy');
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.ok(!csp.includes('unsafe-inline'));
  assert.ok(!csp.includes('unsafe-eval'));
  assert.equal(response.headers.get('x-powered-by'), null);
  for (const path of ['/.env', '/.git/config', '/rtrpServer.js', '/package.json', '/SECURITY.md', '/docs/report.docx', '/..%2FrtrpServer.js']) {
    const hidden = await fetch(f.baseURL + path);
    assert.ok([400, 403, 404].includes(hidden.status), path + ' unexpectedly exposed');
  }
  const wsHttp = await fetch(f.baseURL + '/ws');
  assert.equal(wsHttp.status, 426);
  assert.equal(wsHttp.headers.get('cache-control'), 'no-store');
});

test('listing and event floods are bounded without breaking another connection', async t => {
  const f = await fixture(t);
  const flood = await f.client();
  const healthy = await f.client();
  let lists = 0;
  flood.on('rooms-list', () => lists++);
  for (let i = 0; i < 30; i++) flood.emitEvent('list-rooms');
  await f.create(flood, 'Flood fixture');
  assert.ok(lists <= 9);
  const disconnected = once(flood, 'disconnect');
  for (let i = 0; i < 300; i++) flood.emitEvent('unknown-event', i);
  await disconnected;
  assert.deepEqual(await f.create(healthy, 'Healthy room'), { ok: true });
  assert.deepEqual(await f.send(healthy, 'Still working'), { ok: true });
});

test('malformed and oversized socket payloads cannot crash or bypass the relay', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const healthy = await f.client();
  await f.create(host);
  for (const value of [null, [], {}, 0, true, 'plain', { v: 1 }, { v: 1, iv: {}, ciphertext: [] }, { v: 1, clientId: '__proto__', iv: '!!!!', ciphertext: 'bad' }]) {
    assert.ok((await request(host, 'chat-message', value)).error);
  }
  const gone = once(host, 'disconnect');
  host.emitEvent('chat-message', 'x'.repeat(20000));
  await gone;
  assert.deepEqual(await f.create(healthy, 'Surviving room'), { ok: true });
  assert.deepEqual(await f.send(healthy, 'Server survived'), { ok: true });
});

test('the configured public deployment origin works behind a reverse proxy', async t => {
  assert.throws(() => createChatServer({ externalUrl: 'javascript:alert(1)' }));
  const publicOrigin = 'https://deployment.example';
  const f = await fixture(t, { externalUrl: publicOrigin });
  const socket = connectWs(f.baseURL, { headers: { Origin: publicOrigin, Host: 'internal-proxy:10000' } });
  await once(socket, 'connect');
  socket.disconnect();
  const response = await fetch(f.baseURL);
  assert.ok(response.headers.get('content-security-policy').includes('wss://deployment.example'));
});

test('rate-limited snapshots do not strand a returning user outside lobby updates', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  const newcomer = await f.client();
  await f.create(host);
  for (let i = 0; i < 30; i++) guest.emitEvent('list-rooms');
  await f.join(guest);
  await guest.request('leave-room');
  const serverSocket = [...f.wss.clients].find(ws => f.engine.getAttachment(ws)?.id === guest.id);
  assert.equal(f.engine.getAttachment(serverSocket).lobby, true);
  assert.ok(f.engine.getVolatile(serverSocket).listTimer);
  const changed = once(guest, 'room-changed');
  await f.create(newcomer, 'New lobby room');
  assert.equal((await changed)[0].id, 'new lobby room');
});

test('Durable Object hibernation rehydrates active rooms and memberships without message persistence', async () => {
  const attachments = new Map();
  const outbox = new Map();
  const makeSocket = name => {
    const ws = { name, closed: false };
    outbox.set(ws, []);
    return ws;
  };
  const adapter = {
    getSockets: () => [...outbox.keys()].filter(ws => !ws.closed),
    getAttachment: ws => {
      const value = attachments.get(ws);
      return value ? JSON.parse(value) : null;
    },
    setAttachment: (ws, data) => attachments.set(ws, JSON.stringify(data)),
    send: (ws, text) => outbox.get(ws).push(JSON.parse(text)),
    close: ws => { ws.closed = true; },
  };

  const hostWs = makeSocket('host');
  const guestWs = makeSocket('guest');
  const firstInstance = new ChatEngine(adapter);
  firstInstance.onOpen(hostWs);
  firstInstance.onOpen(guestWs);

  const salt = RoomCrypto.createSalt();
  const creds = await RoomCrypto.derive(password, salt);
  firstInstance.onMessage(hostWs, JSON.stringify({
    type: 'create-room',
    id: 1,
    data: { roomName: 'Hibernate Room', owner: 'Host', maxUsers: 5, version: 1, salt, verifier: creds.verifier },
  }));
  firstInstance.onMessage(guestWs, JSON.stringify({
    type: 'join-room',
    id: 2,
    data: { roomId: 'hibernate room', username: 'Guest', verifier: creds.verifier },
  }));

  // Simulate DO eviction from memory and cold wake into a brand new ChatEngine instance.
  const wokeInstance = new ChatEngine(adapter);
  const hostId = adapter.getAttachment(hostWs).id;
  const envelope = await RoomCrypto.encrypt(creds.key, 'After hibernation', 'hibernate room', hostId, randomUUID());
  outbox.get(guestWs).length = 0;

  wokeInstance.onMessage(hostWs, JSON.stringify({ type: 'chat-message', id: 3, data: envelope }));
  const delivered = outbox.get(guestWs).find(frame => frame.type === 'room-message');
  assert.ok(delivered);
  assert.equal(await RoomCrypto.decrypt(creds.key, delivered.data, 'hibernate room'), 'After hibernation');
  assert.equal(JSON.stringify([...attachments.values()]).includes('After hibernation'), false);

  wokeInstance.onClose(hostWs);
  assert.ok(outbox.get(guestWs).some(frame => frame.type === 'room-deleted' && frame.data === 'hibernate room'));
});

test('names cannot hide behind invisible characters or duplicate an existing member', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  assert.match((await f.create(host, 'Zero\u200Bwidth')).error, /invisible/);
  assert.match((await f.create(host, 'Bidi room', { owner: 'Host\u202Eevil' })).error, /invisible/);
  assert.match((await f.create(host, 'Blank owner', { owner: '\u3164\u3164' })).error, /invisible/);
  assert.deepEqual(await f.create(host, 'Names room'), { ok: true });
  assert.match((await f.join(guest, 'names room', 'Ho\u200Dst')).error, /already in this room/);
  assert.match((await f.join(guest, 'names room', '\uFF28\uFF2F\uFF33\uFF34')).error, /already in this room/);
  assert.match((await f.join(guest, 'names room', 'Gu\u200Best')).error, /invisible/);
  assert.deepEqual(await f.join(guest, 'names room', 'Guest'), { ok: true });
});

test('lookalike Cyrillic and Greek letters cannot impersonate a Latin name', async t => {
  const f = await fixture(t);
  const host = await f.client();
  const guest = await f.client();
  assert.match((await f.create(host, 'Mixed room', { owner: 'H\u043Est' })).error, /mix Latin/);
  assert.deepEqual(await f.create(host, 'Script room', { owner: '\u0441\u043E\u0440' }), { ok: true });
  assert.match((await f.join(guest, 'script room', 'cop')).error, /already in this room/);
  assert.match((await f.join(guest, 'script room', '\u0430dmin')).error, /mix Latin/);
  assert.match((await f.join(guest, 'script room', '\u03B1dmin')).error, /mix Latin/);
  assert.deepEqual(await f.join(guest, 'script room', '\u041F\u0440\u0438\u0432\u0435\u0442'), { ok: true });
});
