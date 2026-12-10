import { userIdForToken } from "./auth";
import { ChatRoom } from "./chat-room";
import { runHousekeeping } from "./housekeeping";
import { handleAdminRoutes } from "./routes/admin";
import { handleAuthRoutes } from "./routes/auth";
import { handleCryptoRoutes } from "./routes/crypto";
import { handleContactRoutes } from "./routes/contacts";
import { handleConversationRoutes } from "./routes/conversations";
import { handleMediaRoutes } from "./routes/media";
import { handleMessageRoutes } from "./routes/messages";
import { handleUserRoutes } from "./routes/users";
import type { Env } from "./types";
import { error, json } from "./utils";

export { ChatRoom };

const CANONICAL_ORIGIN = "https://kowloonpriv.com";

/** True when the request hit the default workers.dev hostname (not the custom domain). */
function isWorkersDevHost(host: string): boolean {
  const h = host.split(":")[0].toLowerCase();
  return h === "privchat.patricklau-wc.workers.dev" || h.endsWith(".workers.dev");
}

/** Redirect browser/API traffic from workers.dev → kowloonpriv.com (same path + query). */
function redirectToCanonical(request: Request, url: URL): Response | null {
  const host = request.headers.get("Host") || url.host;
  if (!isWorkersDevHost(host)) return null;
  // WebSocket upgrades cannot follow HTTP redirects; keep serving /ws on workers.dev.
  if (url.pathname === "/ws" || url.pathname.startsWith("/ws/")) return null;
  const target = new URL(url.pathname + url.search, CANONICAL_ORIGIN);
  const status = request.method === "GET" || request.method === "HEAD" ? 301 : 308;
  return Response.redirect(target.toString(), status);
}


function corsHeaders(request: Request): HeadersInit {
  const origin = request.headers.get("Origin") || "*";
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
  };
}

function withCors(response: Response, request: Request): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(request))) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      runHousekeeping(env, { trigger: `cron:${controller.cron}` }).catch((err) => {
        console.error("[housekeeping] failed", err);
      }),
    );
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    const redirected = redirectToCanonical(request, url);
    if (redirected) return redirected;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // WebSocket upgrade → Durable Object
    if (url.pathname === "/ws" || url.pathname.startsWith("/ws/")) {
      if (url.searchParams.get("inbox") === "1") {
        const token = url.searchParams.get("token") || "";
        const userId = token ? await userIdForToken(env, token) : null;
        if (!userId) return new Response("Unauthorized", { status: 401 });
        const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(`inbox:${userId}`));
        const doUrl = new URL("https://do/inbox");
        doUrl.searchParams.set("userId", userId);
        return stub.fetch(doUrl.toString(), request);
      }
      const conversationId =
        url.searchParams.get("conversationId") ||
        url.pathname.replace(/^\/ws\/?/, "").split("/")[0];
      if (!conversationId) {
        return error("conversationId required");
      }
      const id = env.CHAT_ROOM.idFromName(conversationId);
      const stub = env.CHAT_ROOM.get(id);
      const doUrl = new URL("https://do/connect");
      doUrl.searchParams.set("token", url.searchParams.get("token") || "");
      doUrl.searchParams.set("conversationId", conversationId);
      return stub.fetch(doUrl.toString(), request);
    }

    if (url.pathname.startsWith("/api/")) {
      try {
        const handlers = [
          () => handleAuthRoutes(request, env, url.pathname),
          () => handleAdminRoutes(request, env, url.pathname),
          () => handleUserRoutes(request, env, url.pathname, url),
          () => handleContactRoutes(request, env, url.pathname),
          () => handleConversationRoutes(request, env, url.pathname, url),
          () => handleMessageRoutes(request, env, url.pathname, url),
          () => handleMediaRoutes(request, env, url.pathname, url),
          () => handleCryptoRoutes(request, env, url.pathname),
        ];

        for (const run of handlers) {
          const res = await run();
          if (res) return withCors(res, request);
        }

        if (url.pathname === "/api/health") {
          return withCors(json({ ok: true, service: "privchat" }), request);
        }

        return withCors(error("not found", 404), request);
      } catch (err) {
        console.error(err);
        return withCors(
          json({ error: err instanceof Error ? err.message : "internal error" }, 500),
          request,
        );
      }
    }

    // Static assets (Workers Assets)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Privchat API. Open / for the app.", {
      headers: { "content-type": "text/plain" },
    });
  },
};
