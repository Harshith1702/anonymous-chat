export function requestHost(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader) return null;
  try {
    const url = new URL('http://' + hostHeader);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (!/^[a-z0-9.-]+$/i.test(url.hostname) && !/^\[[a-f0-9:]+\]$/i.test(url.hostname)) return null;
    return url.host;
  } catch {
    return null;
  }
}

export function parseAllowedOrigins(allowedOriginsEnv, externalUrl) {
  const deployment = externalUrl ? new URL(externalUrl) : null;
  if (deployment && !['http:', 'https:'].includes(deployment.protocol)) {
    throw new Error('The deployment URL must use HTTP or HTTPS.');
  }
  const publicOrigin = deployment?.origin || null;
  const list = (allowedOriginsEnv || 'http://localhost:4000')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (publicOrigin && !list.includes(publicOrigin)) list.push(publicOrigin);
  return { publicOrigin, origins: list };
}

export function isOriginAllowed(suppliedOrigin, hostHeader, allowedOrigins) {
  if (!suppliedOrigin) return true; // Non-browser clients still require room credentials.
  const host = requestHost(hostHeader);
  if (!host) return false;
  try {
    const parsed = new URL(suppliedOrigin);
    return (
      ['http:', 'https:'].includes(parsed.protocol) &&
      parsed.origin === suppliedOrigin &&
      (parsed.host === host || allowedOrigins.includes(parsed.origin))
    );
  } catch {
    return false;
  }
}

export function applySecurityHeaders(headers, host, publicOrigin, { isHtml = false, cacheStatic = false } = {}) {
  const socketHosts = [...new Set([host, ...(publicOrigin ? [new URL(publicOrigin).host] : [])])];
  const socketSources = socketHosts.flatMap(value => ['ws://' + value, 'wss://' + value]).join(' ');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Strict-Transport-Security', 'max-age=31536000');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Permissions-Policy', 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()');
  headers.set(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self'; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com https://cloudflareinsights.com " +
      socketSources +
      "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
  );
  if (isHtml) headers.set('Cache-Control', 'no-store');
  else if (cacheStatic) headers.set('Cache-Control', 'public, max-age=3600');
}
