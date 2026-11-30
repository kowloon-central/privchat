# Privchat

WhatsApp-style **1:1 chat MVP** on Cloudflare:

- **Workers** + TypeScript API
- **D1** for users, sessions, contacts, messages, receipts, reactions
- **Durable Objects** + WebSockets for realtime (one DO per conversation)
- **R2** for images with HMAC time-limited URLs
- Simple static frontend (`public/`)

No groups, voice, E2E encryption, or push notifications.

## Features

- Register / login (username + password; optional email)
- Multi-device sessions stored in D1
- Search users, contact request / accept, block / unblock
- 1:1 text chat: send, edit, delete for me / everyone, reply, emoji reactions
- Sent / delivered / read receipts (multi-device: any device can advance status)
- Typing indicators, in-conversation search, history pagination
- Image upload (jpeg/png/webp/gif, default max 5 MB)

## Project layout

```
migrations/0001_init.sql   D1 schema
src/index.ts               Worker entry (HTTP + WS routing)
src/chat-room.ts           Conversation Durable Object
src/routes/*               REST handlers
public/                    Frontend
wrangler.toml              Cloudflare bindings
```

## Prerequisites

- Node 20+
- Cloudflare account
- `wrangler` (installed as a devDependency)

## One-time Cloudflare setup

```bash
npm install

# Create D1 database
npx wrangler d1 create privchat
# Copy the database_id into wrangler.toml (replace local-dev-placeholder)

# Create R2 bucket
npx wrangler r2 bucket create privchat-media

# Secrets (required in production; local can use .dev.vars)
npx wrangler secret put SESSION_SECRET
npx wrangler secret put MEDIA_SIGNING_SECRET
```

Local secrets file (gitignored):

```bash
cp .dev.vars.example .dev.vars
# edit SESSION_SECRET / MEDIA_SIGNING_SECRET
```

## D1 migrations

Local:

```bash
npx wrangler d1 migrations apply privchat --local
```

Remote (production):

```bash
npx wrangler d1 migrations apply privchat --remote
```

## Local development

```bash
npm install
npx wrangler d1 migrations apply privchat --local
npm run dev
```

Open the URL Wrangler prints (usually `http://127.0.0.1:8787`).

Tips:

1. Register two users in separate browsers / profiles.
2. Search by username → Add → Accept on the other account.
3. Open the chat and send text / images; use right-click on a bubble for reply / react / edit / delete.

## Deploy

```bash
npx wrangler d1 migrations apply privchat --remote
npm run deploy
```

After deploy, set secrets if you have not already, and confirm the Worker URL serves `/` (frontend) and `/api/health`.

## API overview

| Method | Path | Notes |
|--------|------|-------|
| POST | `/api/auth/register` | `{ username, password, email?, deviceName? }` |
| POST | `/api/auth/login` | `{ username\|email, password, deviceName? }` |
| POST | `/api/auth/logout` | |
| GET | `/api/auth/me` | user + sessions |
| POST | `/api/auth/password` | `{ currentPassword, newPassword }` (auth) |
| GET | `/api/admin/stats` | admin only (`ADMIN_USERNAMES`); users, D1 size, bandwidth |
| GET | `/api/users/search?q=` | |
| GET/POST | `/api/contacts`, `/request`, `/accept`, `/block`, `/unblock` | |
| GET/POST | `/api/conversations` | list / open 1:1 |
| GET | `/api/conversations/:id/messages?before=&limit=` | |
| GET | `/api/conversations/:id/search?q=` | |
| POST | `/api/messages` | send |
| PATCH/DELETE | `/api/messages/:id` | edit / delete (`?scope=me\|everyone`) |
| POST | `/api/messages/:id/reactions` | `{ emoji, remove? }` |
| POST | `/api/messages/receipts` | `{ messageIds, status }` |
| POST | `/api/media/upload` | multipart `file` + `conversationId` |
| GET | `/api/media/:id/content?exp=&sig=` | signed content |
| WS | `/ws?conversationId=&token=` | realtime |

Auth: `Authorization: Bearer <token>` or `privchat_session` cookie.

## Schema summary

- `users`, `sessions` — auth + multi-device
- `contacts` — pending / accepted / blocked
- `conversations` — ordered user pair (`user_a_id` < `user_b_id`)
- `messages`, `message_hides`, `messages_fts`
- `reactions`, `message_receipts` (delivered / read)
- `media` — R2 key + metadata

## Architecture notes

- REST writes persist to **D1**, then POST a broadcast into the conversation **Durable Object**, which fans out over WebSockets.
- Media is stored in **R2**; the Worker issues HMAC-signed, expiry-bound URLs (default 5 minutes).
- Passwords use PBKDF2-SHA256 (100k iterations) via Web Crypto.

## Gaps / non-goals (MVP)

- No groups, calls, push, or E2EE
- No message retention policies / admin tools
- FTS depends on D1 FTS5; UI falls back to `LIKE` if needed
- Production should rotate strong `SESSION_SECRET` / `MEDIA_SIGNING_SECRET`
