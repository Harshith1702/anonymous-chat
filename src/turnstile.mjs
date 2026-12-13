// Verify only room access, never individual chat messages.
export async function verifyTurnstile(token, secret, hostname, action, fetcher = fetch, budgetMs = 3000) {
  if (!secret || typeof token !== 'string' || !token || token.length > 2048) return false;
  try {
    const response = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token }),
      // The client may shorten the deadline after waiting for the widget, never extend it.
      signal: AbortSignal.timeout(Number.isSafeInteger(budgetMs) ? Math.max(1, Math.min(budgetMs, 3000)) : 3000),
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result.success === true && result.hostname === hostname && result.action === action;
  } catch { return false; }
}
