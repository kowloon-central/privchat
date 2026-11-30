import { requireAuth } from "../auth";
import { getConversationForUser } from "../db";
import type { Env } from "../types";
import {
  ALLOWED_IMAGE_TYPES,
  error,
  hmacVerify,
  id,
  json,
  mediaSigningSecret,
  now,
  signedMediaUrl,
} from "../utils";

export async function handleMediaRoutes(
  request: Request,
  env: Env,
  path: string,
  url: URL,
): Promise<Response | null> {
  if (path === "/api/media/upload" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.includes("multipart/form-data")) {
      return error("multipart/form-data required");
    }

    const form = await request.formData();
    const file = form.get("file");
    const conversationId = String(form.get("conversationId") || "");
    if (!(file instanceof File)) return error("file required");
    if (!conversationId) return error("conversationId required");

    const conv = await getConversationForUser(env, conversationId, auth.user.id);
    if (!conv) return error("conversation not found", 404);

    const type = file.type || "application/octet-stream";
    if (!ALLOWED_IMAGE_TYPES.has(type)) {
      return error("only jpeg, png, webp, gif allowed", 415);
    }

    const maxBytes = Number(env.MAX_IMAGE_BYTES || "5242880");
    if (file.size > maxBytes) {
      return error(`file too large (max ${maxBytes} bytes)`, 413);
    }

    const mediaId = id("med");
    const r2Key = `media/${conversationId}/${mediaId}`;
    const bytes = await file.arrayBuffer();
    await env.MEDIA.put(r2Key, bytes, {
      httpMetadata: { contentType: type },
      customMetadata: { uploaderId: auth.user.id, mediaId },
    });

    await env.DB.prepare(
      `INSERT INTO media (id, message_id, uploader_id, conversation_id, r2_key, content_type, size_bytes, created_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(mediaId, auth.user.id, conversationId, r2Key, type, file.size, now())
      .run();

    const signedUrl = await signedMediaUrl(env, mediaId, url.origin);
    return json(
      {
        media: {
          id: mediaId,
          contentType: type,
          sizeBytes: file.size,
          url: signedUrl,
        },
      },
      201,
    );
  }

  const contentMatch = path.match(/^\/api\/media\/([^/]+)\/content$/);
  if (contentMatch && request.method === "GET") {
    const mediaId = contentMatch[1];
    const exp = Number(url.searchParams.get("exp") || "0");
    const sig = url.searchParams.get("sig") || "";
    if (!exp || !sig) return error("missing signature", 401);

    const nowSec = Math.floor(Date.now() / 1000);
    if (exp < nowSec) return error("URL expired", 401);

    const payload = `${mediaId}.${exp}`;
    const ok = await hmacVerify(mediaSigningSecret(env), payload, sig);
    if (!ok) return error("invalid signature", 401);

    const meta = await env.DB.prepare(`SELECT r2_key, content_type FROM media WHERE id = ?`)
      .bind(mediaId)
      .first<{ r2_key: string; content_type: string }>();
    if (!meta) return error("not found", 404);

    const obj = await env.MEDIA.get(meta.r2_key);
    if (!obj) return error("not found", 404);

    const headers = new Headers();
    headers.set("content-type", meta.content_type);
    headers.set("cache-control", "private, max-age=60");
    obj.writeHttpMetadata(headers);
    return new Response(obj.body, { headers });
  }

  // refresh signed URL (auth required)
  const metaMatch = path.match(/^\/api\/media\/([^/]+)$/);
  if (metaMatch && request.method === "GET") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const mediaId = metaMatch[1];
    const meta = await env.DB.prepare(
      `SELECT id, conversation_id, content_type, size_bytes FROM media WHERE id = ?`,
    )
      .bind(mediaId)
      .first<{
        id: string;
        conversation_id: string;
        content_type: string;
        size_bytes: number;
      }>();
    if (!meta) return error("not found", 404);
    const conv = await getConversationForUser(env, meta.conversation_id, auth.user.id);
    if (!conv) return error("forbidden", 403);
    return json({
      media: {
        id: meta.id,
        contentType: meta.content_type,
        sizeBytes: meta.size_bytes,
        url: await signedMediaUrl(env, mediaId, url.origin),
      },
    });
  }

  return null;
}
