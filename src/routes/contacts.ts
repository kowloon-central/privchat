import { requireAuth } from "../auth";
import { getOrCreateConversation, isBlocked } from "../db";
import type { Env } from "../types";
import { error, id, json, now, readJson } from "../utils";

export async function handleContactRoutes(
  request: Request,
  env: Env,
  path: string,
): Promise<Response | null> {
  if (path === "/api/contacts" && request.method === "GET") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;

    const outgoing = await env.DB.prepare(
      `SELECT c.id, c.status, c.created_at, c.updated_at, u.id AS uid, u.username
       FROM contacts c
       JOIN users u ON u.id = c.contact_user_id
       WHERE c.user_id = ?
       ORDER BY c.updated_at DESC`,
    )
      .bind(auth.user.id)
      .all();

    const incoming = await env.DB.prepare(
      `SELECT c.id, c.status, c.created_at, c.updated_at, u.id AS uid, u.username
       FROM contacts c
       JOIN users u ON u.id = c.user_id
       WHERE c.contact_user_id = ? AND c.status = 'pending'
       ORDER BY c.created_at DESC`,
    )
      .bind(auth.user.id)
      .all();

    return json({
      contacts: (outgoing.results || []).map((r) => ({
        id: (r as { id: string }).id,
        status: (r as { status: string }).status,
        user: {
          id: (r as { uid: string }).uid,
          username: (r as { username: string }).username,
        },
        createdAt: (r as { created_at: number }).created_at,
        updatedAt: (r as { updated_at: number }).updated_at,
        direction: "outgoing",
      })),
      incoming: (incoming.results || []).map((r) => ({
        id: (r as { id: string }).id,
        status: (r as { status: string }).status,
        user: {
          id: (r as { uid: string }).uid,
          username: (r as { username: string }).username,
        },
        createdAt: (r as { created_at: number }).created_at,
        updatedAt: (r as { updated_at: number }).updated_at,
        direction: "incoming",
      })),
    });
  }

  if (path === "/api/contacts/request" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson<{ userId?: string; username?: string }>(request);
    if (!body?.userId && !body?.username) return error("userId or username required");

    let targetId = body.userId || null;
    if (!targetId && body.username) {
      const u = await env.DB.prepare(`SELECT id FROM users WHERE username = ?`)
        .bind(body.username.trim().toLowerCase())
        .first<{ id: string }>();
      if (!u) return error("user not found", 404);
      targetId = u.id;
    }
    if (!targetId || targetId === auth.user.id) return error("invalid target");

    if (await isBlocked(env, auth.user.id, targetId)) {
      return error("cannot contact this user", 403);
    }

    const existing = await env.DB.prepare(
      `SELECT id, status FROM contacts WHERE user_id = ? AND contact_user_id = ?`,
    )
      .bind(auth.user.id, targetId)
      .first<{ id: string; status: string }>();

    if (existing?.status === "accepted") return json({ ok: true, status: "accepted" });
    if (existing?.status === "blocked") return error("user is blocked", 403);
    if (existing?.status === "pending") return json({ ok: true, status: "pending" });

    // Auto-accept if they already requested us
    const reverse = await env.DB.prepare(
      `SELECT id, status FROM contacts WHERE user_id = ? AND contact_user_id = ?`,
    )
      .bind(targetId, auth.user.id)
      .first<{ id: string; status: string }>();

    const t = now();
    if (reverse?.status === "pending") {
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE contacts SET status = 'accepted', updated_at = ? WHERE id = ?`,
        ).bind(t, reverse.id),
        env.DB.prepare(
          `INSERT INTO contacts (id, user_id, contact_user_id, status, created_at, updated_at)
           VALUES (?, ?, ?, 'accepted', ?, ?)`,
        ).bind(id("ct"), auth.user.id, targetId, t, t),
      ]);
      const conversationId = await getOrCreateConversation(env, auth.user.id, targetId);
      return json({ ok: true, status: "accepted", conversationId });
    }

    await env.DB.prepare(
      `INSERT INTO contacts (id, user_id, contact_user_id, status, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
    )
      .bind(id("ct"), auth.user.id, targetId, t, t)
      .run();

    return json({ ok: true, status: "pending" }, 201);
  }

  if (path === "/api/contacts/accept" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson<{ userId?: string; contactId?: string }>(request);
    if (!body?.userId && !body?.contactId) return error("userId or contactId required");

    let row = null as { id: string; user_id: string; contact_user_id: string; status: string } | null;
    if (body.contactId) {
      row = await env.DB.prepare(
        `SELECT id, user_id, contact_user_id, status FROM contacts WHERE id = ? AND contact_user_id = ?`,
      )
        .bind(body.contactId, auth.user.id)
        .first();
    } else if (body.userId) {
      row = await env.DB.prepare(
        `SELECT id, user_id, contact_user_id, status FROM contacts
         WHERE user_id = ? AND contact_user_id = ?`,
      )
        .bind(body.userId, auth.user.id)
        .first();
    }

    if (!row || row.status !== "pending") return error("request not found", 404);

    const t = now();
    const otherId = row.user_id;
    await env.DB.batch([
      env.DB.prepare(`UPDATE contacts SET status = 'accepted', updated_at = ? WHERE id = ?`).bind(
        t,
        row.id,
      ),
      env.DB.prepare(
        `INSERT INTO contacts (id, user_id, contact_user_id, status, created_at, updated_at)
         VALUES (?, ?, ?, 'accepted', ?, ?)
         ON CONFLICT(user_id, contact_user_id) DO UPDATE SET status = 'accepted', updated_at = excluded.updated_at`,
      ).bind(id("ct"), auth.user.id, otherId, t, t),
    ]);

    const conversationId = await getOrCreateConversation(env, auth.user.id, otherId);
    return json({ ok: true, status: "accepted", conversationId });
  }

  if (path === "/api/contacts/block" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson<{ userId?: string }>(request);
    if (!body?.userId || body.userId === auth.user.id) return error("userId required");

    const t = now();
    await env.DB.prepare(
      `INSERT INTO contacts (id, user_id, contact_user_id, status, created_at, updated_at)
       VALUES (?, ?, ?, 'blocked', ?, ?)
       ON CONFLICT(user_id, contact_user_id) DO UPDATE SET status = 'blocked', updated_at = excluded.updated_at`,
    )
      .bind(id("ct"), auth.user.id, body.userId, t, t)
      .run();

    // Remove reverse accepted/pending so they can't keep chatting as contacts
    await env.DB.prepare(
      `DELETE FROM contacts WHERE user_id = ? AND contact_user_id = ? AND status IN ('pending', 'accepted')`,
    )
      .bind(body.userId, auth.user.id)
      .run();

    return json({ ok: true, status: "blocked" });
  }

  if (path === "/api/contacts/unblock" && request.method === "POST") {
    const auth = await requireAuth(request, env);
    if (auth instanceof Response) return auth;
    const body = await readJson<{ userId?: string }>(request);
    if (!body?.userId) return error("userId required");
    await env.DB.prepare(
      `DELETE FROM contacts WHERE user_id = ? AND contact_user_id = ? AND status = 'blocked'`,
    )
      .bind(auth.user.id, body.userId)
      .run();
    return json({ ok: true });
  }

  return null;
}
