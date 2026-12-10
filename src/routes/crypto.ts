import { requireAuth } from "../auth";
import type { Env } from "../types";
import { error, json } from "../utils";

/**
 * Live prices from exchange public APIs (Worker egress).
 * CoinPaprika (402 from CF) and Binance Vision (403 from CF) are unreachable from this Worker.
 * Coinbase Exchange + Kraken work without API keys. CoinGecko kept as last-resort ranking source.
 */
const COINBASE_STATS = (product: string) =>
  `https://api.exchange.coinbase.com/products/${product}/stats`;
const KRAKEN_TICKER = "https://api.kraken.com/0/public/Ticker";
const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=20&page=1&sparkline=false&price_change_percentage=24h";

/** Cache TTL for Worker-side price snapshot (on-demand refresh when older). */
export const CRYPTO_CACHE_TTL_MS = 60 * 60 * 1000;
export const CRYPTO_REFRESH_MINUTES = 60;
const STALE_AFTER_MS = 3 * CRYPTO_CACHE_TTL_MS;
const FAILED_RETRY_GAP_MS = 15 * 1000;
const CACHE_KEY = "crypto-top20";
const STATUS_KEY = "crypto-status";
const INDEX_CACHE_KEY = "market-indexes";
const INDEX_STATUS_KEY = "market-indexes-status";
const ICON_PREFIX = "crypto-icons/";
const MAX_ICON_BYTES = 200 * 1024;

/** Curated market-cap-ish order with Coinbase + Kraken pair ids. */
const TOP20: Array<{
  id: string;
  name: string;
  symbol: string;
  coinbase?: string;
  kraken?: string;
  geckoId?: string;
}> = [
  { id: "bitcoin", name: "Bitcoin", symbol: "BTC", coinbase: "BTC-USD", kraken: "XBTUSD", geckoId: "bitcoin" },
  { id: "ethereum", name: "Ethereum", symbol: "ETH", coinbase: "ETH-USD", kraken: "ETHUSD", geckoId: "ethereum" },
  { id: "tether", name: "Tether", symbol: "USDT", coinbase: "USDT-USD", geckoId: "tether" },
  { id: "binancecoin", name: "BNB", symbol: "BNB", coinbase: "BNB-USD", geckoId: "binancecoin" },
  { id: "ripple", name: "XRP", symbol: "XRP", coinbase: "XRP-USD", kraken: "XRPUSD", geckoId: "ripple" },
  { id: "solana", name: "Solana", symbol: "SOL", coinbase: "SOL-USD", kraken: "SOLUSD", geckoId: "solana" },
  { id: "usd-coin", name: "USDC", symbol: "USDC", coinbase: "USDC-USD", geckoId: "usd-coin" },
  { id: "dogecoin", name: "Dogecoin", symbol: "DOGE", coinbase: "DOGE-USD", kraken: "XDGUSD", geckoId: "dogecoin" },
  { id: "cardano", name: "Cardano", symbol: "ADA", coinbase: "ADA-USD", kraken: "ADAUSD", geckoId: "cardano" },
  { id: "tron", name: "TRON", symbol: "TRX", coinbase: "TRX-USD", geckoId: "tron" },
  { id: "chainlink", name: "Chainlink", symbol: "LINK", coinbase: "LINK-USD", kraken: "LINKUSD", geckoId: "chainlink" },
  { id: "avalanche-2", name: "Avalanche", symbol: "AVAX", coinbase: "AVAX-USD", kraken: "AVAXUSD", geckoId: "avalanche-2" },
  { id: "stellar", name: "Stellar", symbol: "XLM", coinbase: "XLM-USD", kraken: "XLMUSD", geckoId: "stellar" },
  { id: "bitcoin-cash", name: "Bitcoin Cash", symbol: "BCH", coinbase: "BCH-USD", kraken: "BCHUSD", geckoId: "bitcoin-cash" },
  { id: "sui", name: "Sui", symbol: "SUI", coinbase: "SUI-USD", kraken: "SUIUSD", geckoId: "sui" },
  { id: "litecoin", name: "Litecoin", symbol: "LTC", coinbase: "LTC-USD", kraken: "LTCUSD", geckoId: "litecoin" },
  { id: "toncoin", name: "Toncoin", symbol: "TON", coinbase: "TON-USD", geckoId: "the-open-network" },
  { id: "shiba-inu", name: "Shiba Inu", symbol: "SHIB", coinbase: "SHIB-USD", geckoId: "shiba-inu" },
  { id: "polkadot", name: "Polkadot", symbol: "DOT", coinbase: "DOT-USD", kraken: "DOTUSD", geckoId: "polkadot" },
  { id: "uniswap", name: "Uniswap", symbol: "UNI", coinbase: "UNI-USD", kraken: "UNIUSD", geckoId: "uniswap" },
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
  try {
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
  } catch (err) {
    console.warn("[crypto] icon mirror skipped", String(err));
    for (const coin of payload.coins) {
      coin.image = coin.image?.startsWith("/api/crypto/icon/") ? coin.image : null;
    }
  }
}

function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function fetchFromCoinbase(): Promise<CryptoPayload> {
  const results = await Promise.all(
    TOP20.map(async (meta, i) => {
      if (!meta.coinbase) return null;
      const res = await fetch(COINBASE_STATS(meta.coinbase), {
        headers: { accept: "application/json", "user-agent": "privchat-worker/1.0" },
      });
      if (!res.ok) return null;
      const stats = (await res.json()) as { open?: string; last?: string; volume?: string };
      const last = num(stats.last);
      const open = num(stats.open);
      const change =
        last != null && open != null && open !== 0 ? ((last - open) / open) * 100 : null;
      return {
        id: meta.id,
        rank: i + 1,
        name: meta.name,
        symbol: meta.symbol,
        image: null as string | null,
        priceUsd: last,
        change24hPct: change,
        marketCapUsd: null as number | null,
        volume24hUsd: num(stats.volume),
      } satisfies CryptoCoin;
    }),
  );
  const coins = results.filter(Boolean) as CryptoCoin[];
  if (coins.length < 10) throw new Error(`Coinbase returned only ${coins.length} products`);
  // Re-rank by our curated order among successful rows
  coins.forEach((c, idx) => {
    c.rank = idx + 1;
  });
  return { fetchedAt: Date.now(), source: "Coinbase Exchange", coins };
}

async function fetchFromKraken(): Promise<CryptoPayload> {
  const pairs = TOP20.map((t) => t.kraken).filter(Boolean) as string[];
  const url = `${KRAKEN_TICKER}?pair=${encodeURIComponent(pairs.join(","))}`;
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "privchat-worker/1.0" },
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const body = (await res.json()) as {
    error?: string[];
    result?: Record<string, { c?: string[]; o?: string; v?: string[] }>;
  };
  if (body.error?.length) throw new Error(`Kraken: ${body.error.join(",")}`);
  const result = body.result || {};
  // Kraken renames some pair keys; match by suffix / contained altname
  const coins: CryptoCoin[] = [];
  for (let i = 0; i < TOP20.length; i++) {
    const meta = TOP20[i];
    if (!meta.kraken) continue;
    let tick: { c?: string[]; o?: string; v?: string[] } | undefined = result[meta.kraken];
    if (!tick) {
      const hit = Object.entries(result).find(
        ([k]) => k === meta.kraken || k.endsWith(meta.kraken!) || k.includes(meta.symbol),
      );
      tick = hit?.[1];
    }
    if (!tick) continue;
    const last = num(tick.c?.[0]);
    const open = num(tick.o);
    const change =
      last != null && open != null && open !== 0 ? ((last - open) / open) * 100 : null;
    coins.push({
      id: meta.id,
      rank: coins.length + 1,
      name: meta.name,
      symbol: meta.symbol,
      image: null,
      priceUsd: last,
      change24hPct: change,
      marketCapUsd: null,
      volume24hUsd: num(tick.v?.[1]),
    });
  }
  if (coins.length < 8) throw new Error(`Kraken returned only ${coins.length} pairs`);
  return { fetchedAt: Date.now(), source: "Kraken", coins };
}

async function fetchFromCoinGecko(env: Env): Promise<CryptoPayload> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": "privchat-worker/1.0",
  };
  if (env.COINGECKO_API_KEY) headers["x-cg-demo-api-key"] = env.COINGECKO_API_KEY;
  const res = await fetch(COINGECKO_URL, { headers });
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 160);
    throw new Error(`CoinGecko HTTP ${res.status} ${snippet}`);
  }
  const rows = (await res.json()) as Array<{
    id: string;
    symbol: string;
    name: string;
    image?: string;
    current_price?: number | null;
    market_cap?: number | null;
    market_cap_rank?: number | null;
    total_volume?: number | null;
    price_change_percentage_24h?: number | null;
  }>;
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

async function fetchTop20(env: Env): Promise<CryptoPayload> {
  const providers: Array<[string, () => Promise<CryptoPayload>]> = [
    ["Coinbase Exchange", fetchFromCoinbase],
    ["Kraken", fetchFromKraken],
    ["CoinGecko", () => fetchFromCoinGecko(env)],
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


export interface MarketIndex {
  id: string;
  name: string;
  symbol: string;
  level: number | null;
  changePct: number | null;
  previousClose: number | null;
  currency: string | null;
  source: string;
}

interface IndexPayload {
  indexes: MarketIndex[];
  fetchedAt: number;
  source: string;
}

const YAHOO_INDEXES: Array<{ id: string; name: string; symbol: string; yahoo: string }> = [
  { id: "hsi", name: "Hang Seng Index", symbol: "HSI", yahoo: "^HSI" },
  { id: "spx", name: "S&P 500", symbol: "SPX", yahoo: "^GSPC" },
];

async function fetchYahooIndex(meta: (typeof YAHOO_INDEXES)[number]): Promise<MarketIndex> {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(meta.yahoo)}` +
    `?interval=1d&range=5d`;
  const res = await fetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": "privchat-worker/1.0",
    },
  });
  if (!res.ok) throw new Error(`Yahoo ${meta.symbol} HTTP ${res.status}`);
  const body = (await res.json()) as {
    chart?: {
      result?: Array<{
        meta?: {
          regularMarketPrice?: number;
          chartPreviousClose?: number;
          previousClose?: number;
          currency?: string;
        };
      }>;
      error?: { description?: string };
    };
  };
  const metaRow = body.chart?.result?.[0]?.meta;
  if (!metaRow?.regularMarketPrice) {
    throw new Error(body.chart?.error?.description || `Yahoo ${meta.symbol} missing price`);
  }
  const level = num(metaRow.regularMarketPrice);
  const previousClose = num(metaRow.chartPreviousClose ?? metaRow.previousClose);
  const changePct =
    level != null && previousClose != null && previousClose !== 0
      ? ((level - previousClose) / previousClose) * 100
      : null;
  return {
    id: meta.id,
    name: meta.name,
    symbol: meta.symbol,
    level,
    changePct,
    previousClose,
    currency: metaRow.currency || null,
    source: "Yahoo Finance",
  };
}

export async function refreshMarketIndexes(
  env: Env,
  trigger: string,
): Promise<{ ok: boolean; source?: string; error?: string }> {
  const attemptAt = Date.now();
  try {
    const indexes = await Promise.all(YAHOO_INDEXES.map(fetchYahooIndex));
    const payload: IndexPayload = {
      indexes,
      fetchedAt: Date.now(),
      source: "Yahoo Finance",
    };
    await writeRow(env, INDEX_CACHE_KEY, payload, payload.fetchedAt);
    await writeRow(
      env,
      INDEX_STATUS_KEY,
      { lastAttemptAt: attemptAt, lastError: null, lastSource: payload.source } satisfies CryptoStatus,
      attemptAt,
    );
    console.log(
      "[market-indexes] refreshed",
      JSON.stringify({ trigger, source: payload.source, n: indexes.length }),
    );
    return { ok: true, source: payload.source };
  } catch (err) {
    const message = String(err).slice(0, 800);
    console.error("[market-indexes] refresh failed", trigger, message);
    await writeRow(
      env,
      INDEX_STATUS_KEY,
      { lastAttemptAt: attemptAt, lastError: message, lastSource: "Yahoo Finance" } satisfies CryptoStatus,
      attemptAt,
    ).catch(() => undefined);
    return { ok: false, error: message };
  }
}

/** Pull prices into D1 (+ optional icon mirror). Called on-demand when cache is older than 1h. */
export async function refreshCryptoPrices(
  env: Env,
  trigger: string,
): Promise<{ ok: boolean; source?: string; error?: string }> {
  const attemptAt = Date.now();
  const prev = await readRow<CryptoStatus>(env, STATUS_KEY).catch(() => null);
  try {
    const payload = await fetchTop20(env);
    // Persist prices first so clients are not blocked on icon downloads.
    await writeRow(env, CACHE_KEY, payload, payload.fetchedAt);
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
    const message = String(err).slice(0, 800);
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
  // Allow refresh when cache missing/stale, with short backoff after a failure.
  const allowRefresh =
    needsRefresh &&
    (!status || !status.value.lastError || Date.now() - status.value.lastAttemptAt > FAILED_RETRY_GAP_MS || !cached);

  if (allowRefresh) {
    await refreshCryptoPrices(env, cached ? "on-demand:stale" : "on-demand:empty");
    cached = await readRow<CryptoPayload>(env, CACHE_KEY).catch(() => null);
    status = await readRow<CryptoStatus>(env, STATUS_KEY).catch(() => null);
  }

  if (!cached) return error("prices are being loaded, try again shortly", 503);

  const coins = cached.value.coins.map((c) => ({
    ...c,
    image: c.image?.startsWith("/api/crypto/icon/") ? c.image : null,
  }));

  let indexCached = await readRow<IndexPayload>(env, INDEX_CACHE_KEY).catch(() => null);
  let indexStatus = await readRow<CryptoStatus>(env, INDEX_STATUS_KEY).catch(() => null);
  const indexAge = indexCached ? Date.now() - indexCached.value.fetchedAt : Infinity;
  const indexNeedsRefresh = !indexCached || indexAge >= CRYPTO_CACHE_TTL_MS;
  const allowIndexRefresh =
    indexNeedsRefresh &&
    (!indexStatus ||
      !indexStatus.value.lastError ||
      Date.now() - indexStatus.value.lastAttemptAt > FAILED_RETRY_GAP_MS ||
      !indexCached);
  if (allowIndexRefresh) {
    await refreshMarketIndexes(env, indexCached ? "on-demand:stale" : "on-demand:empty");
    indexCached = await readRow<IndexPayload>(env, INDEX_CACHE_KEY).catch(() => null);
    indexStatus = await readRow<CryptoStatus>(env, INDEX_STATUS_KEY).catch(() => null);
  }

  return json({
    ...cached.value,
    coins,
    indexes: indexCached?.value.indexes || [],
    indexesSource: indexCached?.value.source || null,
    indexesFetchedAt: indexCached?.value.fetchedAt || null,
    indexesError: indexStatus?.value.lastError || null,
    refreshIntervalMinutes: CRYPTO_REFRESH_MINUTES,
    stale: Date.now() - cached.value.fetchedAt > STALE_AFTER_MS,
    lastAttemptAt: status?.value.lastAttemptAt ?? null,
    lastError: status?.value.lastError ?? null,
  });
}
