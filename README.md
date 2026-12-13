# Open Chat - Real-Time Room-Based Chat Application

A temporary group chat built with **Cloudflare Workers**, **Durable Objects**, and **native WebSockets** (with a local **Node.js** server). Find a room by name. Public rooms are open to everyone. Private rooms require a shared password. Messages are encrypted in members' browsers, with consistent light and dark themes on mobile, tablet, and desktop.

---

## Table of Contents
- [Features](#features)
- [Tech Stack](#tech-stack)
- [Project Structure](#project-structure)
- [System Architecture](#system-architecture)
- [How to Run Locally](#how-to-run-locally)
- [Live Demo](#live-demo)
- [Learning Outcomes](#learning-outcomes)
- [Security Considerations](#security-considerations)
- [Future Enhancements](#future-enhancements)
- [Contributing](#contributing)
- [License](#license)
- [Support](#support)

---

## Features

### Room-Based Chat System
- Create custom chat rooms with unique names
- Browse all available rooms before joining
- Switch rooms without reloading the page
- Rooms last for the host’s active session
- Rooms are automatically deleted when the last user leaves or when the room creator exits

### Public and private rooms
- When you leave, your tab clears the conversation. When the host leaves, the room closes for everyone. People who join later see only new messages.
- Private rooms (the default) require a shared password of 6–128 characters
- Room names and hosts are discoverable; message content is encrypted
- Private room passwords and message keys stay in members' browsers
- Public rooms need no password. The server issues their key to each admitted member and can read public messages.
- The server relays messages without saving transcripts or replaying them to newcomers

### Room Management
- Room creator becomes the owner with special privileges
- Owner name displayed in room listings
- Set maximum user limits per room (2-100 users)
- Visual occupancy indicators (e.g., `3 / 10`)
- The lobby lists up to 50 rooms at a time and supports name search

### User Experience
- Unique usernames required within each room
- Real-time typing indicators ("User is typing...")
- Live user count updates
- Public and private room indicators
- Available slots visualization
- Instant join/leave notifications

### UI
- Dark and light themes: follows your system setting by default, toggle to switch, choice saved in your browser
- Fully responsive design (mobile, tablet, desktop)
- Keyboard-accessible dialogs and inline error feedback
- Connection status and reconnection feedback
- A scrolling conversation with the latest 300 messages retained on screen
- Clear visual hierarchy

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| **Frontend** | HTML5, CSS3, Vanilla JavaScript |
| **Edge Runtime** | Cloudflare Workers + Durable Objects |
| **Local Server** | Node.js, Express.js |
| **Real-time** | Native WebSockets (`wss://.../ws`) |
| **Deployment** | Cloudflare Workers (`chat.harshithp.me`) |

---

## Project Structure
```
anonymous-chat/
│
├── src/                       # Shared engine & Cloudflare Worker
│   ├── chat-engine.mjs        # Room, rate-limit, and relay engine
│   ├── http-security.mjs      # Origin, host, and CSP header checks
│   └── worker.mjs             # Cloudflare Worker + ChatCoordinator DO
│
├── uiLayer/                   # Frontend static assets
│   ├── homeView.html          # Main chat interface
│   ├── design.css             # Shared theme tokens and responsive layout
│   ├── ws-client.js           # Native WebSocket client wrapper
│   ├── realtime.js            # Client-side chat & room logic
│   ├── room-crypto.js         # Client-side PBKDF2/HKDF + AES-GCM helpers
│   └── theme.js               # Theme preference initializer
│
├── tests/                     # Server integration and Playwright UI tests
│   ├── server.test.js
│   └── chat.spec.js
│
├── rtrpServer.js              # Local Node.js + Express + ws server
├── wrangler.jsonc             # Cloudflare Workers + Durable Objects config
├── playwright.config.js       # Browser test configuration
├── package.json               # Dependencies & scripts
├── package-lock.json
├── DESIGN.md
├── SECURITY.md
└── README.md
```

---

## System Architecture
```
┌─────────────┐          HTTP/WebSocket          ┌──────────────────────────┐
│   Browser   │ ◄──────────────────────────────► │ Cloudflare Worker + DO   │
│  (Client)   │                                  │ (or local Node.js server)│
└─────────────┘                                  └──────────────────────────┘
      │                                                 │
      │  1. HTTP GET (/)                                │
      │────────────────────────────────────────────────►│
      │                                                 │
      │  2. Upgrade WebSocket (/ws)                     │
      │◄ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ►│
      │                                                 │
      │  3. Create/Join Room                            │
      │────────────────────────────────────────────────►│
      │                                                 │
      │  4. Real-time Encrypted Messages & Updates      │
      │◄────────────────────────────────────────────────│
```

**Key Components:**
- **Client (`uiLayer/`)**: Encrypts/decrypts in browser, sends messages, joins rooms, displays UI
- **Cloudflare Worker (`src/worker.mjs`)**: Serves static assets with CSP/security headers and upgrades `/ws` to `ChatCoordinator`
- **Durable Object / Node Server**: Runs the shared `ChatEngine` (`src/chat-engine.mjs`) for room membership and ephemeral ciphertext relay

---

## How to Run Locally

### Prerequisites
- Node.js (v20 or higher)
- npm (Node Package Manager)

### Installation Steps

1. **Clone the repository:**
```bash
git clone https://github.com/Harshith1702/anonymous-chat.git
```

2. **Navigate to project directory:**
```bash
cd anonymous-chat
```

3. **Install dependencies:**
```bash
npm install
```

4. **Start locally (Node.js) or with the Cloudflare Workers runtime:**
```bash
npm start       # Node.js server on http://localhost:4000
npm run dev:cf  # Cloudflare Worker + Durable Object via Wrangler
```

5. **Deploy to Cloudflare (`chat.harshithp.me`):**
```bash
npx wrangler login
npx wrangler secret put TURNSTILE_SECRET_KEY
npm run deploy
```

The UI and `/ws` endpoint are served from the same origin. For a UI hosted on another origin, set `ALLOWED_ORIGINS` to a comma-separated list of allowed origins, e.g. `ALLOWED_ORIGINS=https://chat.harshithp.me`. Rooms exist only while active sockets remain connected.

Production room creation and joining require Cloudflare Turnstile tokens validated by the Worker against the configured hostname and action. Set `TURNSTILE_SITE_KEY` and `TURNSTILE_HOSTNAME` in `wrangler.jsonc`; keep the secret in Cloudflare Worker secrets. A missing secret fails closed. Tokens are never required for individual messages. Local Node development and the isolated `test` Worker environment intentionally omit Turnstile; never deploy the test environment as production.

Opening a create or join form starts Turnstile in the background. The widget appears when Cloudflare needs interaction. On submit, the browser derives private room credentials locally and performs a rate-limited, read-only preflight. Invalid details leave the token available for a correction. Only the final create or join request sends it and rechecks the current room state. Plaintext passwords never leave the browser.

If the widget is still pending 2.5 seconds after submission, the form unlocks once preflight finishes. You can finish the check and submit again or retry a stalled load. A late result never enters a room automatically. The Worker gives Siteverify the remaining portion of a three-second verification budget. Network connections, room checks and human interaction can take additional time.

Private room creation requires a password of at least 6 characters. Passwords can be revealed locally and are hidden and cleared when the dialog closes. Joining uses the salt from the selected lobby entry. Both preflight and admission check this salt against the current room so a recreated room reports changed encryption settings. Case and spaces remain significant. Passwords are never trimmed or silently changed.

The public site includes `/privacy`, a real HTTP 404 page, canonical and Open Graph metadata, a 1200×630 social image, favicon assets, `robots.txt`, and `sitemap.xml`. Room names, users, and conversations are never inserted into page metadata or the sitemap. The privacy page describes infrastructure processing separately from encrypted message content. Web Analytics configuration is documented there when enabled.

Run `node scripts/render-share-card.cjs` to regenerate the social image from the lobby artwork. The script uses Playwright Chromium. When the image changes, update its version in the Open Graph and X tags on all three pages.

Set `TEST_BROWSER` to `chromium`, `firefox`, or `webkit` to run the UI suite with a different engine. The mobile tests replay viewport changes for keyboard opening, panning, dismissal, and zoom. A physical phone is still needed to check its native keyboard behavior.

The header shows live connected chat tabs and an approximate all-time browser count from the counter's launch. A first-party HttpOnly cookie holds a random visitor identifier, renewed for one year. A separate `SiteMetrics` Durable Object persists only identifier hashes and the aggregate total, independently of chat rooms. It receives no IP addresses, room data, or message data. Cookie clearing, expiry, and different browsers can increase this estimate. Local Node metrics reset on restart; production totals survive deployments. External Web Analytics remains optional and separate from this first-party counter.

### Validation and performance

Run `npm test` for server integration checks, `npm run test:ui` for the Playwright browser suite on Node, and `TEST_WORKER=1 npm run test:ui` to run the Playwright suite against `wrangler dev` (Microsoft Edge must be installed, or change the browser channel in `playwright.config.js`). The browser suite covers both themes at 320, 390, and 1440 pixels, public and private rooms, messages, reconnecting, and bounded message rendering.

Room membership changes send one room summary to lobby subscribers instead of broadcasting all rooms and user lists to every connection. Private passwords and keys stay in browsers. The server keeps temporary room metadata and either a private join verifier or a public room key. Typing events are sent only when typing state changes. Room cards are reused. Your messages render immediately and clear the composer without waiting for a network round trip; encryption and delivery confirmation happen in the background. Failed messages retain a retry action, and message IDs prevent duplicate delivery on retries. Incoming messages are decrypted in order and batched per animation frame; the screen retains at most 300 messages. Static CSS and JavaScript support conditional caching for an hour; HTML uses no-store.

Private room password derivation uses PBKDF2-SHA256 with 600,000 iterations once when creating/joining a room; HKDF separates the message key from the join verifier. Messages use AES-256-GCM through Web Crypto. Join time includes this intentional password-guessing cost; sending remains responsive. HTTPS or localhost and a current browser are required. Hosting cold starts, network latency, and deployment capacity require separate measurement.

---

## Live Demo

**[https://chat.harshithp.me](https://chat.harshithp.me)** *(configured for Cloudflare Workers + Durable Objects)*

---

## Learning Outcomes

This project demonstrates proficiency in:

- **WebSocket Communication** - Bidirectional real-time data transfer
- **Edge State & Hibernation** - Cloudflare Workers + Durable Objects coordination
- **State Management** - Client-side and server-side synchronization
- **Responsive Design** - Mobile-first CSS approach
- **Room-Based Architecture** - Multi-room chat system design
- **Security Fundamentals** - Password validation, input sanitization
- **Cloud Deployment** - Deployed on Cloudflare Workers & Durable Objects (`chat.harshithp.me`)
- **Git Workflow** - Version control and collaboration

---

## Security Considerations

- Browser-side encryption and server-side join-verifier validation
- Basic input validation to prevent malformed data
- Controlled room limits to avoid server overload
- No persistent chat transcripts
- Native WebSocket `/ws` origin and host checks (`ALLOWED_ORIGINS`)

Messages, drafts, queues, and room-key references are cleared on leaving, disconnect, host closure, and page exit. The browser stores a theme preference and a visitor cookie. Active room metadata can survive Worker hibernation. The visitor counter stores a separate hash of the cookie identifier.

Room members can still copy, screenshot, or record what they read. Weak passwords can be guessed; this shared-password design has no forward secrecy or individual identity verification. A malicious deployment can change the browser code. Read [SECURITY.md](SECURITY.md) for the protocol, retention details, and threat-model limits. This is not an independently audited Signal/WhatsApp protocol implementation.

---

## Future Enhancements

- **Private Direct Messaging**: One-to-one conversations using `socket.to(targetSocketId).emit()`. Leverages existing Socket.IO infrastructure
- **Message Reactions & Emojis**: Per-message emoji reactions stored in room state and broadcast on interaction
- **File and Image Sharing**: Base64 encoding for small files over WebSockets, or chunked upload
- **Room Moderation Tools**: Owner can kick users, set message rate limits, and transfer ownership
- **Enhanced Room Discovery**: Search filters, sorting by activity, and room categories
- **Multi-Shard Rooms**: Route individual rooms to per-room Durable Objects while keeping lobby summaries coordinated

> **Design note**: Chat requires no account. Disconnecting clears your local chat session. The theme, visitor counter and temporary abuse-prevention records have separate lifetimes.

---

## Contributing

Contributions are welcome! Please follow these steps:

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/AmazingFeature`)
3. Commit changes (`git commit -m 'Add AmazingFeature'`)
4. Push to branch (`git push origin feature/AmazingFeature`)
5. Open a Pull Request

---

## Academic Note

This project is shared publicly for **educational and demonstration purposes**.

**Academic Integrity Guidelines:**
- Cloning for learning and reference is encouraged
- Fork and modify for personal projects
- Direct submission as academic work may violate institutional policies
- Always cite sources and give proper attribution

---

## Author

**Padakanti Harshith**  
B.Tech Computer Science and Engineering  
GitHub: [@Harshith1702](https://github.com/Harshith1702)

---

## License

This project is licensed under the **MIT License**. See the [LICENSE](LICENSE) file for details.

---

## Acknowledgments

- Cloudflare Workers & Durable Objects documentation
- Open-source contributors and testers

---

## Support

Found a bug? Have suggestions?
- [Report Issues](https://github.com/Harshith1702/anonymous-chat/issues)
- [Feature Requests](https://github.com/Harshith1702/anonymous-chat/issues/new)
- Star this repo if you found it helpful!

---

<div align="center">

**Built by Harshith**

[![GitHub Stars](https://img.shields.io/github/stars/Harshith1702/anonymous-chat?style=social)](https://github.com/Harshith1702/anonymous-chat)
[![GitHub Forks](https://img.shields.io/github/forks/Harshith1702/anonymous-chat?style=social)](https://github.com/Harshith1702/anonymous-chat/fork)

</div>
