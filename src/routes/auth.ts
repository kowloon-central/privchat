import { createSession, hashPassword, publicUser, requireAuth, verifyPassword } from "../auth";
import { isAdminUsername } from "./admin";
import type { Env, UserRow } from "../types";
import { clearSessionCookie, error, id, json, now, readJson, sessionCookie } from "../utils";

export async function handleAuthRoutes(
  request: Request,
  env: Env,
  path: string,
): Promise<Response | null> {
  if (path === "/api/auth/register" && request.method === "POST") {
    const body = await readJson<{
      username?: string;
      email?: string;
      password?: string;
      deviceName?: string;
    }>(request);
    if (!body?.username || !body?.password) {
      return error("username and password required");
    }
    const username = body.username.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,32}$/.test(username)) {
      return error("username must be 3-32 chars: a-z, 0-9, _");
    }
    if (body.password.length < 8) {
      return error("password must be at least 8 characters");
    }
    const email = body.email?.trim().toLowerCase() || null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return error("invalid email");
    }

    const existing = await env.DB.prepare(
      `SELECT id FROM users WHERE username = ? OR (? IS NOT NULL AND email = ?)`,
    )
      .bind(username, email, email)
      .first();
    if (existing) return error("username or email already taken", 409);

    const { hash, salt } = await hashPassword(body.password);
    const userId = id("usr");
    const t = now();
    await env.DB.prepare(
      `INSERT INTO users (id, username, email, password_hash, password_salt, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(userId, username, email, hash, salt, t)
      .run();

    const session = await createSession(env, userId, body.deviceName || null);
    const maxAge = Math.floor((session.expiresAt - t) / 1000);
    return json(
      {
        user: { id: userId, username, nickname: null, avatarUrl: null },
        token: session.token,
        expiresAt: session.expiresAt,
      },
      201,
      { "set-cookie": sessionCookie(session.token, maxAge) },
    );
  }

  if (path === "/api/auth/login" && request.method === "POST") {
    const body = await readJson<{
      username?: string;
      email?: string;
      password?: string;
      deviceName?: string;
    }>(request);
    if (!body?.password || (!body.username && !body.email)) {
      return error("username/email and password required");
    }

    const identifier = (body.username || body.email || "").trim().toLowerCase();
    const user = await env.DB.prepare(
      `SELECT * FROM users WHERE username = ? OR email = ?`,
    )
      .bind(identifier, identifier)
      .first<UserRow>();

    if (!user || !(await verifyPassword(body.password, user.password_salt, user.password_hash))) {
      return error("invalid credentials", 401);
    }

    const session = await createSession(env, user.id, body.deviceName || null);
    const maxAge = Math.floor((session.expiresAt - now()) / 1000);
    return json(
      {
        user: await publicUser(env, user),
        token: session.token,
        expiresAt: session.expiresAt,
      },
      200,
      { "set-cookie": sessionCookie(session.token, maxAge) },
    );
  }

  if (path === "/api/auth/logout" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) {
      return json({ ok: true }, 200, { "set-cookie": clearSessionCookie() });
    }
    await env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(auth.session.id).run();
    return json({ ok: true }, 200, { "set-cookie": clearSessionCookie() });
  }

  if (path === "/api/auth/me" && request.method === "GET") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const sessions = await env.DB.prepare(
      `SELECT id, device_name, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC`,
    )
      .bind(auth.user.id)
      .all();
    return json({
      user: auth.user,
      isAdmin: isAdminUsername(env, auth.user.username),
      sessions: (sessions.results || []).map((s) => ({
        id: (s as { id: string }).id,
        deviceName: (s as { device_name: string | null }).device_name,
        createdAt: (s as { created_at: number }).created_at,
        lastSeenAt: (s as { last_seen_at: number }).last_seen_at,
        expiresAt: (s as { expires_at: number }).expires_at,
        current: (s as { id: string }).id === auth.session.id,
      })),
    });
  }

  if (path === "/api/auth/password" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;

    const body = await readJson<{
      currentPassword?: string;
      newPassword?: string;
    }>(request);
    if (!body?.currentPassword || !body?.newPassword) {
      return error("currentPassword and newPassword required");
    }
    if (body.newPassword.length < 8) {
      return error("password must be at least 8 characters");
    }
    if (body.newPassword === body.currentPassword) {
      return error("new password must be different");
    }

    const user = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
      .bind(auth.user.id)
      .first<UserRow>();
    if (!user) return error("Unauthorized", 401);

    if (!(await verifyPassword(body.currentPassword, user.password_salt, user.password_hash))) {
      return error("current password is incorrect", 401);
    }

    const { hash, salt } = await hashPassword(body.newPassword);
    await env.DB.prepare(`UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?`)
      .bind(hash, salt, user.id)
      .run();

    return json({ ok: true });
  }

  return null;
}
