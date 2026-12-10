import { requireAuth } from "../auth";
import {
  getConversationForUser,
  isBlocked,
  loadMessageDTO,
  otherUserId,
  upsertReceipt,
} from "../db";
import type { Env } from "../types";
import { error, id, json, now, readJson } from "../utils";

async function broadcast(
  env: Env,
  conversationId: string,
  payload: unknown,
): Promise<void> {
  const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(conversationId));
  await stub.fetch("https://do/broadcast", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function notifyInbox(env: Env, userId: string, payload: unknown): Promise<void> {
  try {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(`inbox:${userId}`));
    await stub.fetch("https://do/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    // best effort
  }
}

export async function handleMessageRoutes(
  request: Request,
  env: Env,
  path: string,
  url: URL,
): Promise<Response | null> {
  if (path === "/api/messages" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson<{
      conversationId?: string;
      body?: string;
      replyToId?: string;
      mediaId?: string;
    }>(request);

    if (!body?.conversationId) return error("conversationId required");
    const text = body.body?.trim() || null;
    if (!text && !body.mediaId) return error("body or mediaId required");
    if (text && text.length > 8000) return error("message too long");

    const conv = await getConversationForUser(env, body.conversationId, auth.user.id);
    if (!conv) return error("conversation not found", 404);

    const peerId = otherUserId(conv, auth.user.id);
    if (await isBlocked(env, auth.user.id, peerId)) {
      return error("cannot message this user", 403);
    }

    if (body.replyToId) {
      const reply = await env.DB.prepare(
        `SELECT id FROM messages WHERE id = ? AND conversation_id = ?`,
      )
        .bind(body.replyToId, body.conversationId)
        .first();
      if (!reply) return error("reply target not found");
    }

    const messageId = id("msg");
    const t = now();
    await env.DB.prepare(
      `INSERT INTO messages (id, conversation_id, sender_id, body, reply_to_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(messageId, body.conversationId, auth.user.id, text, body.replyToId || null, t)
      .run();

    if (text) {
      try {
        await env.DB.prepare(
          `INSERT INTO messages_fts (message_id, conversation_id, body) VALUES (?, ?, ?)`,
        )
          .bind(messageId, body.conversationId, text)
          .run();
      } catch {
        // FTS optional
      }
    }

    if (body.mediaId) {
      const media = await env.DB.prepare(
        `SELECT id FROM media WHERE id = ? AND uploader_id = ? AND conversation_id = ? AND message_id IS NULL`,
      )
        .bind(body.mediaId, auth.user.id, body.conversationId)
        .first();
      if (!media) return error("media not found or already attached", 404);
      await env.DB.prepare(`UPDATE media SET message_id = ? WHERE id = ?`)
        .bind(messageId, body.mediaId)
        .run();
    }

    const dto = await loadMessageDTO(env, messageId, auth.user.id, url.origin);
    await broadcast(env, body.conversationId, { type: "message", message: dto });
    await notifyInbox(env, peerId, { type: "inbox", reason: "message", conversationId: body.conversationId });
    return json({ message: dto }, 201);
  }

  const editMatch = path.match(/^\/api\/messages\/([^/]+)$/);
  if (editMatch && request.method === "PATCH") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const messageId = editMatch[1];
    const body = await readJson<{ body?: string }>(request);
    if (!body?.body?.trim()) return error("body required");

    const msg = await env.DB.prepare(
      `SELECT * FROM messages WHERE id = ? AND sender_id = ? AND deleted_for_everyone = 0`,
    )
      .bind(messageId, auth.user.id)
      .first<{ id: string; conversation_id: string; body: string | null }>();
    if (!msg) return error("message not found", 404);

    const t = now();
    const newBody = body.body.trim();
    await env.DB.prepare(`UPDATE messages SET body = ?, edited_at = ? WHERE id = ?`)
      .bind(newBody, t, messageId)
      .run();
    try {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM messages_fts WHERE message_id = ?`).bind(messageId),
        env.DB.prepare(
          `INSERT INTO messages_fts (message_id, conversation_id, body) VALUES (?, ?, ?)`,
        ).bind(messageId, msg.conversation_id, newBody),
      ]);
    } catch {
      // ignore
    }

    const dto = await loadMessageDTO(env, messageId, auth.user.id, url.origin);
    await broadcast(env, msg.conversation_id, { type: "message_edited", message: dto });
    return json({ message: dto });
  }

  if (editMatch && request.method === "DELETE") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const messageId = editMatch[1];
    const msg = await env.DB.prepare(`SELECT * FROM messages WHERE id = ?`)
      .bind(messageId)
      .first<{ id: string; conversation_id: string; sender_id: string }>();
    if (!msg) return error("message not found", 404);

    const conv = await getConversationForUser(env, msg.conversation_id, auth.user.id);
    if (!conv) return error("forbidden", 403);

    if (msg.sender_id !== auth.user.id) {
      return error("you can only delete your own messages", 403);
    }

    const mediaRows = await env.DB.prepare(`SELECT id, r2_key FROM media WHERE message_id = ?`)
      .bind(messageId)
      .all<{ id: string; r2_key: string }>();
    await env.DB.prepare(
      `UPDATE messages SET deleted_for_everyone = 1, body = NULL WHERE id = ?`,
    )
      .bind(messageId)
      .run();
    for (const m of mediaRows.results || []) {
      await env.MEDIA.delete(m.r2_key);
      await env.DB.prepare(`DELETE FROM media WHERE id = ?`).bind(m.id).run();
    }
    try {
      await env.DB.prepare(`DELETE FROM messages_fts WHERE message_id = ?`).bind(messageId).run();
    } catch {
      // ignore
    }
    await broadcast(env, msg.conversation_id, {
      type: "message_deleted",
      messageId,
      forEveryone: true,
    });
    return json({ ok: true, scope: "everyone" });
  }

  const reactMatch = path.match(/^\/api\/messages\/([^/]+)\/reactions$/);
  if (reactMatch && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const messageId = reactMatch[1];
    const body = await readJson<{ emoji?: string; remove?: boolean }>(request);
    if (!body?.emoji) return error("emoji required");
    const emoji = body.emoji.slice(0, 16);

    const msg = await env.DB.prepare(`SELECT conversation_id FROM messages WHERE id = ?`)
      .bind(messageId)
      .first<{ conversation_id: string }>();
    if (!msg) return error("message not found", 404);
    const conv = await getConversationForUser(env, msg.conversation_id, auth.user.id);
    if (!conv) return error("forbidden", 403);

    if (body.remove) {
      await env.DB.prepare(
        `DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?`,
      )
        .bind(messageId, auth.user.id, emoji)
        .run();
      await broadcast(env, msg.conversation_id, {
        type: "reaction",
        messageId,
        userId: auth.user.id,
        emoji,
        removed: true,
      });
      return json({ ok: true, removed: true });
    }

    await env.DB.prepare(
      `INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(messageId, auth.user.id, emoji, now())
      .run();
    await broadcast(env, msg.conversation_id, {
      type: "reaction",
      messageId,
      userId: auth.user.id,
      emoji,
    });
    return json({ ok: true });
  }

  if (path === "/api/messages/receipts" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson<{
      messageIds?: string[];
      status?: "delivered" | "read";
    }>(request);
    if (!body?.messageIds?.length || !body.status) {
      return error("messageIds and status required");
    }
    if (body.status !== "delivered" && body.status !== "read") {
      return error("invalid status");
    }

    const updated = [];
    for (const messageId of body.messageIds.slice(0, 100)) {
      const msg = await env.DB.prepare(
        `SELECT id, conversation_id, sender_id FROM messages WHERE id = ?`,
      )
        .bind(messageId)
        .first<{ id: string; conversation_id: string; sender_id: string }>();
      if (!msg || msg.sender_id === auth.user.id) continue;
      const conv = await getConversationForUser(env, msg.conversation_id, auth.user.id);
      if (!conv) continue;

      const updatedAt = await upsertReceipt(env, messageId, auth.user.id, body.status);
      const event = {
        type: "receipt" as const,
        messageId,
        userId: auth.user.id,
        status: body.status,
        updatedAt,
      };
      await broadcast(env, msg.conversation_id, event);
      updated.push(event);
    }
    return json({ updated });
  }

  return null;
}
