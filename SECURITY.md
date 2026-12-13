# Security and privacy

Open Chat offers temporary public and password-protected private rooms. Searchable room names, hosts, usernames, membership counts, timing, and network addresses are metadata, not confidential content. Rooms default to private. Only an explicit public choice allows password-free admission. Both modes reject plaintext messages.

## Message protection

The browser generates a fresh 32-byte random room salt. For private rooms, Web Crypto derives a 256-bit root from the shared password using PBKDF2-HMAC-SHA256 with 600,000 iterations. HKDF-SHA256 with distinct context labels derives a non-exportable AES-256-GCM message key and a separate 256-bit join verifier. Only the salt and join verifier are sent to the server. The verifier does not directly reveal the message key; it acts as a bearer credential for membership and must never be returned in room listings or logs.

In public rooms the server generates a random 256-bit key, retains it on the host connection for hibernation, and sends it only in the joining member’s admission frame. Anyone can join and the server can decrypt public messages. Lobby listings and preflight responses exclude the key. The key lasts for the room’s lifetime. Each message uses a fresh random 96-bit IV and a 128-bit authentication tag. Authenticated context binds the ciphertext to the room ID, sending socket ID, and client message ID. The relay accepts only bounded encrypted envelopes and derives the sender and destination from authenticated socket membership, rather than trusting a supplied destination. Recipient browsers decrypt and verify messages. No room message history is retained by the application server or replayed to new members.

Password derivation happens when creating/joining a room; outgoing messages still render immediately. Delivery confirmation happens in the background. Retries reuse the same envelope/ID and the server suppresses recent duplicate IDs.

## Retention

Chat messages and private message keys are not written to a database, disk transcript, history, or export. Socket/network buffers may transiently contain ciphertext. Cloudflare WebSocket hibernation attachments retain active room metadata, salt, private join verifier or public room key, and membership so rooms can resume after hibernation; these are cleared as the room and connections end. Typing state and recent message IDs are held in memory.

The separate SiteMetrics Durable Object persists a total and one-way hashes of random visitor-cookie identifiers for the all-time browser counter. These analytics records are not linked to rooms, names, IP addresses, passwords, keys, or messages. The first-party HttpOnly, Secure, SameSite=Strict cookie is renewed for one year. These counters are estimates and can increase after cookie clearing or when another browser is used. Infrastructure operators may retain their own security or service records under their policies.

Browsers retain up to 300 rendered messages in memory. Pending plaintext is kept only for delivery/retry; its application references are cleared after confirmation or session cleanup. Passwords remain in the open form for correction and retry, and are hidden and cleared on successful access, dialog closure, or session cleanup. Private room creation requires a password of at least 6 characters; passwords are never trimmed or silently normalized. Message DOM, drafts, outgoing queues, and room-key references are cleared on leaving, host closure, disconnect, and page exit. Returning through the browser back/forward cache reloads a fresh session. HTML uses Cache-Control: no-store; public code/style assets can be cached. Only the theme preference is written to localStorage; the separate visitor cookie is described above. JavaScript cannot guarantee physical erasure of garbage-collected memory, browser crash dumps, swap, extensions, password-manager data, or forensic artifacts.

## Limits

- Anyone knowing the room password can join while space is available, and room members can copy, screenshot, record, or deliberately save plaintext. This cannot be prevented by a website.
- Six characters is the minimum the browser accepts. Prefer a longer, unique passphrase for a private room. A weak password may be guessed offline from a captured verifier/ciphertext. The join verifier is not a password-authenticated key exchange.
- This shared-password design has no forward secrecy or individual identity verification. Someone who later obtains the password and recorded ciphertext may decrypt it. Removing a socket does not make that person forget the password or previously seen messages. Close the room and create a new one with a new password when access must change.
- For private rooms the server normally sees encrypted content only. However, the website operator controls the delivered JavaScript; a malicious/compromised deployment or device could steal passwords or plaintext. This implementation does not claim protection from a malicious code supplier, and is not an audited Signal/WhatsApp protocol implementation.
- Hosting/network operators may retain connection metadata or ciphertext independently of this application's code. No blanket promise about third-party retention is made.
- Serve production over HTTPS. The local Node implementation requires a single process and loses rooms on restart. The production Durable Object can hibernate and resume active socket metadata; it does not save message history.

## Verification

`npm test` covers private verifier checks, public admission, outsider/cross-room isolation, plaintext rejection, no history replay, authenticated-decryption failures, deduplication, and no-store HTML. `npm run test:ui` covers search/password entry, encrypted browser payloads, session cleanup, no chat storage, delayed delivery, retry, and responsive themes.

This project has not received an independent cryptographic security audit. Report vulnerabilities privately to harshaharshith31@gmail.com with reproduction steps; do not include real chat content or passwords.

## Implementation references

- Web Crypto: https://www.w3.org/TR/webcrypto/
- Browser key derivation: https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/deriveKey
- PBKDF2 work factor: https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html

## Audit follow-up: access boundaries and session cleanup

The follow-up project review added explicit origin checks to HTTP and WebSocket `/ws` upgrades. A request with a browser Origin must use the same host or an explicitly configured ALLOWED_ORIGINS entry. Missing-Origin native clients remain possible and must still authenticate with the room verifier; Origin is not a replacement for room authentication. Opaque/malformed origins are rejected. Connection event volume, room-list refreshes, and typing broadcasts are bounded per connection. Excess snapshot requests are coalesced without removing lobby membership, so returning users still receive updates. This does not replace hosting-level connection limits or protection against distributed denial of service.

In the Cloudflare Workers + Durable Objects architecture, the `ChatCoordinator` Durable Object uses WebSocket hibernation and stores only transient room metadata, salt, and either a private join verifier or a public room key in per-socket attachments. The attachments exclude passwords, private keys, and chat messages. Custom reverse-proxy frontends can configure `ALLOWED_ORIGINS` (defaulting to `https://chat.harshithp.me` in `wrangler.jsonc`).

The frontend uses an external theme initializer so a restrictive Content Security Policy can reject arbitrary inline/eval scripts, framing, object embedding, and fallback form submissions. Only frontend assets are exposed by the Worker/Express static root; server files, environment files, and Git metadata are outside it. HTTPS clients receive HSTS. WebSocket upgrade responses and HTML use `no-store`.

Leaving now clears local content and key references before waiting for a server acknowledgement. Clear-chat advances a display generation so queued decryption cannot restore cleared content; sender echoes do not recreate removed outgoing messages. Room titles and member details are cleared on exit. Create/join operations cannot overlap while an access request is pending; an expired pending access request resets the connection so a late response cannot install the wrong room key.

Regression tests cover these boundaries, rejected malformed/oversized packets, continued service after rejected/flooding clients, hostile labels, browser script injection, delayed delivery/exit/decryption, and cancelled room access. A credential-pattern scan of the current tracked files found no matching embedded private keys or provider tokens. Such scans are pattern-limited and do not establish that every secret or personal detail is absent. Application chat history is not persisted or committed to this repository.

## Access verification and loading

Turnstile starts when a create or join dialog opens. Its action-specific token stays in memory until first use, dialog close or four minutes after issuance. A rate-limited, read-only preflight validates room details and any private room credentials without consuming the token or granting membership. The final operation repeats validation and requires a server-verified token with the expected hostname and action. Missing secrets and verification failures deny admission.

The browser waits for a pending widget only until 2.5 seconds after submit. A late challenge can complete in the open dialog but requires a new submission. The Worker caps Siteverify at three seconds, reduced by the client's reported widget wait. Clients cannot extend this limit. The separate room response timeout is 12 seconds. No challenge is required for individual messages.

Per-connection limits and Turnstile do not replace infrastructure-level connection, distributed guessing, or denial-of-service protections. This shared-password design is not a PAKE and has not received an independent cryptographic audit.

## Security review follow-up

- **Online password guessing.** Each private room's Durable Object now counts wrong passwords across all connections (20 per 5 minutes, stored so it survives hibernation). While the limit is hit, every join attempt gets the same "too many incorrect passwords" answer, correct or not, so the lock is not a guessing oracle. Trade-off: someone who spams wrong passwords can temporarily stop new people joining that room; existing members are unaffected.
- **Preflight cost amplification.** `check-join-room` now requires a 2–30 character room ID that the directory already lists, so random names cannot instantiate a Durable Object each.
- **Turnstile fails closed.** Enforcement no longer depends on `TURNSTILE_SITE_KEY` being non-empty. Only an explicit `TURNSTILE_DISABLED=true` (set in the `test` environment of `wrangler.jsonc`) skips it.
- **Identity spoofing.** Room names, host names and usernames reject control characters, bidi overrides, zero-width and filler characters. Name-uniqueness compares an NFKC, case-folded form with format characters and whitespace removed, so look-alike duplicates are refused. Names also cannot mix Latin letters with Cyrillic or Greek ones, and common lookalike Cyrillic/Greek letters are folded to Latin for the duplicate check, so "сор" (Cyrillic) cannot sit beside "cop". Lookalikes outside that small table are not detected.
- **Visitor counter abuse.** New visitor records are capped at 300 per minute, bounding storage growth from scripted cookie-less requests while staying far above real traffic.
- **Headers.** Added `Cross-Origin-Opener-Policy: same-origin` and a restrictive `Permissions-Policy`.
- **Robustness.** Non-string room names or malformed preflight bodies no longer throw inside the Durable Objects.
- **Edge rate limit.** The Worker limits each address to 60 WebSocket upgrades and 30 visitor calls per minute using in-memory counters (never stored or logged). This is per Worker isolate, so it slows one noisy client but does not replace Cloudflare WAF rules.
- **Local server.** `rtrpServer.js` now binds `127.0.0.1` unless `HOST` is set or it runs on Render.

Recommended at the Cloudflare level (not in this code): WAF rate-limiting rules on `/ws` and `/api/visitors`, which work across isolates.
