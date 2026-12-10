import { ChatEngine } from './chat-engine.mjs';
import {
  applySecurityHeaders,
  isOriginAllowed,
  parseAllowedOrigins,
  requestHost,
} from './http-security.mjs';

export class ChatCoordinator {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.engine = new ChatEngine({
      getSockets: () => this.ctx.getWebSockets(),
      getAttachment: ws => ws.deserializeAttachment(),
      setAttachment: (ws, data) => ws.serializeAttachment(data),
      send: (ws, text) => ws.send(text),
      close: (ws, code, reason) => ws.close(code, reason),
    });
  }

  async fetch(request) {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.engine.onOpen(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    this.engine.onMessage(ws, message);
  }

  async webSocketClose(ws) {
    this.engine.onClose(ws);
  }

  async webSocketError(ws) {
    this.engine.onClose(ws);
  }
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

    if (url.pathname === '/ws') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }
      if (!isOriginAllowed(request.headers.get('origin'), request.headers.get('host'), origins)) {
        return new Response('Forbidden origin', { status: 403 });
      }
      const stub = env.CHAT_COORDINATOR.get(env.CHAT_COORDINATOR.idFromName('global'));
      return stub.fetch(request);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const assetUrl = new URL(request.url);
    if (assetUrl.pathname === '/') assetUrl.pathname = '/homeView.html';
    if (assetUrl.pathname.split('/').some(part => part.startsWith('.'))) {
      return new Response('Not Found', { status: 404 });
    }

    const assetResponse = await env.ASSETS.fetch(new Request(assetUrl, request));
    const headers = new Headers(assetResponse.headers);
    const isHtml = assetUrl.pathname.endsWith('.html');
    const cacheStatic = /\.(css|js|svg)$/i.test(assetUrl.pathname);
    applySecurityHeaders(headers, host, publicOrigin, { isHtml, cacheStatic });

    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};
