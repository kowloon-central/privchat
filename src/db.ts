import type { Env, MessageDTO, ReceiptStatus } from "./types";
import { id, now, pairUserIds, signedMediaUrl } from "./utils";

export async function isBlocked(env: Env, a: string, b: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM contacts
     WHERE status = 'blocked'
       AND ((user_id = ? AND contact_user_id = ?) OR (user_id = ? AND contact_user_id = ?))
     LIMIT 1`,
  )
    .bind(a, b, b, a)
    .first();
  return !!row;
}

export async function areAcceptedContacts(env: Env, a: string, b: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM contacts
     WHERE status = 'accepted'
       AND ((user_id = ? AND contact_user_id = ?) OR (user_id = ? AND contact_user_id = ?))
     LIMIT 1`,
  )
    .bind(a, b, b, a)
    .first();
  return !!row;
}

export async function getOrCreateConversation(
  env: Env,
  userA: string,
  userB: string,
): Promise<string> {
  const [a, b] = pairUserIds(userA, userB);
  const existing = await env.DB.prepare(
    `SELECT id FROM conversations WHERE user_a_id = ? AND user_b_id = ?`,
  )
    .bind(a, b)
    .first<{ id: string }>();
  if (existing) return existing.id;

  const conversationId = id("conv");
  await env.DB.prepare(
    `INSERT INTO conversations (id, user_a_id, user_b_id, created_at) VALUES (?, ?, ?, ?)`,
  )
    .bind(conversationId, a, b, now())
    .run();
  return conversationId;
}

export async function getConversationForUser(
  env: Env,
  conversationId: string,
  userId: string,
): Promise<{ id: string; user_a_id: string; user_b_id: string } | null> {
  return env.DB.prepare(
    `SELECT id, user_a_id, user_b_id FROM conversations
     WHERE id = ? AND (user_a_id = ? OR user_b_id = ?)`,
  )
    .bind(conversationId, userId, userId)
    .first();
}

export function otherUserId(
  conv: { user_a_id: string; user_b_id: string },
  userId: string,
): string {
  return conv.user_a_id === userId ? conv.user_b_id : conv.user_a_id;
}

export async function loadMessageDTO(
  env: Env,
  messageId: string,
  viewerId: string,
  requestOrigin: string,
): Promise<MessageDTO | null> {
  const msg = await env.DB.prepare(
    `SELECT m.* FROM messages m
     WHERE m.id = ?
       AND NOT EXISTS (
         SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = ?
       )`,
  )
    .bind(messageId, viewerId)
    .first<{
      id: string;
      conversation_id: string;
      sender_id: string;
      body: string | null;
      reply_to_id: string | null;
      edited_at: number | null;
      deleted_for_everyone: number;
      created_at: number;
    }>();

  if (!msg) return null;

  const [reactions, receipts, mediaRows] = await Promise.all([
    env.DB.prepare(`SELECT user_id, emoji FROM reactions WHERE message_id = ?`)
      .bind(messageId)
      .all<{ user_id: string; emoji: string }>(),
    env.DB.prepare(`SELECT user_id, status, updated_at FROM message_receipts WHERE message_id = ?`)
      .bind(messageId)
      .all<{ user_id: string; status: ReceiptStatus; updated_at: number }>(),
    env.DB.prepare(
      `SELECT id, content_type, size_bytes FROM media WHERE message_id = ?`,
    )
      .bind(messageId)
      .all<{ id: string; content_type: string; size_bytes: number }>(),
  ]);

  const media = await Promise.all(
    (mediaRows.results || []).map(async (m) => ({
      id: m.id,
      contentType: m.content_type,
      sizeBytes: m.size_bytes,
      url: await signedMediaUrl(env, m.id, requestOrigin),
    })),
  );

  return {
    id: msg.id,
    conversationId: msg.conversation_id,
    senderId: msg.sender_id,
    body: msg.deleted_for_everyone ? null : msg.body,
    replyToId: msg.reply_to_id,
    editedAt: msg.edited_at,
    deletedForEveryone: !!msg.deleted_for_everyone,
    createdAt: msg.created_at,
    reactions: (reactions.results || []).map((r) => ({ userId: r.user_id, emoji: r.emoji })),
    receipts: (receipts.results || []).map((r) => ({
      userId: r.user_id,
      status: r.status,
      updatedAt: r.updated_at,
    })),
    media,
  };
}

export async function listMessages(
  env: Env,
  conversationId: string,
  viewerId: string,
  requestOrigin: string,
  opts: { before?: string; limit: number },
): Promise<MessageDTO[]> {
  let sql = `
    SELECT m.id FROM messages m
    WHERE m.conversation_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = ?
      )`;
  const binds: unknown[] = [conversationId, viewerId];

  if (opts.before) {
    const beforeMsg = await env.DB.prepare(
      `SELECT created_at, id FROM messages WHERE id = ? AND conversation_id = ?`,
    )
      .bind(opts.before, conversationId)
      .first<{ created_at: number; id: string }>();
    if (beforeMsg) {
      sql += ` AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))`;
      binds.push(beforeMsg.created_at, beforeMsg.created_at, beforeMsg.id);
    }
  }

  sql += ` ORDER BY m.created_at DESC, m.id DESC LIMIT ?`;
  binds.push(opts.limit);

  const rows = await env.DB.prepare(sql)
    .bind(...binds)
    .all<{ id: string }>();

  const messages: MessageDTO[] = [];
  for (const row of rows.results || []) {
    const dto = await loadMessageDTO(env, row.id, viewerId, requestOrigin);
    if (dto) messages.push(dto);
  }
  return messages.reverse();
}

export async function upsertReceipt(
  env: Env,
  messageId: string,
  userId: string,
  status: ReceiptStatus,
): Promise<number> {
  const t = now();
  const existing = await env.DB.prepare(
    `SELECT status FROM message_receipts WHERE message_id = ? AND user_id = ?`,
  )
    .bind(messageId, userId)
    .first<{ status: ReceiptStatus }>();

  if (existing?.status === "read") {
    return t;
  }
  if (existing?.status === "delivered" && status === "delivered") {
    return t;
  }

  await env.DB.prepare(
    `INSERT INTO message_receipts (message_id, user_id, status, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(message_id, user_id) DO UPDATE SET
       status = excluded.status,
       updated_at = excluded.updated_at`,
  )
    .bind(messageId, userId, status, t)
    .run();
  return t;
}
