const express = require('express');
const http = require('node:http');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { ChatEngine } = require('./src/chat-engine.mjs');
const { visitorCookie, visitorHash } = require('./src/site-metrics.mjs');
const {
  applySecurityHeaders,
  isOriginAllowed,
  parseAllowedOrigins,
  requestHost,
} = require('./src/http-security.mjs');

function createChatServer({ externalUrl = process.env.RENDER_EXTERNAL_URL, onEvent } = {}) {
  const app = express();
  app.disable('x-powered-by');
  const visitors = new Set(); // Local development only; production metrics use separate durable storage.
  const { publicOrigin, origins } = parseAllowedOrigins(process.env.ALLOWED_ORIGINS, externalUrl);

  app.use((req, res, next) => {
    const host = requestHost(req.headers.host);
    if (!host) return res.status(400).end('Invalid host');
    const headers = new Headers();
    applySecurityHeaders(headers, host, publicOrigin);
    for (const [key, value] of headers) res.setHeader(key, value);
    next();
  });

  app.use(
    express.static(path.join(__dirname, 'uiLayer'), {
      maxAge: '1h',
      setHeaders(res, file) {
        if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
      },
    })
  );

  app.get('/site-config.json', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ turnstileSiteKey: '' }); // Local server; production verification is in the Worker.
  });
  app.all('/api/visitors', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!['GET', 'POST'].includes(req.method)) return res.status(405).end();
    if (req.method === 'POST') {
      if (req.headers.origin !== req.protocol + '://' + req.headers.host) return res.status(403).end('Forbidden origin');
      const visitor = visitorCookie(new Request('http://local', { headers: { cookie: req.headers.cookie || '' } }), false);
      visitors.add(await visitorHash(visitor.id));
      res.setHeader('Set-Cookie', visitor.cookie);
    }
    res.json({ uniqueVisitors: visitors.size });
  });
  app.get(['/privacy', '/privacy/'], (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'uiLayer/privacy.html'));
  });

  app.get('/', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'uiLayer/homeView.html'));
  });

  app.use('/ws', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isOriginAllowed(req.headers.origin, req.headers.host, origins)) {
      return res.status(403).end('Forbidden origin');
    }
    return res.status(426).end('Expected Upgrade: websocket');
  });

  app.use((_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).sendFile(path.join(__dirname, 'uiLayer/404.html'));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
  const attachments = new WeakMap();

  const engine = new ChatEngine({
    getSockets: () => wss.clients,
    getAttachment: ws => attachments.get(ws) || null,
    setAttachment: (ws, data) => attachments.set(ws, data),
    send: (ws, text) => {
      if (ws.readyState === ws.OPEN) ws.send(text);
    },
    close: (ws, code, reason) => ws.close(code, reason),
    onEvent,
  });

  wss.on('connection', ws => {
    engine.onOpen(ws);
    ws.on('message', (data, isBinary) => {
      engine.onMessage(ws, isBinary ? data : data.toString());
    });
    ws.on('close', () => engine.onClose(ws));
    ws.on('error', () => engine.onClose(ws));
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isOriginAllowed(req.headers.origin, req.headers.host, origins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit('connection', ws, req);
    });
  });

  function close() {
    clearTimeout(engine.presenceTimer);
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN || client.readyState === client.CONNECTING) {
        client.terminate();
      }
    }
    return new Promise(resolve => {
      wss.close(() => server.close(resolve));
    });
  }

  return { server, wss, engine, close };
}

if (require.main === module) {
  const { server } = createChatServer();
  const port = process.env.PORT || 4000;
  const host = process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1'); // public bind only on a host platform or when asked
  server.listen(port, host, () => console.log('Open Chat listening on http://' + (host === '0.0.0.0' ? 'localhost' : host) + ':' + port));
}

module.exports = { createChatServer };
