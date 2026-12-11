const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { WebSocket } = require('ws');
const { createChatServer } = require('../rtrpServer');
const RoomCrypto = require('../uiLayer/room-crypto');

async function main() {
  const app = createChatServer();
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = 'ws://127.0.0.1:' + app.server.address().port + '/ws';
  const clients = [];
  const latencies = [];
  async function connect() {
    const ws = new WebSocket(url);
    const client = { ws, messages: new Map(), received: 0, pending: new Map(), nextId: 1 };
    clients.push(client);
    client.ready = new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', raw => {
        const frame = JSON.parse(raw);
        if (frame.type === 'welcome') { client.id = frame.data.id; resolve(); }
        if (frame.type === 'ack') {
          const pending = client.pending.get(frame.id);
          if (!pending) return;
          clearTimeout(pending.timer);
          client.pending.delete(frame.id);
          if (pending.type === 'chat-message') latencies.push(performance.now() - pending.start);
          pending.resolve(frame.data);
        }
        if (frame.type === 'room-message' && frame.data.type === 'user') {
          client.received++;
          client.messages.set(frame.data.clientId, frame.data);
        }
      });
    });
    client.request = (type, data) => new Promise((resolve, reject) => {
      const id = client.nextId++;
      const timer = setTimeout(() => { client.pending.delete(id); reject(new Error('Load test request timed out: ' + type)); }, 10000);
      client.pending.set(id, { resolve, timer, type, start: performance.now() });
      ws.send(JSON.stringify({ type, data, id }));
    });
    await client.ready;
    return client;
  }
  try {
    const members = await Promise.all(Array.from({ length: 25 }, connect));
    const outsiders = await Promise.all(Array.from({ length: 3 }, connect));
    const salt = RoomCrypto.createSalt();
    const credentials = await RoomCrypto.derive('load test temporary password', salt);
    const roomId = 'load smoke';
    assert.equal((await members[0].request('create-room', {
      roomName: 'Load smoke', owner: 'Member0', maxUsers: 25, version: 1, salt, verifier: credentials.verifier,
    })).ok, true);
    await Promise.all(members.slice(1).map(async (client, index) => {
      assert.equal((await client.request('join-room', { roomId, username: 'Member' + (index + 1), verifier: credentials.verifier })).ok, true);
    }));
    await Promise.all(members.flatMap((client, index) => Array.from({ length: 10 }, async (_value, number) => {
      const envelope = await RoomCrypto.encrypt(credentials.key, `Load ${index}:${number}`, roomId, client.id, randomUUID());
      assert.equal((await client.request('chat-message', envelope)).ok, true);
    })));
    const deadline = Date.now() + 5000;
    while (members.some(client => client.received < 250) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    for (const client of members) { assert.equal(client.received, 250); assert.equal(client.messages.size, 250); }
    for (const client of outsiders) assert.equal(client.received, 0);
    for (const message of members[0].messages.values()) {
      assert.match(await RoomCrypto.decrypt(credentials.key, message, roomId), /^Load \d+:\d+$/);
      assert.equal(message.text, undefined);
    }
    latencies.sort((a, b) => a - b);
    console.log(JSON.stringify({
      members: 25, outsiders: 3, encryptedMessages: 250, deliveries: 6250, lost: 0, duplicates: 0,
      outsiderDeliveries: 0, ackP50ms: Number(latencies[Math.floor(latencies.length * .5)].toFixed(2)),
      ackP95ms: Number(latencies[Math.floor(latencies.length * .95)].toFixed(2)),
    }));
    assert.equal((await members[0].request('leave-room')).ok, true);
    assert.equal(app.engine.rooms.size, 0);
  } finally {
    clients.forEach(client => client.ws.terminate());
    await app.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
