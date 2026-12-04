import { requireAuth } from "../auth";
import type { Env } from "../types";
import {
  ALLOWED_IMAGE_TYPES,
  MAX_AVATAR_BYTES,
  error,
  hmacVerify,
  id,
  json,
  mediaSigningSecret,
  readJson,
  now,
  userDto,
} from "../utils";

export async function handleUserRoutes(
  request: Request,
  env: Env,
  path: string,
  url: URL,
): Promise<Response | null> {
  if (path === "/api/users/search" && request.method === "GET") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;

    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    if (q.length < 2) return error("query must be at least 2 characters");

    const rows = await env.DB.prepare(
      `SELECT id, username, nickname, avatar_key, avatar_updated_at FROM users
       WHERE (username LIKE ? OR nickname LIKE ?) AND id != ?
       ORDER BY username ASC
       LIMIT 20`,
    )
      .bind(`${q}%`, `${q}%`, auth.user.id)
      .all<{
        id: string;
        username: string;
        nickname: string | null;
        avatar_key: string | null;
        avatar_updated_at: number | null;
      }>();

    // Annotate with contact status relative to me
    const results = [];
    for (const u of rows.results || []) {
      const contact = await env.DB.prepare(
        `SELECT status FROM contacts WHERE user_id = ? AND contact_user_id = ?`,
      )
        .bind(auth.user.id, u.id)
        .first<{ status: string }>();
      const incoming = await env.DB.prepare(
        `SELECT status FROM contacts WHERE user_id = ? AND contact_user_id = ?`,
      )
        .bind(u.id, auth.user.id)
        .first<{ status: string }>();
      results.push({
        id: u.id,
        username: u.username,
        nickname: u.nickname || null,
        avatarUrl: await userDto(env, u).then((d) => d.avatarUrl),
        relation: contact?.status || (incoming?.status === "pending" ? "incoming" : null),
      });
    }
    return json({ users: results });
  }

  if (path === "/api/users/profile" && request.method === "PATCH") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson<{ nickname?: string | null }>(request);
    if (!body || !("nickname" in body)) return error("nickname required");
    const nickname = (body.nickname ?? "").toString().replace(/\s+/g, " ").trim();
    if (nickname.length > 32) return error("nickname must be at most 32 characters");
    if (/[\u0000-\u001f\u007f<>]/.test(nickname)) return error("nickname contains invalid characters");
    await env.DB.prepare(`UPDATE users SET nickname = ? WHERE id = ?`)
      .bind(nickname || null, auth.user.id)
      .run();
    return json({ user: { ...auth.user, nickname: nickname || null } });
  }

  if (path === "/api/users/avatar" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.includes("multipart/form-data")) {
      return error("multipart/form-data required");
    }
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return error("file required");

    const type = file.type || "application/octet-stream";
    if (!ALLOWED_IMAGE_TYPES.has(type)) {
      return error("only jpeg, png, webp, gif allowed", 415);
    }
    if (file.size > MAX_AVATAR_BYTES) {
      return error(`avatar too large (max ${MAX_AVATAR_BYTES} bytes)`, 413);
    }

    const previous = await env.DB.prepare(`SELECT avatar_key FROM users WHERE id = ?`)
      .bind(auth.user.id)
      .first<{ avatar_key: string | null }>();

    const key = `avatars/${auth.user.id}/${id("av")}`;
    await env.MEDIA.put(key, await file.arrayBuffer(), {
      httpMetadata: { contentType: type },
      customMetadata: { userId: auth.user.id },
    });
    const t = now();
    await env.DB.prepare(
      `UPDATE users SET avatar_key = ?, avatar_content_type = ?, avatar_updated_at = ? WHERE id = ?`,
    )
      .bind(key, type, t, auth.user.id)
      .run();
    if (previous?.avatar_key) await env.MEDIA.delete(previous.avatar_key);

    return json({
      user: await userDto(env, {
        id: auth.user.id,
        username: auth.user.username,
        nickname: auth.user.nickname,
        avatar_key: key,
        avatar_updated_at: t,
      }),
    });
  }

  if (path === "/api/users/avatar" && request.method === "DELETE") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const previous = await env.DB.prepare(`SELECT avatar_key FROM users WHERE id = ?`)
      .bind(auth.user.id)
      .first<{ avatar_key: string | null }>();
    await env.DB.prepare(
      `UPDATE users SET avatar_key = NULL, avatar_content_type = NULL, avatar_updated_at = ? WHERE id = ?`,
    )
      .bind(now(), auth.user.id)
      .run();
    if (previous?.avatar_key) await env.MEDIA.delete(previous.avatar_key);
    return json({ user: { ...auth.user, avatarUrl: null } });
  }

  const avatarMatch = path.match(/^\/api\/avatars\/([^/]+)$/);
  if (avatarMatch && request.method === "GET") {
    const userId = avatarMatch[1];
    const version = url.searchParams.get("v") || "0";
    const exp = Number(url.searchParams.get("exp") || "0");
    const sig = url.searchParams.get("sig") || "";
    if (!exp || !sig) return error("missing signature", 401);
    if (exp < Math.floor(Date.now() / 1000)) return error("URL expired", 401);
    const ok = await hmacVerify(
      mediaSigningSecret(env),
      `avatar.${userId}.${version}.${exp}`,
      sig,
    );
    if (!ok) return error("invalid signature", 401);

    const row = await env.DB.prepare(
      `SELECT avatar_key, avatar_content_type FROM users WHERE id = ?`,
    )
      .bind(userId)
      .first<{ avatar_key: string | null; avatar_content_type: string | null }>();
    if (!row?.avatar_key) return error("not found", 404);
    const obj = await env.MEDIA.get(row.avatar_key);
    if (!obj) return error("not found", 404);

    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set("content-type", row.avatar_content_type || "image/jpeg");
    headers.set("cache-control", "private, max-age=86400");
    return new Response(obj.body, { headers });
  }

  return null;
}
