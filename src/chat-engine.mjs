const MAX_PAYLOAD_BYTES = 16 * 1024;
const DEFAULT_MAX_ROOMS = 10000;
const DEFAULT_LOBBY_LIMIT = 50;
const MAX_SENT_IDS = 300;
const CLIENT_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

export const PASSWORD_ERROR = 'That password is incorrect.';
const INVISIBLE_ERROR = 'Names cannot contain control, direction-override, or invisible characters.';
const SCRIPT_ERROR = 'Names cannot mix Latin letters with Cyrillic or Greek ones.';
// Lookalike Cyrillic/Greek letters folded to Latin so "аdmin" cannot duplicate "admin".
const CONFUSABLES = new Map(Object.entries({
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0445': 'x', '\u0443': 'y',
  '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u0501': 'd', '\u04CF': 'l', '\u0261': 'g',
  '\u03BF': 'o', '\u03B1': 'a', '\u03BD': 'v', '\u03C1': 'p', '\u03B9': 'i', '\u03BA': 'k', '\u03C5': 'u',
}));
function mixedScripts(text) {
  return /\p{Script=Latin}/u.test(text) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(text);
}
// Control characters, bidi overrides/isolates, zero-width and filler characters let one person look like
// another (or like a blank name). Joiners/non-joiners stay allowed for emoji and Persian/Indic text;
// nameKey() below stops them from being used to duplicate an existing name.
const INVISIBLE_RE = /[\p{Cc}\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u2800\u3164\uFEFF\uFFA0]/u;

function nameKey(value) {
  const folded = value.normalize('NFKC').replace(/[\p{Cf}\s]+/gu, '').toLowerCase();
  return Array.from(folded, char => CONFUSABLES.get(char) ?? char).join('');
}

function clean(value, min, max) {
  return typeof value === 'string' && value.trim().length >= min && value.trim().length <= max
    ? value.trim()
    : null;
}

function decodeBase64Exact(value, min, max = min) {
  if (typeof value !== 'string' || value.length > 8100) return null;
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  let raw;
  try {
    raw = atob(value);
  } catch {
    return null;
  }
  if (raw.length < min || raw.length > max) return null;
  if (btoa(raw) !== value) return null;
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function constantTimeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function byteSize(raw) {
  if (typeof raw === 'string') return new TextEncoder().encode(raw).byteLength;
  if (raw instanceof ArrayBuffer) return raw.byteLength;
  if (ArrayBuffer.isView(raw)) return raw.byteLength;
  return MAX_PAYLOAD_BYTES + 1;
}

export function validateCreateRoomFields(data) {
  const name = clean(data?.roomName, 2, 30);
  const owner = clean(data?.owner, 2, 20);
  const maxUsers = data?.maxUsers;
  if (!name || !owner) return 'Use 2–20 characters for your name and 2–30 for the room.';
  if (INVISIBLE_RE.test(name) || INVISIBLE_RE.test(owner)) return INVISIBLE_ERROR;
  if (mixedScripts(name) || mixedScripts(owner)) return SCRIPT_ERROR;
  if (!Number.isInteger(maxUsers) || maxUsers < 2 || maxUsers > 100) {
    return 'Room capacity must be between 2 and 100.';
  }
  if (
    data.password !== undefined ||
    (data.isPrivate !== undefined && typeof data.isPrivate !== 'boolean') ||
    data.version !== 1 ||
    !decodeBase64Exact(data.salt, 32) ||
    (data.isPrivate === false ? data.verifier !== undefined : !decodeBase64Exact(data.verifier, 32))
  ) {
    return 'Refresh Open Chat to create an encrypted room.';
  }
  return null;
}

export class ChatEngine {
  constructor(adapter) {
    this.adapter = adapter;
    this.maxRooms = adapter.maxRooms ?? DEFAULT_MAX_ROOMS;
    this.rooms = new Map();
    this.socketsById = new Map();
    this.volatile = new WeakMap();
    this.hydrated = false;
    this.presenceTimer = null;
  }

  ensureHydrated() {
    if (this.hydrated) return;
    this.rooms.clear();
    this.socketsById.clear();
    const list = [];
    for (const ws of this.adapter.getSockets()) {
      const att = this.adapter.getAttachment(ws);
      if (!att?.id) continue;
      this.socketsById.set(att.id, ws);
      list.push({ ws, att });
      if (att.ownerRoom) {
        this.rooms.set(att.ownerRoom.id, {
          ...att.ownerRoom,
          ownerId: att.id,
          users: [],
          typing: new Map(),
        });
      }
    }
    for (const { ws, att } of list) {
      if (!att.roomId) continue;
      const room = this.rooms.get(att.roomId);
      if (room) {
        room.users.push({ id: att.id, username: att.username });
      } else {
        this.saveAttachment(ws, { ...att, roomId: null, username: null, ownerRoom: null, lobby: true });
      }
    }
    this.hydrated = true;
  }

  getAttachment(ws) {
    return this.adapter.getAttachment(ws);
  }

  saveAttachment(ws, att) {
    this.adapter.setAttachment(ws, att);
  }

  getVolatile(ws) {
    let state = this.volatile.get(ws);
    if (!state) {
      state = {
        requests: [],
        preflights: [],
        challenges: [],
        messages: [],
        sentIds: new Map(),
        packets: [],
        lists: [],
        typingEvents: [],
        listTimer: null,
      };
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
      this.adapter.send(ws, JSON.stringify(payload));
    } catch {
      // Ignore closed/broken socket writes during teardown.
    }
  }

  summary(room) {
    return {
      id: room.id,
      name: room.name,
      owner: room.owner,
      isPrivate: room.isPrivate !== false,
      maxUsers: room.maxUsers,
      userCount: room.users.length,
      encryption: { version: 1, salt: room.salt },
    };
  }

  details(room) {
    return { ...this.summary(room), users: room.users };
  }

  broadcastLobby(type, data) {
    for (const ws of this.adapter.getSockets()) {
      const att = this.getAttachment(ws);
      if (att?.lobby && !att.roomId) this.sendFrame(ws, type, data);
    }
  }

  broadcastRoom(room, type, data, excludeId = null) {
    for (const user of room.users) {
      if (excludeId && user.id === excludeId) continue;
      const target = this.socketsById.get(user.id);
      if (target) this.sendFrame(target, type, data);
    }
  }

  publish(room) {
    this.broadcastLobby('room-changed', this.summary(room));
    this.adapter.onRoomUpsert?.(this.summary(room));
  }

  listRoomsPage(query = '', limit = DEFAULT_LOBBY_LIMIT, offset = 0) {
    const normalized = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const safeLimit = Number.isInteger(limit) ? Math.min(DEFAULT_LOBBY_LIMIT, Math.max(1, limit)) : DEFAULT_LOBBY_LIMIT;
    const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const matched = [];
    for (const room of this.rooms.values()) {
      if (!normalized || room.name.toLowerCase().includes(normalized)) {
        matched.push(this.summary(room));
      }
    }
    return {
      rooms: matched.slice(safeOffset, safeOffset + safeLimit),
      total: matched.length,
      hasMore: safeOffset + safeLimit < matched.length,
    };
  }

  typing(ws, active) {
    const att = this.getAttachment(ws);
    const room = att?.roomId ? this.rooms.get(att.roomId) : null;
    if (!room || room.typing.has(att.id) === active) return;
    if (active) room.typing.set(att.id, att.username);
    else room.typing.delete(att.id);
    this.broadcastRoom(room, 'typing-users', [...room.typing.values()]);
  }

  lobby(ws, options = {}) {
    const att = this.getAttachment(ws);
    if (!att || att.roomId) return;
    if (!att.lobby) this.saveAttachment(ws, { ...att, lobby: true });
    const state = this.getVolatile(ws);
    if (options && typeof options.query === 'string') state.lobbyQuery = options.query;
    if (!this.withinLimit(ws, 'lists', 10, 10000)) {
      if (!state.listTimer) {
        const waitMs = Math.max(1, state.lists[0] + 10000 - Date.now());
        state.listTimer = setTimeout(() => {
          state.listTimer = null;
          if (this.socketsById.has(att.id)) this.lobby(ws, { query: state.lobbyQuery || '' });
        }, waitMs);
      }
      return;
    }
    const page = this.listRoomsPage(state.lobbyQuery || '', options?.limit, options?.offset);
    this.sendFrame(ws, 'rooms-list', page.rooms);
    this.sendFrame(ws, 'rooms-meta', { total: page.total, hasMore: page.hasMore });
  }

  leave(ws) {
    const att = this.getAttachment(ws);
    if (!att) return;
    const id = att.roomId;
    const room = id ? this.rooms.get(id) : null;
    if (!room) {
      if (att.roomId || att.ownerRoom) {
        this.saveAttachment(ws, { ...att, roomId: null, username: null, ownerRoom: null });
      }
      return;
    }
    this.typing(ws, false);
    const leavingUsername = att.username;
    this.saveAttachment(ws, { ...att, roomId: null, username: null, ownerRoom: null });

    if (room.ownerId === att.id) {
      for (const user of room.users) {
        if (user.id === att.id) continue;
        const member = this.socketsById.get(user.id);
        if (!member) continue;
        const memberAtt = this.getAttachment(member);
        if (memberAtt) {
          this.saveAttachment(member, { ...memberAtt, roomId: null, username: null, lobby: false });
        }
        this.sendFrame(member, 'room-deleted', id);
      }
      this.rooms.delete(id);
      this.broadcastLobby('room-removed', id);
      this.adapter.onRoomDelete?.(id);
    } else {
      room.users = room.users.filter(user => user.id !== att.id);
      this.broadcastRoom(room, 'room-message', {
        type: 'system',
        text: leavingUsername + ' left the room',
        timestamp: Date.now(),
      });
      this.broadcastRoom(room, 'room-updated', this.details(room));
      this.publish(room);
    }
  }

  join(ws, room, username, ownerRoom = null) {
    this.leave(ws);
    const att = this.getAttachment(ws);
    this.saveAttachment(ws, {
      ...att,
      lobby: false,
      roomId: room.id,
      username,
      ownerRoom: ownerRoom ?? att.ownerRoom,
    });
    room.users.push({ id: att.id, username });
    // Only the newly admitted member gets the public room key. Keep it out of lobby and update frames.
    const joined = this.details(room);
    if (room.isPrivate === false) joined.publicRoomKey = room.publicRoomKey;
    this.sendFrame(ws, 'joined-room', joined);
    this.broadcastRoom(room, 'room-updated', this.details(room), att.id);
    this.broadcastRoom(room, 'room-message', {
      type: 'system',
      text: username + ' joined the room',
      timestamp: Date.now(),
    });
    this.publish(room);
  }

  onOpen(ws) {
    this.ensureHydrated();
    const id = crypto.randomUUID();
    const inLobby = !this.adapter.skipLobbyOnOpen;
    this.saveAttachment(ws, { id, lobby: inLobby, roomId: null, username: null, ownerRoom: null });
    this.socketsById.set(id, ws);
    this.sendFrame(ws, 'welcome', { id, sharded: Boolean(this.adapter.sharded) });
    if (inLobby) this.lobby(ws);
    this.publishPresence();
  }

  publishPresence() {
    if (this.adapter.skipLobbyOnOpen) return;
    const emitNow = () => {
      this.presenceTimer = null;
      const active = [...this.socketsById.values()];
      for (const ws of active) this.sendFrame(ws, 'site-stats', { online: active.length });
    };
    if (this.socketsById.size < 200) {
      if (this.presenceTimer) {
        clearTimeout(this.presenceTimer);
        this.presenceTimer = null;
      }
      emitNow();
      return;
    }
    if (!this.presenceTimer) this.presenceTimer = setTimeout(emitNow, 1000);
  }

  closeClient(ws, code = 1008, reason = 'Closed') {
    const state = this.volatile.get(ws);
    if (state?.listTimer) {
      clearTimeout(state.listTimer);
      state.listTimer = null;
    }
    try {
      this.adapter.close(ws, code, reason);
    } catch {
      // Ignore already-closed sockets.
    }
    this.onClose(ws);
  }

  onClose(ws) {
    this.ensureHydrated();
    const state = this.volatile.get(ws);
    if (state?.listTimer) {
      clearTimeout(state.listTimer);
      state.listTimer = null;
    }
    const att = this.getAttachment(ws);
    if (!att?.id || !this.socketsById.has(att.id)) return;
    this.leave(ws);
    this.socketsById.delete(att.id);
    this.volatile.delete(ws);
    this.publishPresence();
  }

  validateAccess(ws, event, data) {
    this.ensureHydrated();
    if (event === 'create-room') {
      const fieldError = validateCreateRoomFields(data);
      if (fieldError) return fieldError;
      if (this.rooms.size >= this.maxRooms) return 'Room capacity limit reached. Try again later.';
      const id = data.roomName.trim().toLowerCase();
      if (this.rooms.has(id)) return 'That room name is already taken.';
      return null;
    }
    if (event === 'join-room') {
      const att = ws ? this.getAttachment(ws) : null;
      const room = typeof data?.roomId === 'string' ? this.rooms.get(data.roomId) : null;
      const username = clean(data?.username, 2, 20);
      if (!room) return ('This room has closed.');
      if (data.salt !== undefined && data.salt !== room.salt) return 'The room encryption settings changed. Close this dialog and join again.';
      if (att?.roomId === room.id) return ('You are already in this room.');
      if (!username) return ('Your name must be between 2 and 20 characters.');
      if (INVISIBLE_RE.test(username)) return INVISIBLE_ERROR;
      if (mixedScripts(username)) return SCRIPT_ERROR;
      if (room.isPrivate === false) {
        if (data.isPrivate !== false || data.salt !== room.salt || data.verifier !== undefined || data.password !== undefined) {
          return 'This is a public room. Close this dialog and join again.';
        }
      } else if (data.password !== undefined || data.isPrivate === false ||
        !constantTimeEqual(decodeBase64Exact(room.verifier, 32), decodeBase64Exact(data.verifier, 32))) {
        return PASSWORD_ERROR;
      }
      const requested = nameKey(username);
      if (room.users.some(user => nameKey(user.username) === requested)) {
        return ('That name is already in this room.');
      }
      if (room.users.length >= room.maxUsers) return ('This room is full.');
      return null;
    }
    return 'Invalid room operation.';
  }

  onMessage(ws, raw) {
    this.ensureHydrated();
    if (byteSize(raw) > MAX_PAYLOAD_BYTES) {
      this.closeClient(ws, 1009, 'Message too large');
      return;
    }
    if (!this.withinLimit(ws, 'packets', 240, 10000)) {
      this.closeClient(ws, 1008, 'Too many packets');
      return;
    }
    if (typeof raw !== 'string') return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.type !== 'string') return;

    const event = parsed.type;
    const data = parsed.data;
    const ackId = typeof parsed.id === 'string' || typeof parsed.id === 'number' ? parsed.id : undefined;
    const ack = result => {
      if (ackId !== undefined) this.sendFrame(ws, 'ack', result, ackId);
    };
    const fail = error => ack({ error });

    this.adapter.onEvent?.(this.getAttachment(ws)?.id, event, data);

    if (event === 'list-rooms') {
      this.lobby(ws, data && typeof data === 'object' ? data : {});
      return;
    }

    if (event === 'room-access-info') {
      if (!this.withinLimit(ws, 'requests', 15, 10000)) return fail('Too many requests. Try again shortly.');
      const room = typeof data?.roomId === 'string' ? this.rooms.get(data.roomId) : null;
      if (!room) return fail('This room has closed.');
      ack({ ok: true, room: this.summary(room) });
      return;
    }

    if (['check-create-room', 'check-join-room', 'create-room', 'join-room'].includes(event)) {
      const preflight = event.startsWith('check-');
      if (!this.withinLimit(ws, preflight ? 'preflights' : 'requests', preflight ? 5 : 15, 10000)) return fail('Too many requests. Try again shortly.');
      const operation = preflight ? event.slice(6) : event;
      const error = this.validateAccess(ws, operation, data);
      if (error) return fail(error);
      if (preflight) { ack({ ok: true }); return; }
      if (operation === 'create-room') {
        const name = data.roomName.trim();
        const owner = data.owner.trim();
        const id = name.toLowerCase();
        const att = this.getAttachment(ws);
        const ownerRoom = { id, name, owner, maxUsers: data.maxUsers, salt: data.salt, isPrivate: data.isPrivate !== false };
        if (ownerRoom.isPrivate) ownerRoom.verifier = data.verifier;
        else ownerRoom.publicRoomKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
        const room = { ...ownerRoom, ownerId: att.id, users: [], typing: new Map() };
        this.rooms.set(id, room);
        this.join(ws, room, owner, ownerRoom);
      } else {
        this.join(ws, this.rooms.get(data.roomId), data.username.trim());
      }
      ack({ ok: true });
      return;
    }

    if (event === 'leave-room') {
      this.leave(ws);
      if (!this.adapter.skipLobbyOnOpen) this.lobby(ws);
      ack({ ok: true });
      return;
    }

    if (event === 'chat-message') {
      const att = this.getAttachment(ws);
      if (!att?.roomId) return fail('Join a room before sending messages.');
      if (
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        data.v !== 1 ||
        data.text !== undefined ||
        !decodeBase64Exact(data.iv, 12) ||
        !decodeBase64Exact(data.ciphertext, 17, 6016)
      ) {
        return fail('Only encrypted messages are accepted. Refresh and try again.');
      }
      const clientId = data.clientId;
      if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) {
        return fail('Invalid message identifier.');
      }
      const state = this.getVolatile(ws);
      if (state.sentIds.get(clientId) === att.roomId) {
        ack({ ok: true });
        return;
      }
      if (!this.withinLimit(ws, 'messages', 60, 10000)) {
        return fail("You're sending quickly. Wait a moment and try again.");
      }
      state.sentIds.set(clientId, att.roomId);
      if (state.sentIds.size > MAX_SENT_IDS) {
        state.sentIds.delete(state.sentIds.keys().next().value);
      }
      const room = this.rooms.get(att.roomId);
      if (!room) return fail('This room has closed.');
      this.broadcastRoom(room, 'room-message', {
        type: 'user',
        username: att.username,
        senderId: att.id,
        clientId,
        v: 1,
        iv: data.iv,
        ciphertext: data.ciphertext,
        timestamp: Date.now(),
      });
      this.typing(ws, false);
      ack({ ok: true });
      return;
    }

    if (event === 'typing') {
      if (typeof data === 'boolean' && (!data || this.withinLimit(ws, 'typingEvents', 60, 10000))) {
        this.typing(ws, data);
      }
    }
  }
}
