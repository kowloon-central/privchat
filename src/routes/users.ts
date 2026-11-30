import { requireAuth } from "../auth";
import type { Env } from "../types";
import { error, json } from "../utils";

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
      `SELECT id, username FROM users
       WHERE username LIKE ? AND id != ?
       ORDER BY username ASC
       LIMIT 20`,
    )
      .bind(`${q}%`, auth.user.id)
      .all<{ id: string; username: string }>();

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
        relation: contact?.status || (incoming?.status === "pending" ? "incoming" : null),
      });
    }
    return json({ users: results });
  }

  return null;
}
