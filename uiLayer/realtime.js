(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const socket = io();
  const rooms = new Map();
  const cards = new Map();
  const lobby = $('lobby-view');
  const chatView = $('chat-view');
  const chat = $('chat-box');
  const scroller = chat.parentElement;
  const input = $('message-input');
  const createDialog = $('createRoomModal');
  const joinDialog = $('joinRoomModal');
  const menuBtn = $('menuBtn');
  const topbarMenu = $('topbarMenu');
  const menuBackdrop = $('menuBackdrop');
  const closeMenuBtn = $('closeMenuBtn');
  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  let currentRoom = null;
  let username = '';
  let selectedRoom = null;
  let typing = false;
  let typingTimer;
  let noticeTimer;
  let pendingFrame = 0;
  let messageQueue = [];
  let joinedSinceConnect = false;
  const outgoing = new Map();
  let roomKey = null;
  let pendingAccess = null;
  let sessionVersion = 0;
  let incomingChain = Promise.resolve();
  let accessAttempt = 0;
  let accessBusy = false;
  let displayVersion = 0;
  let confirmCallback = null;
  let roomsMeta = { total: 0, hasMore: false };
  let searchTimer;
  let lastServerQuery = '';

  function notify(text) {
    clearTimeout(noticeTimer);
    $('notice').textContent = text;
    $('notice').hidden = false;
    noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 6000);
  }
  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('theme', theme); }
    catch (error) { console.warn('Theme preference stays in this tab because browser storage is unavailable.', error); }
    document.querySelectorAll('.js-theme-toggle').forEach(button => {
      const label = 'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' mode';
      button.setAttribute('aria-label', label);
      button.title = label;
      button.querySelector('use').setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
    });
  }
  setTheme(document.documentElement.dataset.theme);
  document.querySelectorAll('.js-theme-toggle').forEach(button => button.addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark')));
  window.addEventListener('storage', event => { if (event.key === 'theme' && ['light', 'dark'].includes(event.newValue)) setTheme(event.newValue); });
  function setMenuOpen(open, restoreFocus = false) {
    topbarMenu.classList.toggle('open', open);
    menuBackdrop.hidden = !open;
    menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      topbarMenu.setAttribute('role', 'dialog');
      topbarMenu.setAttribute('aria-modal', 'true');
      topbarMenu.setAttribute('aria-label', 'Menu');
      closeMenuBtn.focus();
    } else {
      topbarMenu.removeAttribute('role');
      topbarMenu.removeAttribute('aria-modal');
      topbarMenu.removeAttribute('aria-label');
      if (restoreFocus) menuBtn.focus();
    }
  }
  menuBtn.addEventListener('click', () => setMenuOpen(true));
  closeMenuBtn.addEventListener('click', () => setMenuOpen(false, true));
  menuBackdrop.addEventListener('click', () => setMenuOpen(false, true));
  matchMedia('(max-width: 600px)').addEventListener('change', event => { if (!event.matches && topbarMenu.classList.contains('open')) setMenuOpen(false); });
  document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
  function concealPassword(button) {
    const field = $(button.dataset.passwordToggle);
    field.type = 'password';
    button.textContent = 'Show';
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', 'Show ' + field.labels[0].textContent.toLowerCase());
  }
  document.querySelectorAll('[data-password-toggle]').forEach(button => button.addEventListener('click', () => {
    const field = $(button.dataset.passwordToggle);
    if (field.type === 'text') { concealPassword(button); return; }
    field.type = 'text';
    button.textContent = 'Hide';
    button.setAttribute('aria-pressed', 'true');
    button.setAttribute('aria-label', 'Hide ' + field.labels[0].textContent.toLowerCase());
  }));
  document.querySelectorAll('dialog').forEach(dialog => {
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
    });
    dialog.addEventListener('close', () => { const error = dialog.querySelector('.form-error'); if (error) error.textContent = ''; });
  });
  function request(event, data) {
    return new Promise((resolve, reject) => {
      if (!socket.connected) return reject(new Error('Connection lost. Please wait for reconnection.'));
      const roomAccess = ['create-room', 'join-room', 'check-create-room', 'check-join-room', 'room-access-info'].includes(event);
      const timeout = roomAccess ? 12000 : 5000;
      socket.timeout(timeout).emit(event, data, (error, result) => {
        if (error) reject(Object.assign(new Error('No response yet. Check your connection and try again.'), { code: 'REQUEST_TIMEOUT' }));
        else if (result?.error) reject(new Error(result.error));
        else resolve(result);
      });
    });
  }
  function make(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }
  function upsertCard(room) {
    let card = cards.get(room.id);
    if (!card) {
      card = make('button', 'room-card');
      card.type = 'button';
      card.dataset.roomId = room.id;
      const header = make('span', 'room-card-header');
      const title = make('span');
      title.append(make('span', 'room-name'), make('span', 'room-owner'));
      header.append(title, make('span', 'room-privacy'));
      const stats = make('span', 'room-stats');
      const count = make('span', 'room-stat');
      count.append(icon('users'), make('span', 'room-count'));
      stats.append(count, make('span', 'room-availability'));
      card.append(header, stats);
      cards.set(room.id, card);
      $('roomsList').append(card);
    }
    const full = room.userCount >= room.maxUsers;
    card.disabled = full || !socket.connected;
    card.querySelector('.room-name').textContent = room.name;
    card.querySelector('.room-owner').textContent = 'Hosted by ' + room.owner;
    const privacy = card.querySelector('.room-privacy');
    privacy.replaceChildren();
    if (room.isPrivate !== false) privacy.append(icon('lock'));
    privacy.append(document.createTextNode(room.isPrivate === false ? 'Public' : 'Private'));
    card.setAttribute('aria-description', room.isPrivate === false ? 'Public room, no password' : 'Private room, password required');
    card.querySelector('.room-count').textContent = room.userCount + ' / ' + room.maxUsers + ' people';
    card.querySelector('.room-availability').textContent = full ? 'Full' : 'Join room →';
    card.setAttribute('aria-label', (full ? 'Full room: ' : 'Join room: ') + room.name);
    return card;
  }
  function filterRooms() {
    const query = $('searchRooms').value.trim().toLowerCase();
    let visible = 0;
    for (const [id, card] of cards) {
      card.hidden = !rooms.get(id).name.toLowerCase().includes(query);
      if (!card.hidden) visible++;
    }
    const displayTotal = roomsMeta.hasMore && !query ? roomsMeta.total : visible;
    $('roomCount').textContent = roomsMeta.hasMore && !query
      ? visible + ' of ' + displayTotal + ' rooms'
      : visible + (visible === 1 ? ' room' : ' rooms');
    $('roomsEmpty').hidden = visible > 0;
    $('emptyTitle').textContent = !socket.connected ? 'Reconnecting…' : query ? 'No matching rooms' : 'No rooms yet';
    $('emptyText').textContent = !socket.connected ? 'Waiting for a connection to Open Chat.' : query ? 'Try a different room name.' : 'Create a room and share its name.';
  }
  $('searchRooms').addEventListener('input', () => {
    filterRooms();
    clearTimeout(searchTimer);
    const query = $('searchRooms').value.trim();
    if (!socket.connected) return;
    if (!roomsMeta.hasMore && query === lastServerQuery) return;
    if (!roomsMeta.hasMore && lastServerQuery === '' && query !== '') return;
    searchTimer = setTimeout(() => {
      lastServerQuery = query;
      if (socket.connected) socket.emit('list-rooms', { query });
    }, 200);
  });
  $('roomsList').addEventListener('click', event => {
    const card = event.target.closest('.room-card');
    if (!card || card.disabled) return;
    if (accessBusy) { notify('The previous room request is still finishing. Please try again shortly.'); return; }
    selectedRoom = rooms.get(card.dataset.roomId);
    if (!selectedRoom) return;
    accessAttempt++;
    $('joinForm').reset();
    $('joinUsername').value = username;
    $('joinDescription').textContent = selectedRoom.name;
    const isPublic = selectedRoom.isPrivate === false;
    $('joinPasswordGroup').hidden = isPublic;
    $('publicJoinHelp').hidden = !isPublic;
    $('joinPassword').required = !isPublic;
    $('joinPassword').disabled = isPublic;
    joinDialog.showModal();
    window.prepareRoomAccess($('joinForm'), 'join-room');
    $('joinUsername').focus();
  });
  function updateAccess() {
    const isPublic = $('publicRoom').checked;
    $('passwordGroup').hidden = isPublic;
    $('publicHelp').hidden = !isPublic;
    $('roomPassword').required = !isPublic;
    $('roomPassword').disabled = isPublic;
    if (isPublic) {
      $('roomPassword').value = '';
      concealPassword($('passwordGroup').querySelector('[data-password-toggle]'));
    }
  }
  createDialog.querySelector('.room-access').addEventListener('change', updateAccess);
  function openCreate() {
    if (accessBusy) { notify('The previous room request is still finishing. Please try again shortly.'); return; }
    accessAttempt++;
    $('createForm').reset();
    updateAccess();
    $('createUsername').value = username;
    createDialog.showModal();
    window.prepareRoomAccess($('createForm'), 'create-room');
    $('createUsername').focus();
  }
  $('createRoomBtn').addEventListener('click', openCreate);
  async function submitRoom(event, prepare) {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('.form-submit');
    if (button.disabled || accessBusy) return;
    const submittedAt = performance.now();
    accessBusy = true;
    $('createRoomBtn').disabled = true;
    const label = button.textContent;
    const fields = form.querySelectorAll('input:enabled, .password-toggle');
    button.disabled = true;
    const attempt = accessAttempt;
    const active = () => form.closest('dialog').open && attempt === accessAttempt;
    button.textContent = 'Checking…';
    form.setAttribute('aria-busy', 'true');
    form.querySelector('.form-error').textContent = '';
    try {
      const preparing = prepare();
      fields.forEach(field => { field.disabled = true; });
      const prepared = await preparing;
      if (!prepared || !active()) return;
      await request('check-' + prepared.type, prepared.data);
      if (!active()) return;
      button.textContent = 'Verifying…';
      const checkStarted = performance.now();
      const turnstileToken = await window.roomAccessCheck(form, prepared.type, submittedAt);
      const verificationBudgetMs = Math.max(1, 3000 - Math.ceil(performance.now() - checkStarted));
      if (!active()) return;
      button.textContent = prepared.type === 'create-room' ? 'Creating…' : 'Joining…';
      pendingAccess = prepared;
      await request(prepared.type, { ...prepared.data, turnstileToken, verificationBudgetMs });
    }
    catch (error) {
      if (!currentRoom) {
        pendingAccess = null;
        if (error.code === 'REQUEST_TIMEOUT') { socket.disconnect(); socket.connect(); notify('The room request expired. Reconnect and try again.'); }
      }
      if (active()) form.querySelector('.form-error').textContent = error.message;
    }
    finally { fields.forEach(field => { field.disabled = false; }); form.removeAttribute('aria-busy'); accessBusy = false; button.disabled = false; button.textContent = label; $('createRoomBtn').disabled = !socket.connected; }
  }
  $('createForm').addEventListener('submit', event => submitRoom(event, async () => {
    const attempt = accessAttempt;
    username = $('createUsername').value.trim();
    const password = $('roomPassword').value;
    const roomName = $('newRoomName').value.trim();
    const maxUsers = Number($('maxUsers').value);
    const salt = RoomCrypto.createSalt();
    const isPrivate = !$('publicRoom').checked;
    const data = { roomName, owner: username, maxUsers, version: 1, salt, isPrivate };
    if (!isPrivate) return { type: 'create-room', data };
    const credentials = await RoomCrypto.derive(password, salt);
    if (!createDialog.open || attempt !== accessAttempt) return;
    return { type: 'create-room', key: credentials.key, data: { ...data, verifier: credentials.verifier } };
  }));
  $('joinForm').addEventListener('submit', event => submitRoom(event, async () => {
    const attempt = accessAttempt;
    // Discovery includes the salt. Both preflight and final admission check it against the live room.
    const target = selectedRoom;
    const password = $('joinPassword').value;
    username = $('joinUsername').value.trim();
    if (target?.encryption?.version !== 1) throw new Error('This room uses an outdated version. Ask the host to create a new room.');
    if (!target.encryption.salt) throw new Error('Refresh the room list and join again.');
    const data = { roomId: target.id, username, salt: target.encryption.salt, isPrivate: target.isPrivate };
    if (target.isPrivate === false) return { type: 'join-room', data };
    const credentials = await RoomCrypto.derive(password, target.encryption.salt);
    if (!joinDialog.open || attempt !== accessAttempt) return;
    return { type: 'join-room', key: credentials.key, data: { ...data, verifier: credentials.verifier } };
  }));
  for (const dialog of [createDialog, joinDialog]) dialog.addEventListener('close', () => {
    $('roomPassword').value = '';
    $('joinPassword').value = '';
    dialog.querySelectorAll('[data-password-toggle]').forEach(concealPassword);
    const check = dialog.querySelector('.security-check');
    check.replaceChildren();
    check.hidden = true;
    if (!currentRoom) { accessAttempt++; pendingAccess = null; }
  });
  function stopTyping() {
    clearTimeout(typingTimer);
    if (typing && socket.connected) socket.emit('typing', false);
    typing = false;
  }
  input.addEventListener('input', () => {
    if (input.value.trim() && !typing && socket.connected && currentRoom) { socket.emit('typing', true); typing = true; }
    if (!input.value.trim()) stopTyping();
    clearTimeout(typingTimer);
    typingTimer = setTimeout(stopTyping, 1200);
    $('send-btn').disabled = !socket.connected || !input.value.trim();
  });
  input.addEventListener('blur', stopTyping);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopTyping(); });
  function setDelivery(clientId, state, error) {
    const entry = outgoing.get(clientId);
    if (!entry || entry.state === 'sent') return;
    entry.state = state;
    if (state === 'sent') entry.message.text = '';
    const status = entry.element?.querySelector('.message-delivery');
    if (!status) return;
    status.replaceChildren();
    entry.element.classList.toggle('message-failed', state === 'failed');
    if (state === 'pending') status.textContent = 'Sending…';
    if (state === 'failed') {
      status.append(document.createTextNode('Not sent. '));
      const retry = make('button', 'retry-message', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', () => deliver(entry.message));
      status.append(retry);
      status.title = error || 'Check your connection and retry.';
    }
  }
  async function deliver(message) {
    const entry = outgoing.get(message.clientId);
    if (!entry || entry.state === 'sent' || entry.inFlight) return;
    entry.inFlight = true;
    setDelivery(message.clientId, 'pending');
    try {
      if (!roomKey || message.roomId !== currentRoom?.id || message.sessionVersion !== sessionVersion) throw new Error('This room session has ended.');
      const key = roomKey;
      if (!entry.envelope) entry.envelope = await RoomCrypto.encrypt(await key, message.text, message.roomId, message.senderId, message.clientId);
      if (key !== roomKey || message.sessionVersion !== sessionVersion) return;
      await request('chat-message', entry.envelope);
      setDelivery(message.clientId, 'sent');
    } catch (error) {
      setDelivery(message.clientId, 'failed', error.message);
    } finally { entry.inFlight = false; }
  }
  $('messageForm').addEventListener('submit', event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || !currentRoom || !roomKey) return;
    if (!socket.connected) { notify('Connection lost. Please wait for reconnection.'); return; }
    const clientId = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const message = { type: 'user', username, text, clientId, senderId: socket.id, timestamp: Date.now(), roomId: currentRoom.id, sessionVersion };
    outgoing.set(message.clientId, { message, state: 'pending', inFlight: false });
    input.value = '';
    $('send-btn').disabled = true;
    stopTyping();
    cancelAnimationFrame(pendingFrame);
    messageQueue.push(message);
    flushMessages();
    input.focus();
    deliver(message);
  });
  $('emojiBtn').addEventListener('click', () => {
    input.setRangeText('😀', input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new Event('input'));
    input.focus();
  });
  function resetMessages() {
    displayVersion++;
    cancelAnimationFrame(pendingFrame);
    pendingFrame = 0;
    messageQueue = [];
    for (const entry of outgoing.values()) { entry.message.text = ''; entry.envelope = null; }
    outgoing.clear();
    chat.replaceChildren();
    $('newMessages').hidden = true;
    $('typingIndicator').textContent = '';
  }
  function showLobby() {
    stopTyping();
    sessionVersion++;
    accessAttempt++;
    roomKey = null;
    pendingAccess = null;
    incomingChain = Promise.resolve();
    input.value = '';
    $('roomPassword').value = '';
    $('joinPassword').value = '';
    currentRoom = null;
    selectedRoom = null;
    $('roomInfo').replaceChildren();
    $('roomTitle').textContent = '';
    $('roomSubtitle').textContent = '';
    resetMessages();
    setMenuOpen(false);
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
    chatView.hidden = true;
    lobby.hidden = false;
    if (socket.connected) socket.emit('list-rooms');
    $('createRoomBtn').focus();
  }
  function confirmAction(title, description, label, callback) {
    $('confirmTitle').textContent = title;
    $('confirmDescription').textContent = description;
    $('confirmAction').textContent = label;
    confirmCallback = callback;
    $('confirmDialog').showModal();
  }
  $('confirmDialog').addEventListener('close', () => {
    const callback = confirmCallback;
    confirmCallback = null;
    if ($('confirmDialog').returnValue === 'confirm') callback?.();
    $('confirmDialog').returnValue = '';
  });
  $('leaveRoomBtn').addEventListener('click', () => {
    const owner = currentRoom?.owner === username;
    confirmAction(owner ? 'Close this room?' : 'Leave this room?', owner ? 'You are the host. This will end the conversation for everyone.' : 'Your messages on this screen will be cleared.', owner ? 'Close room' : 'Leave room', async () => {
      if (!socket.connected) { showLobby(); return; }
      const exited = new Promise((resolve, reject) => socket.timeout(5000).emit('leave-room', error => error ? reject(new Error('The room exit could not be confirmed.')) : resolve()));
      showLobby();
      const exitVersion = sessionVersion;
      try {
        await exited;
      } catch (error) {
        if (sessionVersion === exitVersion) { socket.disconnect(); socket.connect(); notify(error.message + ' Connection reset.'); }
      }
    });
  });
  $('clearChatBtn').addEventListener('click', () => confirmAction('Clear your messages?', 'This only clears messages on this device. Other people keep their messages.', 'Clear messages', () => { resetMessages(); notify('Messages cleared on this device.'); }));
  function updateRoom(room) {
    currentRoom = room;
    $('roomTitle').textContent = room.name;
    const isPublic = room.isPrivate === false;
    $('roomSubtitle').textContent = (isPublic ? 'Public' : 'Private') + ' · ' + room.userCount + ' / ' + room.maxUsers + ' people';
    const content = document.createDocumentFragment();
    for (const [label, value] of [['Host', room.owner], ['Access', isPublic ? 'Anyone can join' : 'Password required'], ['Messages', isPublic ? 'Readable by the server' : 'Encrypted in your browser'], ['Capacity', room.userCount + ' / ' + room.maxUsers]]) {
      const row = make('p'); row.append(make('span', 'muted', label), make('span', '', value)); content.append(row);
    }
    content.append(make('h3', '', 'People in this room'));
    const list = make('ul');
    for (const user of room.users) list.append(make('li', '', user.username + (user.username === room.owner ? ' · Host' : '')));
    content.append(list);
    $('roomInfo').replaceChildren(content);
  }
  $('infoBtn').addEventListener('click', () => {
    const panel = $('infoPanel');
    if (panel.open) panel.close();
    else if (matchMedia('(max-width: 768px)').matches) panel.showModal();
    else panel.show();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (topbarMenu.classList.contains('open')) setMenuOpen(false, true);
    else if ($('infoPanel').open) $('infoPanel').close();
  });
  const scrollBottom = () => { scroller.scrollTop = scroller.scrollHeight; $('newMessages').hidden = true; };
  // The keyboard can resize or pan the visual viewport without changing the layout viewport.
  // Leave pinch zoom to the browser, and keep the latest message visible only for readers at the end.
  const viewport = window.visualViewport;
  let viewportFrame = 0;
  function fitChat() {
    viewportFrame = 0;
    if (chatView.hidden) return;
    const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    if (viewport && Math.abs(viewport.scale - 1) < 0.01 && viewport.height > 0) {
      chatView.style.setProperty('--chat-height', Math.round(viewport.height) + 'px');
      chatView.style.setProperty('--chat-top', Math.max(0, Math.round(viewport.offsetTop)) + 'px');
      chatView.classList.toggle('compact', viewport.height < 440);
    } else {
      chatView.style.removeProperty('--chat-height');
      chatView.style.removeProperty('--chat-top');
      chatView.classList.remove('compact');
    }
    if (atEnd) scrollBottom();
  }
  function scheduleFit() {
    if (!chatView.hidden && !viewportFrame) viewportFrame = requestAnimationFrame(fitChat);
  }
  viewport?.addEventListener('resize', scheduleFit);
  viewport?.addEventListener('scroll', scheduleFit);
  window.addEventListener('resize', scheduleFit);
  input.addEventListener('focus', scheduleFit);
  input.addEventListener('blur', scheduleFit);
  $('newMessages').addEventListener('click', scrollBottom);
  scroller.addEventListener('scroll', () => { if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80) $('newMessages').hidden = true; }, { passive: true });
  function flushMessages() {
    pendingFrame = 0;
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    const ownMessage = messageQueue.some(msg => msg.type === 'user' && msg.username === username);
    const fragment = document.createDocumentFragment();
    for (const msg of messageQueue.slice(-300)) {
      let element;
      if (msg.type === 'system') element = make('p', 'system', msg.text + ' · ' + timeFormat.format(new Date(msg.timestamp)));
      else {
        element = make('div', 'message' + (msg.username === username ? ' my' : ''));
        const meta = make('div', 'message-meta');
        meta.append(make('span', '', msg.username === username ? 'You' : msg.username), make('span', 'message-time', timeFormat.format(new Date(msg.timestamp))));
        element.append(meta, make('div', '', msg.text));
        const entry = outgoing.get(msg.clientId);
        if (entry) {
          element.dataset.clientId = msg.clientId;
          entry.element = element;
          element.append(make('span', 'message-delivery', 'Sending…'));
        }
      }
      fragment.append(element);
    }
    messageQueue = [];
    const trimmed = Math.max(0, chat.childElementCount + fragment.childElementCount - 300);
    const anchor = chat.children[trimmed];
    const anchorTop = anchor?.getBoundingClientRect().top;
    chat.append(fragment);
    while (chat.childElementCount > 300) {
      outgoing.delete(chat.firstElementChild.dataset.clientId);
      chat.firstElementChild.remove();
    }
    if (nearBottom || ownMessage) scrollBottom();
    else {
      if (anchor?.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
      $('newMessages').hidden = false;
    }
  }
  function queueIncoming(msg) {
    messageQueue.push(msg);
    if (messageQueue.length > 300) messageQueue.shift();
    if (!pendingFrame) pendingFrame = requestAnimationFrame(flushMessages);
  }
  socket.on('room-message', msg => {
    if (!currentRoom) return;
    if (msg.type === 'system') { queueIncoming(msg); return; }
    if (msg.senderId === socket.id) {
      setDelivery(msg.clientId, 'sent');
      return;
    }
    const version = sessionVersion;
    const display = displayVersion;
    const key = roomKey;
    const id = currentRoom.id;
    incomingChain = incomingChain.then(async () => {
      if (version !== sessionVersion || display !== displayVersion || !key) return;
      const text = await RoomCrypto.decrypt(await key, msg, id);
      if (version === sessionVersion && display === displayVersion && key === roomKey) queueIncoming({ ...msg, text });
    }).catch(() => { if (version === sessionVersion && display === displayVersion) notify('A message could not be verified and was not shown.'); });
  });
  socket.on('rooms-list', list => {
    const incoming = new Set(list.map(room => room.id));
    for (const [id, card] of cards) if (!incoming.has(id)) { card.remove(); cards.delete(id); rooms.delete(id); }
    for (const room of list) { rooms.set(room.id, room); upsertCard(room); }
    filterRooms();
  });
  socket.on('rooms-meta', meta => {
    if (!meta || typeof meta !== 'object') return;
    roomsMeta = { total: meta.total || 0, hasMore: Boolean(meta.hasMore) };
    filterRooms();
  });
  socket.on('room-changed', room => { rooms.set(room.id, room); upsertCard(room); filterRooms(); });
  socket.on('room-removed', id => { cards.get(id)?.remove(); cards.delete(id); rooms.delete(id); filterRooms(); });
  function rejectAccess() {
    socket.emit('leave-room');
    showLobby();
    notify('The room could not be unlocked. Please join again.');
  }
  socket.on('joined-room', ({ publicRoomKey, ...room }) => {
    if (!pendingAccess || (!createDialog.open && !joinDialog.open) ||
        pendingAccess.data.isPrivate !== room.isPrivate || pendingAccess.data.salt !== room.encryption?.salt) {
      return rejectAccess();
    }
    if (room.isPrivate === false) {
      // A message can arrive immediately after this frame, while Web Crypto is importing the key.
      const importing = RoomCrypto.importPublicRoomKey(publicRoomKey);
      roomKey = importing;
      importing.catch(() => { if (roomKey === importing) rejectAccess(); });
    } else {
      roomKey = pendingAccess.key;
    }
    pendingAccess = null;
    sessionVersion++;
    incomingChain = Promise.resolve();
    joinedSinceConnect = true;
    resetMessages();
    updateRoom(room);
    setMenuOpen(false);
    createDialog.close(); joinDialog.close();
    $('roomPassword').value = ''; $('joinPassword').value = '';
    lobby.hidden = true; chatView.hidden = false;
    input.disabled = false;
    input.value = '';
    fitChat();
    input.focus({ preventScroll: true });
  });
  socket.on('room-updated', room => { if (room.id === currentRoom?.id) updateRoom(room); });
  socket.on('typing-users', users => {
    const others = users.filter(user => user !== username);
    $('typingIndicator').textContent = others.length === 1 ? others[0] + ' is typing…' : others.length ? others.length + ' people are typing…' : '';
  });
  socket.on('room-deleted', id => { if (currentRoom?.id === id) { showLobby(); notify('The host left and closed this room.'); } });
  function connectionState(connected) {
    document.querySelector('.site-stats').classList.toggle('connected', connected);
    if (!connected) document.querySelector('[data-online-count]').textContent = '...';
    document.querySelectorAll('.connection-status').forEach(status => { status.textContent = connected ? 'Connected' : 'Reconnecting…'; status.classList.toggle('connected', connected); });
    $('createRoomBtn').disabled = !connected || accessBusy;
    input.disabled = !connected || !currentRoom || !roomKey;
    $('send-btn').disabled = !connected || !input.value.trim();
    for (const [id, card] of cards) card.disabled = !connected || rooms.get(id).userCount >= rooms.get(id).maxUsers;
    filterRooms();
  }
  socket.on('lobby-connection', connectionState);
  socket.on('connect', () => {
    if (joinedSinceConnect) { showLobby(); notify('Reconnected. Join a room to continue; messages are not saved.'); }
    joinedSinceConnect = false;
    connectionState(true);
  });
  socket.on('disconnect', () => { showLobby(); connectionState(false); notify('Connection lost. This room session was cleared. Reconnecting…'); });
  socket.on('connect_error', () => connectionState(false));
  socket.on('site-stats', stats => {
    if (socket.connected && Number.isSafeInteger(stats?.online) && stats.online >= 0) {
      document.querySelector('[data-online-count]').textContent = new Intl.NumberFormat().format(stats.online);
    }
  });
  window.addEventListener('pagehide', () => { showLobby(); socket.disconnect(); username = ''; });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
})();
