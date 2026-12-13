import { ChatEngine, validateCreateRoomFields, PASSWORD_ERROR } from './chat-engine.mjs';
import { verifyTurnstile } from './turnstile.mjs';
import { visitorCookie, visitorHash } from './site-metrics.mjs';
export { SiteMetrics } from './site-metrics.mjs';
import {
  applySecurityHeaders,
  isOriginAllowed,
  parseAllowedOrigins,
  requestHost,
} from './http-security.mjs';

const LOBBY_SHARDS = 8;
const LOBBY_PAGE_LIMIT = 50;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const DIRECTORY_LEASE_MS = 300000;
const HEARTBEAT_MS = 60000;
const LOBBY_QUERY_MAX = 30; // room names are at most 30 characters
const MAX_QUERY_LOOKUPS = 20; // distinct non-default searches served per broadcast
// Per-room cap on wrong-password attempts (all sockets combined), so guessing cannot be spread over many connections.
const JOIN_FAILURE_LIMIT = 20;
const JOIN_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const GUESS_LOCK_ERROR = 'Too many incorrect passwords for this room. Try again in a few minutes.';

function normalizeQuery(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().slice(0, LOBBY_QUERY_MAX) : '';
}

function publicRoom(room) {
  return {
    id: room.id, name: room.name, owner: room.owner, isPrivate: room.isPrivate !== false,
    maxUsers: room.maxUsers, userCount: room.userCount,
    encryption: { version: room.encryption?.version, salt: room.encryption?.salt },
  };
}

export class RoomDirectory {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.rooms = new Map();
    this.shards = new Map();
    this.loaded = false;
    this.pendingChanged = new Map();
    this.pendingRemoved = new Set();
    this.pendingPresence = false;
    this.flushTimer = null;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    const entries = await this.ctx.storage.list();
    for (const [key, value] of entries) {
      if (key.startsWith('room:') && value?.id) this.rooms.set(value.id, value);
      if (key.startsWith('shard:') && typeof value?.count === 'number') {
        this.shards.set(key.slice(6), value);
      }
    }
    this.loaded = true;
  }

  totalOnline() {
    let total = 0;
    for (const value of this.shards.values()) total += value.count;
    for (const room of this.rooms.values()) total += room.userCount || 0;
    return total;
  }

  listRooms(query = '', limit = LOBBY_PAGE_LIMIT, offset = 0) {
    const normalized = normalizeQuery(query);
    const safeLimit = Number.isInteger(limit) ? Math.min(LOBBY_PAGE_LIMIT, Math.max(1, limit)) : LOBBY_PAGE_LIMIT;
    const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const matched = [];
    for (const room of this.rooms.values()) {
      if (!normalized || room.name.toLowerCase().includes(normalized)) matched.push(room);
    }
    matched.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return {
      rooms: matched.slice(safeOffset, safeOffset + safeLimit),
      total: matched.length,
      hasMore: safeOffset + safeLimit < matched.length,
      onlineCount: this.totalOnline(),
    };
  }

  async flush() {
    this.flushTimer = null;
    const changed = [...this.pendingChanged.values()];
    const removed = [...this.pendingRemoved];
    const online = this.pendingPresence ? this.totalOnline() : null;
    this.pendingChanged.clear();
    this.pendingRemoved.clear();
    this.pendingPresence = false;
    if (!changed.length && !removed.length && online === null) return;

    const activeShards = [...this.shards.entries()]
      .filter(([, value]) => value.count > 0)
      .map(([shardId]) => shardId);
    if (!activeShards.length) return;

    // Compute the default page once per flush; shards reuse it instead of each re-querying and re-sorting.
    const snapshot = changed.length || removed.length ? this.listRooms('', LOBBY_PAGE_LIMIT, 0) : null;
    const body = JSON.stringify({ changed: changed.map(room => room.id), removed, online, snapshot });
    await Promise.allSettled(
      activeShards.map(async shardId => {
        const stub = this.env.LOBBY_SHARD.get(this.env.LOBBY_SHARD.idFromName(shardId));
        const res = await stub.fetch(new Request('https://lobby.internal/broadcast', { method: 'POST', body }));
        if (res.ok) {
          const data = await res.json();
          if (typeof data?.count === 'number' && data.count === 0) {
            this.shards.set(shardId, { count: 0, expiresAt: Date.now() + DIRECTORY_LEASE_MS });
            await this.ctx.storage.put('shard:' + shardId, { count: 0 });
          }
        }
      })
    );
  }

  async scheduleFlush() {
    if (this.totalOnline() < 200) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      await this.flush();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flush().catch(err => console.warn('Directory flush failed:', err));
      }, 350);
    }
  }

  async fetch(request) {
    await this.ensureLoaded();
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/rooms') {
      const q = url.searchParams.get('q') || '';
      const limit = Number.parseInt(url.searchParams.get('limit') || String(LOBBY_PAGE_LIMIT), 10);
      const offset = Number.parseInt(url.searchParams.get('offset') || '0', 10);
      return Response.json(this.listRooms(q, Number.isFinite(limit) ? limit : LOBBY_PAGE_LIMIT, Number.isFinite(offset) ? offset : 0));
    }

    if (request.method === 'GET' && url.pathname === '/room') {
      const id = (url.searchParams.get('id') || '').trim().toLowerCase();
      const room = this.rooms.get(id);
      return room ? Response.json({ room }) : Response.json({ error: 'Not found' }, { status: 404 });
    }

    if (request.method === 'POST' && url.pathname === '/room/upsert') {
      const { room } = await request.json();
      if (!room?.id) return Response.json({ error: 'Invalid room' }, { status: 400 });
      const summary = publicRoom(room);
      const previous = this.rooms.get(room.id);
      const changed = !previous || JSON.stringify(publicRoom(previous)) !== JSON.stringify(summary);
      const record = { ...summary, updatedAt: changed ? Date.now() : previous.updatedAt, expiresAt: Date.now() + DIRECTORY_LEASE_MS };
      this.rooms.set(room.id, record);
      await this.ctx.storage.put('room:' + room.id, record);
      if (changed) this.pendingChanged.set(room.id, record);
      this.pendingRemoved.delete(room.id);
      if (changed) this.pendingPresence = true;
      await this.ctx.storage.setAlarm?.(Date.now() + HEARTBEAT_MS);
      await this.scheduleFlush();
      return Response.json({ ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/room/delete') {
      const { id } = await request.json();
      if (!id) return Response.json({ error: 'Invalid room id' }, { status: 400 });
      this.rooms.delete(id);
      await this.ctx.storage.delete('room:' + id);
      this.pendingChanged.delete(id);
      this.pendingRemoved.add(id);
      this.pendingPresence = true;
      await this.scheduleFlush();
      return Response.json({ ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/shard/presence') {
      const { shardId, count } = await request.json();
      if (typeof shardId !== 'string' || !Number.isInteger(count) || count < 0) {
        return Response.json({ error: 'Invalid shard presence' }, { status: 400 });
      }
      const changed = this.shards.get(shardId)?.count !== count;
      const record = { count, expiresAt: Date.now() + DIRECTORY_LEASE_MS };
      this.shards.set(shardId, record);
      await this.ctx.storage.put('shard:' + shardId, record);
      if (changed) this.pendingPresence = true;
      await this.ctx.storage.setAlarm?.(Date.now() + HEARTBEAT_MS);
      await this.scheduleFlush();
      return Response.json({ ok: true, onlineCount: this.totalOnline() });
    }

    return new Response('Not Found', { status: 404 });
  }

  async alarm() {
    await this.ensureLoaded();
    const now = Date.now();
    for (const [id, room] of this.rooms) {
      if ((room.expiresAt || 0) > now) continue;
      this.rooms.delete(id);
      await this.ctx.storage.delete('room:' + id);
      this.pendingRemoved.add(id);
      this.pendingPresence = true;
    }
    for (const [id, value] of this.shards) {
      if ((value.expiresAt || 0) > now) continue;
      this.shards.delete(id);
      await this.ctx.storage.delete('shard:' + id);
      this.pendingPresence = true;
    }
    await this.scheduleFlush();
    if (this.rooms.size || this.shards.size) await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS);
  }
}

export class LobbyShard {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.shardId = null;
    this.volatile = new WeakMap();
  }

  getVolatile(ws) {
    let state = this.volatile.get(ws);
    if (!state) {
      state = { packets: [], lists: [], requests: [], preflights: [], lobbyQuery: '', listTimer: null };
      this.volatile.set(ws, state);
    }
    return state;
  }

  withinLimit(ws, key, limit, duration) {
    const state = this.getVolatile(ws);
    const now = Date.now();
    const recent = state[key].filter(time => now - time < duration);
    state[key] = recent;
    if (recent.length >= limit) return false;
    recent.push(now);
    return true;
  }

  sendFrame(ws, type, data, id) {
    const payload = id !== undefined ? { type, id, data } : { type, data };
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed/broken socket writes during teardown.
    }
  }

  directoryStub() {
    return this.env.ROOM_DIRECTORY.get(this.env.ROOM_DIRECTORY.idFromName('global'));
  }

  async resolveShardId(ws = null) {
    if (this.shardId) return this.shardId;
    if (ws) {
      const att = ws.deserializeAttachment();
      if (att?.shardId) {
        this.shardId = att.shardId;
        return this.shardId;
      }
    }
    const stored = await this.ctx.storage.get('shardId');
    if (stored) this.shardId = stored;
    return this.shardId;
  }

  async reportPresence(count, ws = null) {
    const shardId = await this.resolveShardId(ws);
    if (!shardId) return null;
    const res = await this.directoryStub().fetch(
      new Request('https://dir.internal/shard/presence', {
        method: 'POST',
        body: JSON.stringify({ shardId, count }),
      })
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (count) await this.ctx.storage.setAlarm?.(Date.now() + HEARTBEAT_MS);
    else await this.ctx.storage.deleteAlarm?.();
    return data.onlineCount;
  }

  async alarm() {
    const sockets = this.ctx.getWebSockets();
    await this.reportPresence(sockets.length, sockets[0]);
  }

  async sendLobbySnapshot(ws, query = '', limit = LOBBY_PAGE_LIMIT, offset = 0) {
    const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset) });
    const res = await this.directoryStub().fetch(new Request('https://dir.internal/rooms?' + params.toString()));
    if (!res.ok) return null;
    const page = await res.json();
    this.sendFrame(ws, 'rooms-meta', { total: page.total, hasMore: page.hasMore, query });
    this.sendFrame(ws, 'rooms-list', page.rooms);
    return page.onlineCount;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/broadcast') {
      const { changed = [], removed = [], online = null, snapshot = null } = await request.json();
      const sockets = this.ctx.getWebSockets();
      const groups = new Map();
      for (const ws of sockets) {
        const query = this.getVolatile(ws).lobbyQuery;
        if (!groups.has(query)) groups.set(query, []);
        groups.get(query).push(ws);
        if (online !== null) this.sendFrame(ws, 'site-stats', { online });
      }
      if (changed.length || removed.length) {
        const send = (clients, query, page) => {
          for (const ws of clients) {
            this.sendFrame(ws, 'rooms-meta', { total: page.total, hasMore: page.hasMore, query });
            this.sendFrame(ws, 'rooms-list', page.rooms);
          }
        };
        const defaultGroup = groups.get('');
        if (defaultGroup && snapshot) {
          send(defaultGroup, '', snapshot);
          groups.delete('');
        }
        // Bounded: busiest searches first; the rest refresh on their next list-rooms.
        const lookups = [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, MAX_QUERY_LOOKUPS);
        await Promise.allSettled(lookups.map(async ([query, clients]) => {
          const params = new URLSearchParams({ q: query, limit: String(LOBBY_PAGE_LIMIT), offset: '0' });
          const response = await this.directoryStub().fetch(new Request('https://dir.internal/rooms?' + params));
          if (!response.ok) return;
          send(clients, query, await response.json());
        }));
      }
      return Response.json({ count: sockets.length });
    }

    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }
    const headerShard = request.headers.get('X-Shard-Id');
    if (headerShard && headerShard !== this.shardId) {
      this.shardId = headerShard;
      await this.ctx.storage.put('shardId', headerShard);
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const id = crypto.randomUUID();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id, shardId: this.shardId });
    this.sendFrame(server, 'welcome', { id, sharded: true });

    const count = this.ctx.getWebSockets().length;
    const [snapshotOnline, reportedOnline] = await Promise.all([
      this.sendLobbySnapshot(server),
      this.reportPresence(count, server),
    ]);
    const online = typeof reportedOnline === 'number' ? reportedOnline : snapshotOnline;
    if (typeof online === 'number') this.sendFrame(server, 'site-stats', { online });

    return new Response(null, { status: 101, webSocket: client, headers: { 'Cache-Control': 'no-store' } });
  }

  async webSocketMessage(ws, raw) {
    const byteLength = typeof raw === 'string' ? new TextEncoder().encode(raw).byteLength : raw.byteLength;
    if (byteLength > MAX_PAYLOAD_BYTES) {
      ws.close(1009, 'Message too large');
      await this.webSocketClose(ws);
      return;
    }
    if (!this.withinLimit(ws, 'packets', 240, 10000)) {
      ws.close(1008, 'Too many packets');
      await this.webSocketClose(ws);
      return;
    }
    if (typeof raw !== 'string') return;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.type !== 'string') return;

    const event = parsed.type;
    const data = parsed.data;
    const ackId = typeof parsed.id === 'string' || typeof parsed.id === 'number' ? parsed.id : undefined;
    const ack = result => { if (ackId !== undefined) this.sendFrame(ws, 'ack', result, ackId); };
    const fail = error => ack({ error });

    if (event === 'list-rooms') {
      const state = this.getVolatile(ws);
      if (data && typeof data === 'object' && typeof data.query === 'string') state.lobbyQuery = normalizeQuery(data.query);
      if (!this.withinLimit(ws, 'lists', 10, 10000)) {
        if (!state.listTimer) {
          const waitMs = Math.max(1, state.lists[0] + 10000 - Date.now());
          state.listTimer = setTimeout(() => {
            state.listTimer = null;
            if (this.ctx.getWebSockets().includes(ws)) {
              this.sendLobbySnapshot(ws, state.lobbyQuery || '').catch(err => console.warn('Lobby snapshot failed:', err));
            }
          }, waitMs);
        }
        return;
      }
      await this.sendLobbySnapshot(ws, state.lobbyQuery || '', data?.limit, data?.offset);
      return;
    }

    if (event === 'room-access-info') {
      if (!this.withinLimit(ws, 'requests', 15, 10000)) return fail('Too many requests. Try again shortly.');
      const roomId = typeof data?.roomId === 'string' ? data.roomId.trim().toLowerCase() : '';
      if (!roomId) return fail('This room has closed.');
      const res = await this.directoryStub().fetch(
        new Request('https://dir.internal/room?id=' + encodeURIComponent(roomId))
      );
      if (!res.ok) return fail('This room has closed.');
      const { room } = await res.json();
      ack({ ok: true, room });
      return;
    }

    if (event === 'check-create-room') {
      if (!this.withinLimit(ws, 'preflights', 5, 10000)) return fail('Too many requests. Try again shortly.');
      const fieldError = validateCreateRoomFields(data);
      if (fieldError) return fail(fieldError);
      const roomId = data.roomName.trim().toLowerCase();
      const res = await this.directoryStub().fetch(
        new Request('https://dir.internal/room?id=' + encodeURIComponent(roomId))
      );
      if (res.ok) return fail('That room name is already taken.');
      ack({ ok: true });
      return;
    }

    if (event === 'check-join-room') {
      if (!this.withinLimit(ws, 'preflights', 5, 10000)) return fail('Too many requests. Try again shortly.');
      const roomId = typeof data?.roomId === 'string' ? data.roomId.trim().toLowerCase() : '';
      if (roomId.length < 2 || roomId.length > LOBBY_QUERY_MAX) return fail('This room has closed.');
      // Only wake a room's Durable Object if the directory knows the room; otherwise random names would
      // instantiate (and bill) a new object per request.
      const known = await this.directoryStub().fetch(
        new Request('https://dir.internal/room?id=' + encodeURIComponent(roomId))
      );
      if (!known.ok) return fail('This room has closed.');
      const roomStub = this.env.CHAT_COORDINATOR.get(this.env.CHAT_COORDINATOR.idFromName('room:' + roomId));
      const res = await roomStub.fetch(
        new Request('https://room.internal/check-join', { method: 'POST', body: JSON.stringify(data) })
      );
      if (!res.ok) return fail('Could not check this room. Try again shortly.');
      ack(await res.json());
      return;
    }

    fail('Connect to a room to perform that action.');
  }

  async webSocketClose(ws) {
    const state = this.volatile.get(ws);
    if (state?.listTimer) {
      clearTimeout(state.listTimer);
      state.listTimer = null;
    }
    this.volatile.delete(ws);
    const remaining = this.ctx.getWebSockets().filter(s => s !== ws).length;
    this.ctx.waitUntil(this.reportPresence(remaining, ws));
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}

export class ChatCoordinator {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.roomId = null;
    this.verifying = new WeakSet();
    this.syncQueue = Promise.resolve();
    this.joinFailures = null; // timestamps of recent wrong passwords; loaded lazily and kept in storage across hibernation
    const sharded = Boolean(env?.ROOM_DIRECTORY);
    this.engine = new ChatEngine({
      maxRooms: sharded ? 1 : 10000,
      sharded,
      skipLobbyOnOpen: sharded,
      getSockets: () => this.ctx.getWebSockets(),
      getAttachment: ws => ws.deserializeAttachment(),
      setAttachment: (ws, data) => ws.serializeAttachment(data),
      send: (ws, text) => ws.send(text),
      close: (ws, code, reason) => ws.close(code, reason),
      onRoomUpsert: sharded ? room => this.syncDirectory('upsert', { room }) : null,
      onRoomDelete: sharded ? id => this.syncDirectory('delete', { id }) : null,
    });
  }

  syncDirectory(action, payload) {
    if (!this.env?.ROOM_DIRECTORY) return;
    const stub = this.env.ROOM_DIRECTORY.get(this.env.ROOM_DIRECTORY.idFromName('global'));
    const next = this.syncQueue.then(async () => {
      const response = await stub.fetch(
        new Request('https://dir.internal/room/' + action, {
          method: 'POST',
          body: JSON.stringify(payload),
        })
      );
      if (!response.ok) throw new Error('Room directory update failed');
      if (action === 'upsert') await this.ctx.storage?.setAlarm?.(Date.now() + HEARTBEAT_MS);
      else await this.ctx.storage?.deleteAlarm?.();
    }).catch(err => console.warn('Directory sync failed:', err));
    this.syncQueue = next;
    if (this.ctx?.waitUntil) this.ctx.waitUntil(next);
  }

  async guessLocked(roomId) {
    this.engine.ensureHydrated();
    if (this.engine.rooms.get(roomId)?.isPrivate === false) return false;
    if (this.joinFailures === null) this.joinFailures = (await this.ctx.storage?.get('joinFailures')) || [];
    const cutoff = Date.now() - JOIN_FAILURE_WINDOW_MS;
    this.joinFailures = this.joinFailures.filter(time => time > cutoff);
    return this.joinFailures.length >= JOIN_FAILURE_LIMIT;
  }

  async recordPasswordFailure() {
    this.joinFailures = [...(this.joinFailures || []), Date.now()].slice(-JOIN_FAILURE_LIMIT);
    await this.ctx.storage?.put('joinFailures', this.joinFailures);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/check-join') {
      const data = await request.json().catch(() => ({}));
      // While locked, correct and incorrect passwords get the same answer, so the lock is not an oracle.
      if (await this.guessLocked(data?.roomId)) return Response.json({ error: GUESS_LOCK_ERROR });
      this.engine.ensureHydrated();
      const error = this.engine.validateAccess(null, 'join-room', data);
      if (error === PASSWORD_ERROR) await this.recordPasswordFailure();
      return Response.json(error ? { error } : { ok: true });
    }
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.engine.onOpen(server);
    const roomId = request.headers.get('X-Room-Id');
    if (roomId) {
      this.roomId = roomId;
      server.serializeAttachment({ ...server.deserializeAttachment(), endpointRoomId: roomId });
    }
    return new Response(null, { status: 101, webSocket: client, headers: { 'Cache-Control': 'no-store' } });
  }

  async webSocketMessage(ws, message) {
    if (typeof message === 'string' && message.length <= 32768) {
      let frame;
      try { frame = JSON.parse(message); } catch { return; }
      if (frame && ['create-room', 'join-room'].includes(frame.type)) {
        const endpoint = ws.deserializeAttachment()?.endpointRoomId;
        const fields = frame.data && typeof frame.data === 'object' ? frame.data : {};
        const named = frame.type === 'create-room' ? fields.roomName : fields.roomId;
        const target = typeof named !== 'string' ? '' : frame.type === 'create-room' ? named.trim().toLowerCase() : named;
        if (this.env.ROOM_DIRECTORY && (!endpoint || target !== endpoint)) {
          return this.engine.sendFrame(ws, 'ack', { error: 'Connect to the requested room before joining.' }, frame.id);
        }
        const deny = () => this.engine.sendFrame(ws, 'ack', { error: 'Security verification failed. Please try again.' }, frame.id);
        if (this.verifying.has(ws) || !this.engine.withinLimit(ws, 'challenges', 5, 10000)) return deny();
        this.verifying.add(ws);
        try {
          if (frame.type === 'join-room' && await this.guessLocked(target)) {
            return this.engine.sendFrame(ws, 'ack', { error: GUESS_LOCK_ERROR }, frame.id);
          }
          // Fails closed: a missing/blank site key or secret rejects everything. Only the local test
          // environment opts out, explicitly, with TURNSTILE_DISABLED=true.
          if (this.env.TURNSTILE_DISABLED !== 'true' && !await verifyTurnstile(
            frame.data?.turnstileToken, this.env.TURNSTILE_SECRET_KEY,
            this.env.TURNSTILE_HOSTNAME, frame.type, fetch, fields.verificationBudgetMs
          )) return deny();
          if (!this.ctx.getWebSockets().includes(ws)) return;
          if (frame.type === 'join-room') {
            this.engine.ensureHydrated();
            if (this.engine.validateAccess(ws, 'join-room', frame.data) === PASSWORD_ERROR) {
              await this.recordPasswordFailure();
              return this.engine.sendFrame(ws, 'ack', { error: PASSWORD_ERROR }, frame.id);
            }
          }
          delete fields.turnstileToken;
          delete fields.verificationBudgetMs;
          message = JSON.stringify(frame);
        } finally { this.verifying.delete(ws); }
      }
    }
    this.engine.onMessage(ws, message);
  }

  async webSocketClose(ws) {
    this.engine.onClose(ws);
  }

  async webSocketError(ws) {
    this.engine.onClose(ws);
  }

  async alarm() {
    this.engine.ensureHydrated();
    for (const room of this.engine.rooms.values()) this.syncDirectory('upsert', { room: this.engine.summary(room) });
    await this.syncQueue;
  }
}

// Best-effort per-address limiter. State is in this isolate's memory only (never stored or logged), so it
// slows a single noisy client but is not a substitute for Cloudflare WAF rate limiting across isolates.
const ipHits = new Map();
function ipOverLimit(ip, scope, limit, windowMs = 60000) {
  if (!ip) return false; // local dev has no CF-Connecting-IP
  const now = Date.now();
  if (ipHits.size > 5000) {
    for (const [key, entry] of ipHits) if (now - entry.start >= windowMs) ipHits.delete(key);
    if (ipHits.size > 5000) ipHits.clear();
  }
  const key = scope + '|' + ip;
  let entry = ipHits.get(key);
  if (!entry || now - entry.start >= windowMs) { entry = { start: now, count: 0 }; ipHits.set(key, entry); }
  return ++entry.count > limit;
}

export default {
  async fetch(request, env) {
    const host = requestHost(request.headers.get('host'));
    if (!host) return new Response('Invalid host', { status: 400 });

    const { publicOrigin, origins } = parseAllowedOrigins(
      env.ALLOWED_ORIGINS,
      env.RENDER_EXTERNAL_URL || env.PUBLIC_URL
    );
    const url = new URL(request.url);

    if (url.pathname === '/ws' || url.pathname === '/api/visitors') {
      const limit = url.pathname === '/ws' ? 60 : 30; // per address per minute, per Worker isolate
      if (ipOverLimit(request.headers.get('CF-Connecting-IP'), url.pathname, limit)) {
        return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' } });
      }
    }

    if (url.pathname === '/api/visitors') {
      if (!['GET', 'POST'].includes(request.method)) return new Response('Method Not Allowed', { status: 405 });
      if (request.method === 'POST' && request.headers.get('origin') !== url.origin) {
        return new Response('Forbidden origin', { status: 403 });
      }
      const visitor = request.method === 'POST' ? visitorCookie(request) : null;
      try {
        const stub = env.SITE_METRICS.get(env.SITE_METRICS.idFromName('all-time'));
        const result = await stub.fetch(new Request('https://metrics.internal/', {
          method: request.method, body: visitor ? await visitorHash(visitor.id) : undefined,
        }));
        const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        if (visitor && result.ok) headers.set('Set-Cookie', visitor.cookie);
        return new Response(result.body, { status: result.status, headers });
      } catch {
        return Response.json({ error: 'Visitor count unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
    }

    if (url.pathname === '/site-config.json' && ['GET', 'HEAD'].includes(request.method)) {
      return Response.json({ turnstileSiteKey: env.TURNSTILE_SITE_KEY || '' }, {
        headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }
      if (!isOriginAllowed(request.headers.get('origin'), request.headers.get('host'), origins)) {
        return new Response('Forbidden origin', { status: 403 });
      }
      const roomParam = url.searchParams.get('room');
      if (roomParam !== null) {
        const roomId = roomParam.trim().toLowerCase();
        if (roomId.length < 2 || roomId.length > 30) {
          return new Response('Invalid room', { status: 400 });
        }
        const roomStub = env.CHAT_COORDINATOR.get(env.CHAT_COORDINATOR.idFromName('room:' + roomId));
        const headers = new Headers(request.headers);
        headers.set('X-Room-Id', roomId);
        return roomStub.fetch(new Request(request, { headers }));
      }
      const shardId = 'lobby-' + Math.floor(Math.random() * LOBBY_SHARDS);
      const headers = new Headers(request.headers);
      headers.set('X-Shard-Id', shardId);
      const shardStub = env.LOBBY_SHARD.get(env.LOBBY_SHARD.idFromName(shardId));
      return shardStub.fetch(new Request(request, { headers }));
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const assetUrl = new URL(request.url);
    if (assetUrl.pathname === '/') assetUrl.pathname = '/homeView.html';
    if (['/privacy', '/privacy/'].includes(assetUrl.pathname)) assetUrl.pathname = '/privacy.html';
    let assetResponse = await env.ASSETS.fetch(new Request(assetUrl, request));
    const missing = assetResponse.status === 404;
    if (missing) {
      assetUrl.pathname = '/404.html';
      assetResponse = await env.ASSETS.fetch(new Request(assetUrl, request));
    }
    const headers = new Headers(assetResponse.headers);
    const isHtml = assetUrl.pathname.endsWith('.html');
    const cacheStatic = /\.(css|js|svg|png|ico|webmanifest)$/i.test(assetUrl.pathname);
    applySecurityHeaders(headers, host, publicOrigin, { isHtml, cacheStatic });

    return new Response(assetResponse.body, {
      status: missing ? 404 : assetResponse.status,
      headers,
    });
  },
};
