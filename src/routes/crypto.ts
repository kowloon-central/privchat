import { requireAuth } from "../auth";
import type { Env } from "../types";
import { error, json } from "../utils";

const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=20&page=1&sparkline=false&price_change_percentage=24h";
const FRESH_TTL_SECONDS = 90;
const STALE_TTL_SECONDS = 6 * 60 * 60;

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

async function fetchFromCoinGecko(): Promise<CryptoPayload> {
  const res = await fetch(COINGECKO_URL, {
    headers: { accept: "application/json", "user-agent": "privchat-worker/1.0" },
  });
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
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

const CACHE_KEY = "crypto-top20";

async function readCache(env: Env): Promise<{ payload: CryptoPayload; ageSeconds: number } | null> {
  const row = await env.DB.prepare(`SELECT payload, fetched_at FROM api_cache WHERE cache_key = ?`)
    .bind(CACHE_KEY)
    .first<{ payload: string; fetched_at: number }>();
  if (!row) return null;
  try {
    return {
      payload: JSON.parse(row.payload) as CryptoPayload,
      ageSeconds: (Date.now() - row.fetched_at) / 1000,
    };
  } catch {
    return null;
  }
}

async function writeCache(env: Env, payload: CryptoPayload): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO api_cache (cache_key, payload, fetched_at) VALUES (?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at`,
  )
    .bind(CACHE_KEY, JSON.stringify(payload), payload.fetchedAt)
    .run();
}

export async function handleCryptoRoutes(
  request: Request,
  env: Env,
  path: string,
): Promise<Response | null> {
  if (path !== "/api/crypto/top" || request.method !== "GET") return null;
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;

  const cached = await readCache(env).catch(() => null);
  if (cached && cached.ageSeconds < FRESH_TTL_SECONDS) {
    return json({ ...cached.payload, cached: true, stale: false });
  }

  try {
    const payload = await fetchFromCoinGecko();
    await writeCache(env, payload).catch((err) => console.error("[crypto] cache write failed", err));
    return json({ ...payload, cached: false, stale: false });
  } catch (err) {
    if (cached && cached.ageSeconds < STALE_TTL_SECONDS) {
      return json({ ...cached.payload, cached: true, stale: true });
    }
    console.error("[crypto] CoinGecko fetch failed", err);
    return error("crypto prices temporarily unavailable", 502);
  }
}
