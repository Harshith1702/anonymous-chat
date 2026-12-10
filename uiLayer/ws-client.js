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
        ws.send(JSON.stringify(frame));
        return socket;
      },
      connect() {
        manualClose = false;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return socket;
        openSocket();
        return socket;
      },
      disconnect() {
        manualClose = true;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        const wasConnected = socket.connected;
        socket.connected = false;
        socket.id = null;
        rejectAllPending('Disconnected');
        if (ws) {
          const current = ws;
          ws = null;
          if (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING) {
            current.close(1000, 'Client disconnect');
          }
        }
        if (wasConnected) trigger('disconnect');
        return socket;
      },
    };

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
        if (!manualClose && navigator.onLine) openSocket();
      }, delay);
    }

    function openSocket() {
      const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://';
      const current = new WebSocket(protocol + location.host + '/ws');
      ws = current;

      current.addEventListener('message', event => {
        if (ws !== current || typeof event.data !== 'string') return;
        let frame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (!frame || typeof frame.type !== 'string') return;
        if (frame.type === 'welcome') {
          socket.id = frame.data?.id || null;
          socket.connected = true;
          attempt = 0;
          trigger('connect');
          return;
        }
        if (frame.type === 'ack') {
          const entry = pendingAcks.get(frame.id);
          if (!entry) return;
          pendingAcks.delete(frame.id);
          clearTimeout(entry.timer);
          entry.callback(null, frame.data);
          return;
        }
        trigger(frame.type, frame.data);
      });

      current.addEventListener('close', () => {
        if (ws !== current) return;
        ws = null;
        const wasConnected = socket.connected;
        socket.connected = false;
        socket.id = null;
        rejectAllPending('Disconnected');
        if (!manualClose) {
          trigger(wasConnected ? 'disconnect' : 'connect_error');
          scheduleReconnect();
        }
      });
    }

    window.addEventListener('offline', () => {
      if (!ws) return;
      const current = ws;
      ws = null;
      const wasConnected = socket.connected;
      socket.connected = false;
      socket.id = null;
      rejectAllPending('Offline');
      if (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING) {
        current.close(1000, 'Offline');
      }
      if (wasConnected) trigger('disconnect');
    });

    window.addEventListener('online', () => {
      if (!manualClose && !ws) socket.connect();
    });

    openSocket();
    return socket;
  };
})();
