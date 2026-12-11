// Sharded load smoke: drives the real Worker (LobbyShard + RoomDirectory + per-room ChatCoordinator)
// under `wrangler dev --env test` over real WebSockets. tests/load-smoke.cjs covers the Node ChatEngine path;
// this one covers what only exists inside workerd. Run with: npm run test:load:sharded
//
// Tunables (env): LOAD_MEMBERS (default 25), LOAD_MESSAGES per member (10), LOAD_LOBBY lobby sockets (24).
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WebSocket } = require('ws');
const RoomCrypto = require('../uiLayer/room-crypto');

const ROOT = path.join(__dirname, '..');
const PORT = 4175; // fixed: wrangler.jsonc env.test only allows Origin http://127.0.0.1:4175
const HTTP = 'http://127.0.0.1:' + PORT;
const WS_URL = 'ws://127.0.0.1:' + PORT + '/ws';
const READY_BUDGET_MS = 120000;
const WAIT_MS = 20000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function intEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer in ${min}..${max}`);
  return value;
}
const MEMBERS = intEnv('LOAD_MEMBERS', 25, 2, 100); // create-room allows at most 100 users
const MESSAGES = intEnv('LOAD_MESSAGES', 10, 1, 50); // engine allows 60 chat messages / 10s / socket
const LOBBY = intEnv('LOAD_LOBBY', 24, 2, 100);

async function alive() {
  try {
    const response = await fetch(HTTP + '/', { signal: AbortSignal.timeout(2000) });
    return response.status === 200;
  } catch {
    return false;
  }
}

async function startServer() {
  if (await alive()) {
    console.log('Reusing the server already answering on ' + HTTP + ' (it will not be stopped).');
    return { stop() {} };
  }
  const bin = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const args = ['dev', '--env', 'test', '--port', String(PORT), '--ip', '127.0.0.1'];
  const detached = process.platform !== 'win32';
  const options = { cwd: ROOT, detached, stdio: ['ignore', 'pipe', 'pipe'] };
  const child = fs.existsSync(bin)
    ? spawn(process.execPath, [bin, ...args], options)
    : spawn('npx', ['wrangler', ...args], { ...options, shell: true });
  const tail = [];
  const capture = chunk => {
    for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) tail.push(line);
    while (tail.length > 60) tail.shift();
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  let exited = false;
  child.once('exit', () => { exited = true; });
  const stop = () => {
    if (exited || !child.pid) return;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } }
  };
  process.once('SIGINT', () => { stop(); process.exit(130); });
  const deadline = Date.now() + READY_BUDGET_MS;
  while (Date.now() < deadline) {
    if (exited) { stop(); throw new Error('wrangler dev exited early:\n' + tail.join('\n')); }
    if (await alive()) return { stop };
    await sleep(500);
  }
  stop();
  throw new Error('wrangler dev was not ready within ' + READY_BUDGET_MS / 1000 + 's:\n' + tail.join('\n'));
}

const latencies = [];

function connect(url) {
  const ws = new WebSocket(url, { headers: { Origin: HTTP } });
  const client = {
    ws, id: null, sharded: null, online: null, meta: null, rooms: null,
    received: 0, messages: new Map(), roomMessagesAny: 0, deleted: false, closed: false,
    pending: new Map(), nextId: 1,
  };
  client.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Socket never sent welcome: ' + url)), WAIT_MS);
    ws.once('error', error => { clearTimeout(timer); reject(error); });
    ws.on('close', () => { client.closed = true; });
    ws.on('message', raw => {
      const frame = JSON.parse(raw);
      const { type, data } = frame;
      if (type === 'welcome') { client.id = data.id; client.sharded = data.sharded; clearTimeout(timer); resolve(); }
      else if (type === 'site-stats') client.online = data.online;
      else if (type === 'rooms-meta') client.meta = data;
      else if (type === 'rooms-list') client.rooms = data;
      else if (type === 'room-deleted') client.deleted = true;
      else if (type === 'room-message') {
        client.roomMessagesAny++;
        if (data.type === 'user') { client.received++; client.messages.set(data.clientId, data); }
      } else if (type === 'ack') {
        const pending = client.pending.get(frame.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        client.pending.delete(frame.id);
        if (pending.type === 'chat-message') latencies.push(performance.now() - pending.start);
        pending.resolve(data);
      }
    });
  });
  client.send = (type, data) => ws.send(JSON.stringify({ type, data }));
  client.request = (type, data) => new Promise((resolve, reject) => {
    const id = client.nextId++;
    const timer = setTimeout(() => { client.pending.delete(id); reject(new Error('Request timed out: ' + type)); }, WAIT_MS);
    client.pending.set(id, { resolve, timer, type, start: performance.now() });
    ws.send(JSON.stringify({ type, data, id }));
  });
  return client.ready.then(() => client);
}

async function waitFor(label, check, ms = WAIT_MS) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for: ' + label);
    await sleep(25);
  }
}

// Presence reaches shards by broadcast, so wait until every lobby socket agrees and the value holds still.
async function settledOnline(lobby) {
  let last = null;
  let since = 0;
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const first = lobby[0].online;
    const agreed = typeof first === 'number' && lobby.every(client => client.online === first) ? first : null;
    if (agreed !== null && agreed === last) {
      if (Date.now() - since >= 400) return agreed;
    } else {
      last = agreed;
      since = Date.now();
    }
    await sleep(25);
  }
  throw new Error('Lobby sockets never agreed on an online count: ' + JSON.stringify(lobby.map(client => client.online)));
}

const percentile = (sorted, p) => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))].toFixed(2));

async function run() {
  const roomName = 'load ' + randomUUID().slice(0, 8);
  const roomId = roomName.toLowerCase();
  const roomUrl = WS_URL + '?room=' + encodeURIComponent(roomId);
  const clients = [];
  const track = async url => { const client = await connect(url); clients.push(client); return client; };
  const server = await startServer();
  try {
    // 1. Lobby sockets. The Worker picks one of 8 shards at random per connection and overwrites any client
    //    X-Shard-Id header, so we cannot pin shards; this many sockets makes a single shard astronomically unlikely.
    const lobby = await Promise.all(Array.from({ length: LOBBY }, () => track(WS_URL)));
    for (const client of lobby) assert.equal(client.sharded, true, 'lobby welcome must report sharded: true');
    await waitFor('initial rooms-list on every lobby socket', () => lobby.every(client => Array.isArray(client.rooms)));

    // 2. Scope every lobby socket's snapshot to our room name, so lobby broadcasts reveal create/delete without
    //    any public directory endpoint (the Worker exposes none).
    lobby.forEach(client => client.send('list-rooms', { query: roomName }));
    await waitFor('lobby query applied', () => lobby.every(client => client.meta?.query === roomName && client.rooms.length === 0));
    const baseline = await settledOnline(lobby);
    assert.ok(baseline >= LOBBY, 'online baseline should include every lobby socket');

    // 3. Room sockets go through /ws?room=<id>, which sets X-Room-Id -> endpointRoomId.
    const members = await Promise.all(Array.from({ length: MEMBERS }, () => track(roomUrl)));
    for (const client of members) assert.equal(client.sharded, true, 'room welcome must report sharded: true');
    const salt = RoomCrypto.createSalt();
    const credentials = await RoomCrypto.derive('sharded load temporary password', salt);
    assert.equal((await members[0].request('create-room', {
      roomName, owner: 'Member0', maxUsers: MEMBERS, version: 1, salt, verifier: credentials.verifier,
    })).ok, true, 'host create-room must ack ok');

    // 4. Directory flush must fan the new room out to lobby sockets on every shard.
    await waitFor('new room visible on every lobby socket', () => lobby.every(client => client.rooms.some(room => room.id === roomId)));

    // 5. Preflight through a lobby socket: wrong verifier, then the right one.
    const wrong = await lobby[0].request('check-join-room', { roomId, username: 'Preflight', verifier: RoomCrypto.createSalt() });
    assert.equal(wrong.error, 'That password is incorrect.');
    const right = await lobby[0].request('check-join-room', { roomId, username: 'Preflight', verifier: credentials.verifier });
    assert.equal(right.ok, true, 'correct verifier must pass preflight');

    // 6. Joiners.
    await Promise.all(members.slice(1).map(async (client, index) => {
      const ack = await client.request('join-room', { roomId, username: 'Member' + (index + 1), verifier: credentials.verifier });
      assert.equal(ack.ok, true, 'join-room must ack ok');
    }));

    // 7. Aggregate presence = lobby sockets + joined room members (room sockets report through the directory).
    await waitFor('room userCount on every lobby socket', () => lobby.every(client => client.rooms.find(room => room.id === roomId)?.userCount === MEMBERS));
    await waitFor('online = baseline + members on every lobby socket', () => lobby.every(client => client.online === baseline + MEMBERS));

    // 8. Encrypted messages: every member gets every message once; lobby sockets get none.
    const total = MEMBERS * MESSAGES;
    await Promise.all(members.flatMap((client, index) => Array.from({ length: MESSAGES }, async (_value, number) => {
      const envelope = await RoomCrypto.encrypt(credentials.key, `Load ${index}:${number}`, roomId, client.id, randomUUID());
      assert.equal((await client.request('chat-message', envelope)).ok, true, 'chat-message must ack ok');
    })));
    await waitFor('all deliveries', () => members.every(client => client.received >= total), 60000);
    await sleep(300); // give any duplicate a chance to show up
    for (const client of members) {
      assert.equal(client.received, total, 'no lost or duplicated deliveries');
      assert.equal(client.messages.size, total, 'every clientId unique');
    }
    for (const client of lobby) assert.equal(client.roomMessagesAny, 0, 'lobby sockets must never receive room-message');
    for (const message of members[0].messages.values()) {
      assert.match(await RoomCrypto.decrypt(credentials.key, message, roomId), /^Load \d+:\d+$/);
      assert.equal(message.text, undefined);
    }

    // 9. Owner leaves: members are told, the directory drops the room, presence falls back to baseline.
    assert.equal((await members[0].request('leave-room')).ok, true);
    await waitFor('members told room-deleted', () => members.slice(1).every(client => client.deleted));
    await waitFor('room gone from every lobby socket', () => lobby.every(client => client.rooms.every(room => room.id !== roomId)));
    await waitFor('online back to baseline', () => lobby.every(client => client.online === baseline));

    latencies.sort((a, b) => a - b);
    console.log(JSON.stringify({
      lobbySockets: LOBBY, roomMembers: MEMBERS, encryptedMessages: total, deliveries: total * MEMBERS,
      lost: 0, duplicates: 0, lobbyRoomMessages: 0, onlineBaseline: baseline,
      roomDeleted: true, onlineReturned: lobby[0].online,
      ackP50ms: percentile(latencies, 0.5), ackP95ms: percentile(latencies, 0.95),
    }));
  } finally {
    clients.forEach(client => client.ws.terminate());
    server.stop();
  }
}

run().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
