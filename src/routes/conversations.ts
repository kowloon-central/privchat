import { requireAuth } from "../auth";
import {
  getConversationForUser,
  getOrCreateConversation,
  listMessages,
  loadMessageDTO,
  otherUserId,
} from "../db";
import type { Env } from "../types";
import { avatarUrlFor, error, json, now, readJson } from "../utils";

async function unreadByConversation(env: Env, userId: string): Promise<Map<string, number>> {
  const rows = await env.DB.prepare(
    `SELECT m.conversation_id AS cid, COUNT(*) AS n
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE (c.user_a_id = ?1 OR c.user_b_id = ?1)
       AND m.sender_id != ?1
       AND m.deleted_for_everyone = 0
       AND NOT EXISTS (
         SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = ?1
       )
       AND NOT EXISTS (
         SELECT 1 FROM message_receipts r
         WHERE r.message_id = m.id AND r.user_id = ?1 AND r.status = 'read'
       )
     GROUP BY m.conversation_id`,
  )
    .bind(userId)
    .all<{ cid: string; n: number }>();
  return new Map((rows.results || []).map((r) => [r.cid, r.n]));
}

async function broadcastToRoom(env: Env, conversationId: string, payload: unknown): Promise<void> {
  const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(conversationId));
  await stub.fetch("https://do/broadcast", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function handleConversationRoutes(
  request: Request,
  env: Env,
  path: string,
  url: URL,
): Promise<Response | null> {
  if (path === "/api/conversations" && request.method === "GET") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;

    const rows = await env.DB.prepare(
      `SELECT c.id, c.user_a_id, c.user_b_id, c.created_at,
              (SELECT m.id FROM messages m
               WHERE m.conversation_id = c.id
                 AND NOT EXISTS (
                   SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = ?
                 )
               ORDER BY m.created_at DESC LIMIT 1) AS last_message_id
       FROM conversations c
       WHERE c.user_a_id = ? OR c.user_b_id = ?
       ORDER BY c.created_at DESC`,
    )
      .bind(auth.user.id, auth.user.id, auth.user.id)
      .all<{
        id: string;
        user_a_id: string;
        user_b_id: string;
        created_at: number;
        last_message_id: string | null;
      }>();

    const unread = await unreadByConversation(env, auth.user.id);
    const conversations = [];
    for (const row of rows.results || []) {
      const peerId = otherUserId(row, auth.user.id);
      const peerRow = await env.DB.prepare(
        `SELECT id, username, avatar_key, avatar_updated_at FROM users WHERE id = ?`,
      )
        .bind(peerId)
        .first<{
          id: string;
          username: string;
          avatar_key: string | null;
          avatar_updated_at: number | null;
        }>();
      const peer = peerRow
        ? {
            id: peerRow.id,
            username: peerRow.username,
            avatarUrl: await avatarUrlFor(env, peerRow),
          }
        : null;
      const lastMessage = row.last_message_id
        ? await loadMessageDTO(env, row.last_message_id, auth.user.id, url.origin)
        : null;
      conversations.push({
        id: row.id,
        peer,
        createdAt: row.created_at,
        lastMessage,
        unreadCount: unread.get(row.id) || 0,
      });
    }

    conversations.sort((a, b) => {
      const at = a.lastMessage?.createdAt || a.createdAt;
      const bt = b.lastMessage?.createdAt || b.createdAt;
      return bt - at;
    });

    return json({ conversations });
  }

  if (path === "/api/unread" && request.method === "GET") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const unread = await unreadByConversation(env, auth.user.id);
    let total = 0;
    for (const n of unread.values()) total += n;
    return json({ total, conversations: Object.fromEntries(unread) });
  }

  const readMatch = path.match(/^\/api\/conversations\/([^/]+)\/read$/);
  if (readMatch && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const conversationId = readMatch[1];
    const conv = await getConversationForUser(env, conversationId, auth.user.id);
    if (!conv) return error("conversation not found", 404);

    const pending = await env.DB.prepare(
      `SELECT m.id FROM messages m
       WHERE m.conversation_id = ? AND m.sender_id != ?
         AND NOT EXISTS (
           SELECT 1 FROM message_receipts r
           WHERE r.message_id = m.id AND r.user_id = ? AND r.status = 'read'
         )
       ORDER BY m.created_at DESC LIMIT 200`,
    )
      .bind(conversationId, auth.user.id, auth.user.id)
      .all<{ id: string }>();

    const t = now();
    const ids = (pending.results || []).map((r) => r.id);
    for (let i = 0; i < ids.length; i += 50) {
      await env.DB.batch(
        ids.slice(i, i + 50).map((mid) =>
          env.DB.prepare(
            `INSERT INTO message_receipts (message_id, user_id, status, updated_at)
             VALUES (?, ?, 'read', ?)
             ON CONFLICT(message_id, user_id) DO UPDATE SET status = 'read', updated_at = excluded.updated_at`,
          ).bind(mid, auth.user.id, t),
        ),
      );
    }
    for (const mid of ids.slice(0, 50)) {
      await broadcastToRoom(env, conversationId, {
        type: "receipt",
        messageId: mid,
        userId: auth.user.id,
        status: "read",
        updatedAt: t,
      });
    }
    return json({ ok: true, marked: ids.length });
  }

  if (path === "/api/conversations" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson<{ userId?: string }>(request);
    if (!body?.userId) return error("userId required");

    const accepted = await env.DB.prepare(
      `SELECT 1 AS ok FROM contacts
       WHERE status = 'accepted'
         AND ((user_id = ? AND contact_user_id = ?) OR (user_id = ? AND contact_user_id = ?))
       LIMIT 1`,
    )
      .bind(auth.user.id, body.userId, body.userId, auth.user.id)
      .first();
    if (!accepted) return error("must be accepted contacts first", 403);

    const conversationId = await getOrCreateConversation(env, auth.user.id, body.userId);
    return json({ conversationId });
  }

  const messagesMatch = path.match(/^\/api\/conversations\/([^/]+)\/messages$/);
  if (messagesMatch && request.method === "GET") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const conversationId = messagesMatch[1];
    const conv = await getConversationForUser(env, conversationId, auth.user.id);
    if (!conv) return error("conversation not found", 404);

    const before = url.searchParams.get("before") || undefined;
    const limit = Math.min(Number(url.searchParams.get("limit") || "50"), 100);
    const messages = await listMessages(env, conversationId, auth.user.id, url.origin, {
      before,
      limit,
    });
    return json({ messages, hasMore: messages.length === limit });
  }

  const searchMatch = path.match(/^\/api\/conversations\/([^/]+)\/search$/);
  if (searchMatch && request.method === "GET") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const conversationId = searchMatch[1];
    const conv = await getConversationForUser(env, conversationId, auth.user.id);
    if (!conv) return error("conversation not found", 404);

    const q = (url.searchParams.get("q") || "").trim();
    if (q.length < 1) return error("q required");

    // Prefer FTS; fall back to LIKE if FTS empty / unavailable
    let ids: string[] = [];
    try {
      const fts = await env.DB.prepare(
        `SELECT message_id AS id FROM messages_fts
         WHERE messages_fts MATCH ? AND conversation_id = ?
         LIMIT 50`,
      )
        .bind(`"${q.replace(/"/g, "")}"`, conversationId)
        .all<{ id: string }>();
      ids = (fts.results || []).map((r) => r.id);
    } catch {
      ids = [];
    }

    if (ids.length === 0) {
      const like = await env.DB.prepare(
        `SELECT id FROM messages
         WHERE conversation_id = ? AND deleted_for_everyone = 0 AND body LIKE ?
           AND NOT EXISTS (
             SELECT 1 FROM message_hides h WHERE h.message_id = messages.id AND h.user_id = ?
           )
         ORDER BY created_at DESC
         LIMIT 50`,
      )
        .bind(conversationId, `%${q}%`, auth.user.id)
        .all<{ id: string }>();
      ids = (like.results || []).map((r) => r.id);
    }

    const messages = [];
    for (const mid of ids) {
      const dto = await loadMessageDTO(env, mid, auth.user.id, url.origin);
      if (dto) messages.push(dto);
    }
    return json({ messages });
  }

  return null;
}
