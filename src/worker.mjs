import { ChatEngine } from './chat-engine.mjs';
import { verifyTurnstile } from './turnstile.mjs';
import { visitorCookie, visitorHash } from './site-metrics.mjs';
export { SiteMetrics } from './site-metrics.mjs';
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
    this.verifying = new WeakSet();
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
    return new Response(null, { status: 101, webSocket: client, headers: { 'Cache-Control': 'no-store' } });
  }

  async webSocketMessage(ws, message) {
    if (typeof message === 'string' && message.length <= 32768) {
      let frame;
      try { frame = JSON.parse(message); } catch { return; }
      if (frame && ['create-room', 'join-room'].includes(frame.type)) {
        const deny = () => this.engine.sendFrame(ws, 'ack', { error: 'Security verification failed. Please try again.' }, frame.id);
        if (this.verifying.has(ws) || !this.engine.withinLimit(ws, 'challenges', 5, 10000)) return deny();
        this.verifying.add(ws);
        try {
          // Production fails closed if the secret is missing or Cloudflare is unavailable.
          if (this.env.TURNSTILE_SITE_KEY && !await verifyTurnstile(
            frame.data?.turnstileToken, this.env.TURNSTILE_SECRET_KEY,
            this.env.TURNSTILE_HOSTNAME, frame.type
          )) return deny();
          if (!this.ctx.getWebSockets().includes(ws)) return;
          if (frame.data && typeof frame.data === 'object') delete frame.data.turnstileToken;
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
      const stub = env.CHAT_COORDINATOR.get(env.CHAT_COORDINATOR.idFromName('global'));
      return stub.fetch(request);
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
