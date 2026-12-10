// Verify only room access, never individual chat messages.
export async function verifyTurnstile(token, secret, hostname, action, fetcher = fetch) {
  if (!secret || typeof token !== 'string' || !token || token.length > 2048) return false;
  try {
    const response = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result.success === true && result.hostname === hostname && result.action === action;
  } catch { return false; }
}
