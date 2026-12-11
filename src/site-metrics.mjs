export function visitorCookie(request, secure = true) {
  const name = secure ? '__Host-openchat_visitor' : 'openchat_visitor';
  const candidate = (request.headers.get('cookie') || '').split(';').map(value => value.trim()).find(value => value.startsWith(name + '='))?.slice(name.length + 1);
  const id = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(candidate || '') ? candidate : crypto.randomUUID();
  return { id, cookie: `${name}=${id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}` };
}

export async function visitorHash(id) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// This separate object receives only random identifier hashes, never room or message data.
export class SiteMetrics {
  constructor(ctx) { this.storage = ctx.storage; }
  async fetch(request) {
    if (request.method === 'GET') return Response.json({ uniqueVisitors: await this.storage.get('total') || 0 });
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const hash = await request.text();
    if (!/^[a-f0-9]{64}$/.test(hash)) return new Response('Invalid visitor', { status: 400 });
    const uniqueVisitors = await this.storage.transaction(async transaction => {
      const total = await transaction.get('total') || 0;
      if (await transaction.get('seen:' + hash)) return total;
      await transaction.put({ ['seen:' + hash]: true, total: total + 1 });
      return total + 1;
    });
    return Response.json({ uniqueVisitors });
  }
}
