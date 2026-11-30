import { requireAuth } from "../auth";
import type { Env } from "../types";
import { error, json } from "../utils";

/** Free plan D1 storage allotment (bytes). */
const D1_FREE_CAPACITY_BYTES = 5 * 1024 * 1024 * 1024;

function adminUsernames(env: Env): Set<string> {
  return new Set(
    (env.ADMIN_USERNAMES || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAdminUsername(env: Env, username: string): boolean {
  return adminUsernames(env).has(username.toLowerCase());
}

async function requireAdmin(
  request: Request,
  env: Env,
): Promise<{ user: { id: string; username: string } } | Response> {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;
  if (!isAdminUsername(env, auth.user.username)) {
    return error("Forbidden", 403);
  }
  return { user: auth.user };
}

function formatIsoDaysAgo(days: number): { start: string; end: string } {
  const end = new Date();
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

async function fetchWorkerBandwidth(
  env: Env,
  days: number,
): Promise<{
  available: boolean;
  reason?: string;
  days: number;
  requests?: number;
  subrequests?: number;
  errors?: number;
  responseBodyBytes?: number;
}> {
  const token = env.CF_API_TOKEN;
  const accountId = env.CF_ACCOUNT_ID;
  if (!token || !accountId) {
    return {
      available: false,
      days,
      reason:
        "Set Worker secret CF_API_TOKEN (Account Analytics Read) and var CF_ACCOUNT_ID to enable GraphQL bandwidth metrics (responseBodySize).",
    };
  }

  const { start, end } = formatIsoDaysAgo(days);
  const scriptName = env.CF_WORKER_NAME || "privchat";
  const query = `
    query ($accountTag: string!, $scriptName: string!, $start: Time!, $end: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          workersInvocationsAdaptive(
            limit: 10000
            filter: {
              scriptName: $scriptName
              datetime_geq: $start
              datetime_leq: $end
            }
          ) {
            sum {
              requests
              subrequests
              errors
              responseBodySize
            }
          }
        }
      }
    }
  `;

  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query,
        variables: {
          accountTag: accountId,
          scriptName,
          start,
          end,
        },
      }),
    });
    const payload = (await res.json()) as {
      data?: {
        viewer?: {
          accounts?: Array<{
            workersInvocationsAdaptive?: Array<{
              sum?: {
                requests?: number;
                subrequests?: number;
                errors?: number;
                responseBodySize?: number;
              };
            }>;
          }>;
        };
      };
      errors?: Array<{ message?: string }>;
    };

    if (!res.ok || payload.errors?.length) {
      return {
        available: false,
        days,
        reason:
          payload.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
          `GraphQL HTTP ${res.status}`,
      };
    }

    const groups = payload.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];
    let requests = 0;
    let subrequests = 0;
    let errors = 0;
    let responseBodyBytes = 0;
    for (const g of groups) {
      requests += g.sum?.requests || 0;
      subrequests += g.sum?.subrequests || 0;
      errors += g.sum?.errors || 0;
      responseBodyBytes += g.sum?.responseBodySize || 0;
    }

    return {
      available: true,
      days,
      requests,
      subrequests,
      errors,
      responseBodyBytes,
    };
  } catch (err) {
    return {
      available: false,
      days,
      reason: err instanceof Error ? err.message : "GraphQL request failed",
    };
  }
}

export async function handleAdminRoutes(
  request: Request,
  env: Env,
  path: string,
): Promise<Response | null> {
  if (path === "/api/admin/stats" && request.method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;

    const usersResult = await env.DB.prepare(`SELECT COUNT(*) AS c FROM users`).all<{ c: number }>();
    const userCount = Number(usersResult.results?.[0]?.c || 0);
    const d1BytesUsed = Number(
      (usersResult.meta as { size_after?: number } | undefined)?.size_after ?? 0,
    );

    const mediaResult = await env.DB.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(size_bytes), 0) AS bytes FROM media`,
    ).first<{ c: number; bytes: number }>();

    const bandwidth = await fetchWorkerBandwidth(env, 7);

    return json({
      users: { count: userCount },
      d1: {
        bytesUsed: d1BytesUsed,
        capacityBytes: D1_FREE_CAPACITY_BYTES,
        capacityLabel: "D1 free plan storage (5 GB)",
        percentUsed:
          D1_FREE_CAPACITY_BYTES > 0
            ? Math.min(100, (d1BytesUsed / D1_FREE_CAPACITY_BYTES) * 100)
            : 0,
        source: "d1_query_meta.size_after",
      },
      media: {
        objectCount: Number(mediaResult?.c || 0),
        bytesStored: Number(mediaResult?.bytes || 0),
        note: "Sum of media.size_bytes in D1 (R2 object sizes tracked at upload).",
      },
      bandwidth: {
        ...bandwidth,
        note: bandwidth.available
          ? "Workers GraphQL workersInvocationsAdaptive.sum.responseBodySize over the window (egress-ish response bytes, not billing)."
          : bandwidth.reason,
      },
    });
  }

  return null;
}
