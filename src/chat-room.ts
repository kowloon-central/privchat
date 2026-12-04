import { hashToken } from "./auth";
import { getConversationForUser, upsertReceipt } from "./db";
import type { Env, WsClientEvent, WsServerEvent } from "./types";

interface Attachment {
  userId: string;
  sessionId: string;
  conversationId: string;
}

export class ChatRoom implements DurableObject {
  private state: DurableObjectState;
  private env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/broadcast" && request.method === "POST") {
      const event = (await request.json()) as WsServerEvent;
      this.broadcast(event);
      return new Response("ok");
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    if (url.pathname === "/inbox") {
      const userId = url.searchParams.get("userId");
      if (!userId) return new Response("userId required", { status: 400 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.state.acceptWebSocket(server);
      server.serializeAttachment({
        userId,
        sessionId: "inbox",
        conversationId: "inbox",
      } satisfies Attachment);
      return new Response(null, { status: 101, webSocket: client });
    }

    const token = url.searchParams.get("token");
    const conversationId = url.searchParams.get("conversationId");
    if (!token || !conversationId) {
      return new Response("token and conversationId required", { status: 400 });
    }

    const tokenHash = await hashToken(token, this.env);
    const session = await this.env.DB.prepare(
      `SELECT s.id AS session_id, s.user_id, s.expires_at, u.username
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
      .bind(tokenHash)
      .first<{ session_id: string; user_id: string; expires_at: number; username: string }>();

    if (!session || session.expires_at < Date.now()) {
      return new Response("Unauthorized", { status: 401 });
    }

    const conv = await getConversationForUser(this.env, conversationId, session.user_id);
    if (!conv) {
      return new Response("Forbidden", { status: 403 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.state.acceptWebSocket(server);

    const attachment: Attachment = {
      userId: session.user_id,
      sessionId: session.session_id,
      conversationId,
    };
    server.serializeAttachment(attachment);

    server.send(
      JSON.stringify({
        type: "connected",
        conversationId,
        userId: session.user_id,
      } satisfies WsServerEvent),
    );

    const unread = await this.env.DB.prepare(
      `SELECT m.id FROM messages m
       WHERE m.conversation_id = ? AND m.sender_id != ?
         AND NOT EXISTS (
           SELECT 1 FROM message_receipts r
           WHERE r.message_id = m.id AND r.user_id = ? AND r.status IN ('delivered', 'read')
         )
       ORDER BY m.created_at DESC LIMIT 50`,
    )
      .bind(conversationId, session.user_id, session.user_id)
      .all<{ id: string }>();

    for (const row of unread.results || []) {
      const updatedAt = await upsertReceipt(this.env, row.id, session.user_id, "delivered");
      this.broadcast({
        type: "receipt",
        messageId: row.id,
        userId: session.user_id,
        status: "delivered",
        updatedAt,
      });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment | null;
    if (!attachment) return;

    let data: WsClientEvent;
    try {
      data = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      ws.send(JSON.stringify({ type: "error", error: "invalid json" } satisfies WsServerEvent));
      return;
    }

    if (data.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" } satisfies WsServerEvent));
      return;
    }

    if (data.type === "typing") {
      this.broadcast(
        { type: "typing", userId: attachment.userId, isTyping: !!data.isTyping },
        attachment.userId,
      );
      return;
    }

    if (data.type === "mark_delivered" || data.type === "mark_read") {
      const status = data.type === "mark_read" ? "read" : "delivered";
      const ids = data.messageIds || [];
      for (const messageId of ids.slice(0, 100)) {
        const msg = await this.env.DB.prepare(
          `SELECT id, sender_id, conversation_id FROM messages WHERE id = ? AND conversation_id = ?`,
        )
          .bind(messageId, attachment.conversationId)
          .first<{ id: string; sender_id: string; conversation_id: string }>();
        if (!msg || msg.sender_id === attachment.userId) continue;
        const updatedAt = await upsertReceipt(this.env, messageId, attachment.userId, status);
        this.broadcast({
          type: "receipt",
          messageId,
          userId: attachment.userId,
          status,
          updatedAt,
        });
      }
    }
  }

  async webSocketClose(): Promise<void> {
    // Hibernation API: no in-memory session list to clean
  }

  async webSocketError(): Promise<void> {
    // no-op
  }

  private broadcast(event: WsServerEvent, exceptUserId?: string): void {
    const raw = JSON.stringify(event);
    for (const ws of this.state.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as Attachment | null;
      if (!attachment) continue;
      if (exceptUserId && attachment.userId === exceptUserId) continue;
      if (
        event.type === "message_deleted" &&
        !event.forEveryone &&
        event.userId &&
        attachment.userId !== event.userId
      ) {
        continue;
      }
      try {
        ws.send(raw);
      } catch {
        // ignore broken socket
      }
    }
  }
}
