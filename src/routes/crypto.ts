import { requireAuth } from "../auth";
import type { Env } from "../types";
import { error, json } from "../utils";

const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=20&page=1&sparkline=false&price_change_percentage=24h";
const COINLORE_URL = "https://api.coinlore.net/api/tickers/?start=0&limit=20";
const PAPRIKA_URL = "https://api.coinpaprika.com/v1/tickers?quotes=USD&limit=20";

export interface CryptoCoin {
  id: string;
  rank: number;
  name: string;
  symbol: string;
  image: string | null;
  priceUsd: number | null;
  change24hPct: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
}

interface CryptoPayload {
  coins: CryptoCoin[];
  fetchedAt: number;
  source: string;
}

interface CoinGeckoMarket {
  id: string;
  symbol: string;
  name: string;
  image?: string;
  current_price?: number | null;
  market_cap?: number | null;
  market_cap_rank?: number | null;
  total_volume?: number | null;
  price_change_percentage_24h?: number | null;
}

async function fetchFromCoinGecko(env: Env): Promise<CryptoPayload> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": "privchat-worker/1.0",
  };
  if (env.COINGECKO_API_KEY) headers["x-cg-demo-api-key"] = env.COINGECKO_API_KEY;
  const res = await fetch(COINGECKO_URL, { headers });
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`CoinGecko HTTP ${res.status} ${snippet}`);
  }
  const rows = (await res.json()) as CoinGeckoMarket[];
  if (!Array.isArray(rows)) throw new Error("unexpected CoinGecko response");
  return {
    fetchedAt: Date.now(),
    source: "CoinGecko",
    coins: rows.slice(0, 20).map((r, i) => ({
      id: r.id,
      rank: r.market_cap_rank ?? i + 1,
      name: r.name,
      symbol: String(r.symbol || "").toUpperCase(),
      image: r.image || null,
      priceUsd: r.current_price ?? null,
      change24hPct: r.price_change_percentage_24h ?? null,
      marketCapUsd: r.market_cap ?? null,
      volume24hUsd: r.total_volume ?? null,
    })),
  };
}

interface PaprikaTicker {
  id: string;
  name: string;
  symbol: string;
  rank: number;
  quotes?: {
    USD?: {
      price?: number;
      volume_24h?: number;
      market_cap?: number;
      percent_change_24h?: number;
    };
  };
}

async function fetchFromPaprika(): Promise<CryptoPayload> {
  const res = await fetch(PAPRIKA_URL, {
    headers: { accept: "application/json", "user-agent": "privchat-worker/1.0" },
  });
  if (!res.ok) throw new Error(`CoinPaprika HTTP ${res.status}`);
  const rows = (await res.json()) as PaprikaTicker[];
  if (!Array.isArray(rows)) throw new Error("unexpected CoinPaprika response");
  return {
    fetchedAt: Date.now(),
    source: "CoinPaprika",
    coins: rows
      .sort((a, b) => a.rank - b.rank)
      .slice(0, 20)
      .map((r) => ({
        id: r.id,
        rank: r.rank,
        name: r.name,
        symbol: r.symbol,
        image: `https://static.coinpaprika.com/coin/${r.id}/logo.png`,
        priceUsd: r.quotes?.USD?.price ?? null,
        change24hPct: r.quotes?.USD?.percent_change_24h ?? null,
        marketCapUsd: r.quotes?.USD?.market_cap ?? null,
        volume24hUsd: r.quotes?.USD?.volume_24h ?? null,
      })),
  };
}

interface CoinLoreTicker {
  id: string;
  symbol: string;
  name: string;
  nameid: string;
  rank: number;
  price_usd: string;
  percent_change_24h: string;
  market_cap_usd: string;
  volume24: number;
}

async function fetchFromCoinLore(): Promise<CryptoPayload> {
  const res = await fetch(COINLORE_URL, {
    headers: { accept: "application/json", "user-agent": "privchat-worker/1.0" },
  });
  if (!res.ok) throw new Error(`CoinLore HTTP ${res.status}`);
  const body = (await res.json()) as { data?: CoinLoreTicker[] };
  const rows = body.data;
  if (!Array.isArray(rows)) throw new Error("unexpected CoinLore response");
  const num = (v: string | number | undefined) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    fetchedAt: Date.now(),
    source: "CoinLore",
    coins: rows.slice(0, 20).map((r) => ({
      id: r.nameid,
      rank: r.rank,
      name: r.name,
      symbol: String(r.symbol).toUpperCase(),
      image: `https://assets.coincap.io/assets/icons/${String(r.symbol).toLowerCase()}@2x.png`,
      priceUsd: num(r.price_usd),
      change24hPct: num(r.percent_change_24h),
      marketCapUsd: num(r.market_cap_usd),
      volume24hUsd: num(r.volume24),
    })),
  };
}

async function fetchCoinGeckoWithRetry(env: Env, tries: number): Promise<CryptoPayload> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 3000 * i));
    try {
      return await fetchFromCoinGecko(env);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

async function fetchTop20(env: Env, cgTries: number): Promise<CryptoPayload> {
  const providers: Array<[string, () => Promise<CryptoPayload>]> = [
    ["CoinGecko", () => fetchCoinGeckoWithRetry(env, cgTries)],
    ["CoinPaprika", fetchFromPaprika],
    ["CoinLore", fetchFromCoinLore],
  ];
  const failures: string[] = [];
  for (const [name, run] of providers) {
    try {
      return await run();
    } catch (err) {
      failures.push(`${name}: ${String(err)}`);
      console.warn(`[crypto] ${name} failed:`, String(err));
    }
  }
  throw new Error(failures.join(" | "));
}

const CACHE_KEY = "crypto-top20";
const STATUS_KEY = "crypto-status";
const ICON_PREFIX = "crypto-icons/";
const MAX_ICON_BYTES = 200 * 1024;
export const CRYPTO_REFRESH_MINUTES = 15;
const STALE_AFTER_MS = 3 * CRYPTO_REFRESH_MINUTES * 60 * 1000;
const BOOTSTRAP_MIN_GAP_MS = 60 * 1000;

interface CryptoStatus {
  lastAttemptAt: number;
  lastError: string | null;
  lastSource: string | null;
}

async function readRow<T>(env: Env, key: string): Promise<{ value: T; fetchedAt: number } | null> {
  const row = await env.DB.prepare(`SELECT payload, fetched_at FROM api_cache WHERE cache_key = ?`)
    .bind(key)
    .first<{ payload: string; fetched_at: number }>();
  if (!row) return null;
  try {
    return { value: JSON.parse(row.payload) as T, fetchedAt: row.fetched_at };
  } catch {
    return null;
  }
}

async function writeRow(env: Env, key: string, value: unknown, at: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO api_cache (cache_key, payload, fetched_at) VALUES (?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at`,
  )
    .bind(key, JSON.stringify(value), at)
    .run();
}

function iconKey(id: string): string | null {
  return /^[a-z0-9._-]{1,64}$/i.test(id) ? `${ICON_PREFIX}${id.toLowerCase()}` : null;
}

async function mirrorIcons(env: Env, payload: CryptoPayload): Promise<void> {
  const listed = await env.MEDIA.list({ prefix: ICON_PREFIX, limit: 1000 });
  const have = new Set(listed.objects.map((o) => o.key));
  const wanted = new Set(payload.coins.map((c) => iconKey(c.id)).filter(Boolean) as string[]);
  const unused = [...have].filter((k) => !wanted.has(k));
  if (unused.length) {
    await env.MEDIA.delete(unused);
    for (const k of unused) have.delete(k);
  }
  await Promise.all(
    payload.coins.map(async (coin) => {
      const key = iconKey(coin.id);
      const remote = coin.image;
      coin.image = null;
      if (!key) return;
      if (!have.has(key) && remote) {
        try {
          const res = await fetch(remote, { headers: { "user-agent": "privchat-worker/1.0" } });
          const type = res.headers.get("content-type") || "";
          if (!res.ok || !type.startsWith("image/")) return;
          const bytes = await res.arrayBuffer();
          if (bytes.byteLength > MAX_ICON_BYTES) return;
          await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: type } });
          have.add(key);
        } catch (err) {
          console.warn("[crypto] icon mirror failed", coin.id, String(err));
        }
      }
      if (have.has(key)) coin.image = `/api/crypto/icon/${coin.id.toLowerCase()}`;
    }),
  );
}

/** Pull top-20 prices from upstream (Worker egress only) into D1 + R2. Called by the 15-minute cron. */
export async function refreshCryptoPrices(
  env: Env,
  trigger: string,
): Promise<{ ok: boolean; source?: string; error?: string }> {
  const attemptAt = Date.now();
  const prev = await readRow<CryptoStatus>(env, STATUS_KEY).catch(() => null);
  try {
    const payload = await fetchTop20(env, trigger === "bootstrap" ? 1 : 3);
    await mirrorIcons(env, payload);
    await writeRow(env, CACHE_KEY, payload, payload.fetchedAt);
    await writeRow(
      env,
      STATUS_KEY,
      { lastAttemptAt: attemptAt, lastError: null, lastSource: payload.source } satisfies CryptoStatus,
      attemptAt,
    );
    console.log("[crypto] refreshed", JSON.stringify({ trigger, source: payload.source, coins: payload.coins.length }));
    return { ok: true, source: payload.source };
  } catch (err) {
    const message = String(err).slice(0, 500);
    console.error("[crypto] refresh failed", trigger, message);
    await writeRow(
      env,
      STATUS_KEY,
      {
        lastAttemptAt: attemptAt,
        lastError: message,
        lastSource: prev?.value.lastSource ?? null,
      } satisfies CryptoStatus,
      attemptAt,
    ).catch(() => undefined);
    return { ok: false, error: message };
  }
}

export async function handleCryptoRoutes(
  request: Request,
  env: Env,
  path: string,
): Promise<Response | null> {
  const iconMatch = path.match(/^\/api\/crypto\/icon\/([^/]+)$/);
  if (iconMatch && request.method === "GET") {
    const key = iconKey(decodeURIComponent(iconMatch[1]));
    if (!key) return error("not found", 404);
    const obj = await env.MEDIA.get(key);
    if (!obj) return error("not found", 404);
    return new Response(obj.body, {
      headers: {
        "content-type": obj.httpMetadata?.contentType || "image/png",
        "cache-control": "public, max-age=86400",
      },
    });
  }

  if (path !== "/api/crypto/top" || request.method !== "GET") return null;
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;

  let cached = await readRow<CryptoPayload>(env, CACHE_KEY).catch(() => null);
  let status = await readRow<CryptoStatus>(env, STATUS_KEY).catch(() => null);

  // First-ever request before the cron has run: fill once from the Worker, never from the client.
  if (!cached && (!status || Date.now() - status.value.lastAttemptAt > BOOTSTRAP_MIN_GAP_MS)) {
    await refreshCryptoPrices(env, "bootstrap");
    cached = await readRow<CryptoPayload>(env, CACHE_KEY).catch(() => null);
    status = await readRow<CryptoStatus>(env, STATUS_KEY).catch(() => null);
  }

  if (!cached) return error("prices are being loaded, try again shortly", 503);

  const coins = cached.value.coins.map((c) => ({
    ...c,
    image: c.image?.startsWith("/api/crypto/icon/") ? c.image : null,
  }));

  return json({
    ...cached.value,
    coins,
    refreshIntervalMinutes: CRYPTO_REFRESH_MINUTES,
    stale: Date.now() - cached.value.fetchedAt > STALE_AFTER_MS,
    lastAttemptAt: status?.value.lastAttemptAt ?? null,
    lastError: status?.value.lastError ?? null,
  });
}
