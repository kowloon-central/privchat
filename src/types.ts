export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  CHAT_ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  SESSION_SECRET: string;
  MEDIA_SIGNING_SECRET: string;
  SESSION_TTL_DAYS: string;
  MEDIA_URL_TTL_SECONDS: string;
  MAX_IMAGE_BYTES: string;
}

export type ContactStatus = "pending" | "accepted" | "blocked";
export type ReceiptStatus = "delivered" | "read";

export interface UserRow {
  id: string;
  username: string;
  email: string | null;
  password_hash: string;
  password_salt: string;
  created_at: number;
}

export interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  device_name: string | null;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

export interface PublicUser {
  id: string;
  username: string;
}

export interface MessageDTO {
  id: string;
  conversationId: string;
  senderId: string;
  body: string | null;
  replyToId: string | null;
  editedAt: number | null;
  deletedForEveryone: boolean;
  createdAt: number;
  reactions: Array<{ userId: string; emoji: string }>;
  receipts: Array<{ userId: string; status: ReceiptStatus; updatedAt: number }>;
  media: Array<{
    id: string;
    contentType: string;
    sizeBytes: number;
    url: string;
  }>;
}

export type WsClientEvent =
  | { type: "typing"; conversationId: string; isTyping: boolean }
  | { type: "mark_delivered"; messageIds: string[] }
  | { type: "mark_read"; messageIds: string[] }
  | { type: "ping" };

export type WsServerEvent =
  | { type: "connected"; conversationId: string; userId: string }
  | { type: "message"; message: MessageDTO }
  | { type: "message_edited"; message: MessageDTO }
  | { type: "message_deleted"; messageId: string; forEveryone: boolean; userId?: string }
  | { type: "reaction"; messageId: string; userId: string; emoji: string; removed?: boolean }
  | { type: "typing"; userId: string; isTyping: boolean }
  | { type: "receipt"; messageId: string; userId: string; status: ReceiptStatus; updatedAt: number }
  | { type: "pong" }
  | { type: "error"; error: string };
