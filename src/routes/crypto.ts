import { requireAuth } from "../auth";
import type { Env } from "../types";
import { error, json } from "../utils";

/** Prefer live market-cap ranking (CoinPaprika). Binance Vision is the price fallback. */
const PAPRIKA_URL = "https://api.coinpaprika.com/v1/tickers?quotes=USD&limit=20";
const BINANCE_VISION_24HR = "https://data-api.binance.vision/api/v3/ticker/24hr";

/** Cache TTL for Worker-side price snapshot (on-demand refresh when older). */
export const CRYPTO_CACHE_TTL_MS = 60 * 60 * 1000;
export const CRYPTO_REFRESH_MINUTES = 60;
const STALE_AFTER_MS = 3 * CRYPTO_CACHE_TTL_MS;
const BOOTSTRAP_MIN_GAP_MS = 60 * 1000;
const CACHE_KEY = "crypto-top20";
const STATUS_KEY = "crypto-status";
const ICON_PREFIX = "crypto-icons/";
const MAX_ICON_BYTES = 200 * 1024;

/**
 * Curated market-cap order used when falling back to Binance Vision
 * (Vision has live prices/volume but not market-cap ranks).
 */
const BINANCE_TOP20: Array<{ id: string; name: string; symbol: string; pair: string }> = [
  { id: "bitcoin", name: "Bitcoin", symbol: "BTC", pair: "BTCUSDT" },
  { id: "ethereum", name: "Ethereum", symbol: "ETH", pair: "ETHUSDT" },
  { id: "tether", name: "Tether", symbol: "USDT", pair: "USDCUSDT" }, // price ≈ 1 via USDC/USDT
  { id: "binancecoin", name: "BNB", symbol: "BNB", pair: "BNBUSDT" },
  { id: "ripple", name: "XRP", symbol: "XRP", pair: "XRPUSDT" },
  { id: "solana", name: "Solana", symbol: "SOL", pair: "SOLUSDT" },
  { id: "usd-coin", name: "USDC", symbol: "USDC", pair: "USDCUSDT" },
  { id: "dogecoin", name: "Dogecoin", symbol: "DOGE", pair: "DOGEUSDT" },
  { id: "tron", name: "TRON", symbol: "TRX", pair: "TRXUSDT" },
  { id: "cardano", name: "Cardano", symbol: "ADA", pair: "ADAUSDT" },
  { id: "chainlink", name: "Chainlink", symbol: "LINK", pair: "LINKUSDT" },
  { id: "avalanche-2", name: "Avalanche", symbol: "AVAX", pair: "AVAXUSDT" },
  { id: "stellar", name: "Stellar", symbol: "XLM", pair: "XLMUSDT" },
  { id: "bitcoin-cash", name: "Bitcoin Cash", symbol: "BCH", pair: "BCHUSDT" },
  { id: "sui", name: "Sui", symbol: "SUI", pair: "SUIUSDT" },
  { id: "litecoin", name: "Litecoin", symbol: "LTC", pair: "LTCUSDT" },
  { id: "toncoin", name: "Toncoin", symbol: "TON", pair: "TONUSDT" },
  { id: "shiba-inu", name: "Shiba Inu", symbol: "SHIB", pair: "SHIBUSDT" },
  { id: "polkadot", name: "Polkadot", symbol: "DOT", pair: "DOTUSDT" },
  { id: "uniswap", name: "Uniswap", symbol: "UNI", pair: "UNIUSDT" },
];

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

interface CryptoStatus {
  lastAttemptAt: number;
  lastError: string | null;
  lastSource: string | null;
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

interface BinanceTicker {
  symbol: string;
  lastPrice: string;
  priceChangePercent: string;
  quoteVolume: string;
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

async function fetchFromPaprika(): Promise<CryptoPayload> {
  const res = await fetch(PAPRIKA_URL, {
    headers: { accept: "application/json", "user-agent": "privchat-worker/1.0" },
  });
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`CoinPaprika HTTP ${res.status} ${snippet}`);
  }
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

async function fetchFromBinanceVision(): Promise<CryptoPayload> {
  const res = await fetch(BINANCE_VISION_24HR, {
    headers: { accept: "application/json", "user-agent": "privchat-worker/1.0" },
  });
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Binance Vision HTTP ${res.status} ${snippet}`);
  }
  const rows = (await res.json()) as BinanceTicker[];
  if (!Array.isArray(rows)) throw new Error("unexpected Binance Vision response");
  const bySymbol = new Map(rows.map((r) => [r.symbol, r]));
  const coins: CryptoCoin[] = [];
  for (let i = 0; i < BINANCE_TOP20.length; i++) {
    const meta = BINANCE_TOP20[i];
    if (meta.symbol === "USDT") {
      coins.push({
        id: meta.id,
        rank: i + 1,
        name: meta.name,
        symbol: meta.symbol,
        image: null,
        priceUsd: 1,
        change24hPct: 0,
        marketCapUsd: null,
        volume24hUsd: null,
      });
      continue;
    }
    const t = bySymbol.get(meta.pair);
    if (!t) continue;
    const price = Number(t.lastPrice);
    const change = Number(t.priceChangePercent);
    const vol = Number(t.quoteVolume);
    coins.push({
      id: meta.id,
      rank: i + 1,
      name: meta.name,
      symbol: meta.symbol,
      image: null,
      priceUsd: Number.isFinite(price) ? price : null,
      change24hPct: Number.isFinite(change) ? change : null,
      marketCapUsd: null,
      volume24hUsd: Number.isFinite(vol) ? vol : null,
    });
  }
  if (coins.length < 10) throw new Error("Binance Vision returned too few known pairs");
  return {
    fetchedAt: Date.now(),
    source: "Binance Vision",
    coins,
  };
}

async function fetchTop20(): Promise<CryptoPayload> {
  const providers: Array<[string, () => Promise<CryptoPayload>]> = [
    ["CoinPaprika", fetchFromPaprika],
    ["Binance Vision", fetchFromBinanceVision],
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

/** Pull top-20 prices into D1 (+ mirror icons to R2). Called on-demand when cache is older than 1h. */
export async function refreshCryptoPrices(
  env: Env,
  trigger: string,
): Promise<{ ok: boolean; source?: string; error?: string }> {
  const attemptAt = Date.now();
  const prev = await readRow<CryptoStatus>(env, STATUS_KEY).catch(() => null);
  try {
    const payload = await fetchTop20();
    await mirrorIcons(env, payload);
    await writeRow(env, CACHE_KEY, payload, payload.fetchedAt);
    await writeRow(
      env,
      STATUS_KEY,
      { lastAttemptAt: attemptAt, lastError: null, lastSource: payload.source } satisfies CryptoStatus,
      attemptAt,
    );
    console.log(
      "[crypto] refreshed",
      JSON.stringify({ trigger, source: payload.source, coins: payload.coins.length }),
    );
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
  const age = cached ? Date.now() - cached.value.fetchedAt : Infinity;
  const needsRefresh = !cached || age >= CRYPTO_CACHE_TTL_MS;
  const canAttempt =
    !status || Date.now() - status.value.lastAttemptAt > BOOTSTRAP_MIN_GAP_MS;

  if (needsRefresh && canAttempt) {
    await refreshCryptoPrices(env, cached ? "on-demand:stale" : "on-demand:empty");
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
