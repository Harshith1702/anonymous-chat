(() => {
  'use strict';

  window.io = function io() {
    const handlers = new Map();
    const pendingAcks = new Map();
    let ws = null;
    let manualClose = false;
    let reconnectTimer = null;
    let attempt = 0;
    let nextAckId = 1;
    let pendingTimeout = 0;
    let sharded = false;
    let inRoom = false;

    function closeRaw(target, reason) {
      if (!target) return;
      if (ws === target) ws = null;
      if (target.readyState === WebSocket.OPEN || target.readyState === WebSocket.CONNECTING) {
        target.close(1000, reason);
      }
    }

    function trigger(event, ...args) {
      const list = handlers.get(event);
      if (!list) return;
      for (const fn of [...list]) fn(...args);
    }

    function rejectAllPending(reason) {
      for (const [id, entry] of pendingAcks) {
        clearTimeout(entry.timer);
        pendingAcks.delete(id);
        entry.callback(new Error(reason));
      }
    }

    function scheduleReconnect() {
      if (manualClose || reconnectTimer || !navigator.onLine) return;
      const delay = Math.min(3000, Math.round(350 * Math.pow(1.5, attempt)));
      attempt++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!manualClose && navigator.onLine) openSocket('/ws');
      }, delay);
    }

    function returnToLobby() {
      if (manualClose) return;
      // The room socket is gone. A new preflight must wait for the lobby welcome.
      socket.connected = false;
      trigger('lobby-connection', false);
      openSocket('/ws', { silent: true })
        .then(() => trigger('lobby-connection', true))
        .catch(() => scheduleReconnect());
    }

    function openSocket(path = '/ws', { silent = false, keepExisting = false } = {}) {
      const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://';
      const current = new WebSocket(protocol + location.host + path);
      if (!keepExisting) ws = current;

      return new Promise((resolve, reject) => {
        let welcomed = false;

        current.addEventListener('message', event => {
          if (typeof event.data !== 'string') return;
          if (!keepExisting && ws !== current) return;
          let frame;
          try { frame = JSON.parse(event.data); } catch { return; }
          if (!frame || typeof frame.type !== 'string') return;

          if (frame.type === 'welcome') {
            welcomed = true;
            if (keepExisting) {
              const previous = ws;
              ws = current;
              closeRaw(previous, 'Switched endpoint');
            }
            socket.id = frame.data?.id || null;
            sharded = Boolean(frame.data?.sharded);
            socket.connected = true;
            attempt = 0;
            if (!silent) trigger('connect');
            resolve(current);
            return;
          }

          if (ws !== current) return;
          if (frame.type === 'ack') {
            const entry = pendingAcks.get(frame.id);
            if (!entry) return;
            pendingAcks.delete(frame.id);
            clearTimeout(entry.timer);
            entry.callback(null, frame.data);
            return;
          }
          trigger(frame.type, frame.data);
          if (frame.type === 'room-deleted' && sharded && inRoom) {
            inRoom = false;
            closeRaw(current, 'Room deleted');
            returnToLobby();
          }
        });

        current.addEventListener('close', () => {
          if (!welcomed) reject(new Error('Connection failed'));
          if (ws !== current) return;
          ws = null;
          inRoom = false;
          const wasConnected = socket.connected;
          socket.connected = false;
          socket.id = null;
          rejectAllPending('Disconnected');
          if (!manualClose) {
            trigger(wasConnected ? 'disconnect' : 'connect_error');
            scheduleReconnect();
          }
        });
      });
    }

    function sendFrame(target, event, data, callback, ms) {
      const frame = { type: event };
      if (data !== undefined) frame.data = data;
      if (callback) {
        const ackId = nextAckId++;
        frame.id = ackId;
        const timer = ms > 0 ? setTimeout(() => {
          if (!pendingAcks.delete(ackId)) return;
          callback(new Error('timeout'));
        }, ms) : null;
        pendingAcks.set(ackId, { callback, timer });
      }
      target.send(JSON.stringify(frame));
    }

    const socket = {
      id: null,
      connected: false,
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, []);
        handlers.get(event).push(handler);
        return socket;
      },
      listeners(event) {
        return handlers.get(event) ? [...handlers.get(event)] : [];
      },
      timeout(ms) {
        pendingTimeout = ms;
        return socket;
      },
      emit(event, ...args) {
        const ms = pendingTimeout;
        pendingTimeout = 0;
        let callback = null;
        let data;
        if (args.length === 1 && typeof args[0] === 'function') {
          callback = args[0];
        } else if (args.length > 0) {
          if (typeof args[args.length - 1] === 'function') callback = args[args.length - 1];
          data = args[0];
        }
        if (!ws || ws.readyState !== WebSocket.OPEN || !socket.connected) {
          if (callback) setTimeout(() => callback(new Error('Not connected')), 0);
          return socket;
        }

        if (sharded && (event === 'create-room' || event === 'join-room')) {
          const roomName = event === 'create-room' ? data?.roomName : data?.roomId;
          const roomId = typeof roomName === 'string' ? roomName.trim().toLowerCase() : '';
          if (!roomId) {
            if (callback) setTimeout(() => callback(null, { error: 'Invalid room name.' }), 0);
            return socket;
          }
          const deadline = ms > 0 ? ms : 12000;
          let finished = false;
          const done = (err, result) => {
            if (finished) return;
            finished = true;
            if (err || result?.error) {
              inRoom = false;
              closeRaw(ws, 'Room access failed');
              returnToLobby();
            } else {
              inRoom = true;
            }
            callback?.(err, result);
          };
          const timer = setTimeout(() => done(new Error('timeout')), deadline);
          openSocket('/ws?room=' + encodeURIComponent(roomId), { silent: true, keepExisting: true })
            .then(roomWs => {
              if (finished || ws !== roomWs) return;
              sendFrame(roomWs, event, data, (err, result) => {
                clearTimeout(timer);
                done(err, result);
              }, deadline);
            })
            .catch(() => {
              clearTimeout(timer);
              done(new Error('Connection failed'));
            });
          return socket;
        }

        if (sharded && inRoom && event === 'leave-room') {
          const roomWs = ws;
          const finishLeave = (err, result) => {
            inRoom = false;
            closeRaw(roomWs, 'Left room');
            returnToLobby();
            callback?.(err, result);
          };
          if (!callback) {
            sendFrame(roomWs, 'leave-room', undefined, null, 0);
            finishLeave(null, { ok: true });
            return socket;
          }
          sendFrame(roomWs, 'leave-room', undefined, finishLeave, ms);
          return socket;
        }

        sendFrame(ws, event, data, callback, ms);
        return socket;
      },
      connect() {
        manualClose = false;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return socket;
        openSocket('/ws').catch(() => { /* Close handler schedules retry. */ });
        return socket;
      },
      disconnect() {
        manualClose = true;
        inRoom = false;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        const wasConnected = socket.connected;
        socket.connected = false;
        socket.id = null;
        rejectAllPending('Disconnected');
        closeRaw(ws, 'Client disconnect');
        if (wasConnected) trigger('disconnect');
        return socket;
      },
    };

    window.addEventListener('offline', () => {
      if (!ws) return;
      inRoom = false;
      const wasConnected = socket.connected;
      socket.connected = false;
      socket.id = null;
      rejectAllPending('Offline');
      closeRaw(ws, 'Offline');
      if (wasConnected) trigger('disconnect');
    });

    window.addEventListener('online', () => {
      if (!manualClose && !ws) socket.connect();
    });

    openSocket('/ws').catch(() => { /* Close handler schedules retry. */ });
    return socket;
  };
})();
