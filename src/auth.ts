import type { Env, PublicUser, SessionRow, UserRow } from "./types";
import {
  getBearerToken,
  id,
  now,
  pbkdf2Hash,
  randomSaltHex,
  sessionSecret,
  sha256Hex,
  userDto,
} from "./utils";

export async function hashPassword(password: string): Promise<{ hash: string; salt: string }> {
  const salt = randomSaltHex(16);
  const hash = await pbkdf2Hash(password, salt);
  return { hash, salt };
}

export async function verifyPassword(
  password: string,
  salt: string,
  expectedHash: string,
): Promise<boolean> {
  const hash = await pbkdf2Hash(password, salt);
  if (hash.length !== expectedHash.length) return false;
  let ok = 0;
  for (let i = 0; i < hash.length; i++) {
    ok |= hash.charCodeAt(i) ^ expectedHash.charCodeAt(i);
  }
  return ok === 0;
}

export async function hashToken(rawToken: string, env: Env): Promise<string> {
  return sha256Hex(`${sessionSecret(env)}:${rawToken}`);
}

export async function publicUser(
  env: Env,
  u: Pick<UserRow, "id" | "username" | "nickname" | "avatar_key" | "avatar_updated_at">,
): Promise<PublicUser> {
  return userDto(env, u);
}

export interface AuthContext {
  user: PublicUser;
  session: SessionRow;
  rawToken: string;
}

export async function requireAuth(request: Request, env: Env): Promise<AuthContext | Response> {
  const raw = getBearerToken(request);
  if (!raw) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const tokenHash = await hashToken(raw, env);
  const row = await env.DB.prepare(
    `SELECT s.id AS session_id, s.user_id, s.token_hash, s.device_name, s.created_at AS session_created,
            s.last_seen_at, s.expires_at, u.id AS uid, u.username,
            u.nickname, u.avatar_key, u.avatar_updated_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
  )
    .bind(tokenHash)
    .first<{
      session_id: string;
      user_id: string;
      token_hash: string;
      device_name: string | null;
      session_created: number;
      last_seen_at: number;
      expires_at: number;
      uid: string;
      username: string;
      nickname: string | null;
      avatar_key: string | null;
      avatar_updated_at: number | null;
    }>();

  if (!row) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const t = now();
  if (row.expires_at < t) {
    await env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(row.session_id).run();
    return new Response(JSON.stringify({ error: "Session expired" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  // Touch last_seen occasionally
  if (t - row.last_seen_at > 60_000) {
    await env.DB.prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`)
      .bind(t, row.session_id)
      .run();
  }

  return {
    user: await userDto(env, {
      id: row.uid,
      username: row.username,
      nickname: row.nickname,
      avatar_key: row.avatar_key,
      avatar_updated_at: row.avatar_updated_at,
    }),
    session: {
      id: row.session_id,
      user_id: row.user_id,
      token_hash: row.token_hash,
      device_name: row.device_name,
      created_at: row.session_created,
      last_seen_at: t,
      expires_at: row.expires_at,
    },
    rawToken: raw,
  };
}

export async function createSession(
  env: Env,
  userId: string,
  deviceName: string | null,
): Promise<{ token: string; expiresAt: number }> {
  const token = id("tok");
  const tokenHash = await hashToken(token, env);
  const t = now();
  const ttlDays = Number(env.SESSION_TTL_DAYS || "30");
  const expiresAt = t + ttlDays * 24 * 60 * 60 * 1000;
  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, device_name, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id("ses"), userId, tokenHash, deviceName, t, t, expiresAt)
    .run();
  return { token, expiresAt };
}

export async function userIdForToken(env: Env, rawToken: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT user_id, expires_at FROM sessions WHERE token_hash = ?`,
  )
    .bind(await hashToken(rawToken, env))
    .first<{ user_id: string; expires_at: number }>();
  if (!row || row.expires_at < now()) return null;
  return row.user_id;
}
