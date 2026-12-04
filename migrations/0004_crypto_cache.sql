-- Worker-side cache for proxied third-party responses (Cache API is a no-op on workers.dev)
CREATE TABLE api_cache (
  cache_key TEXT PRIMARY KEY NOT NULL,
  payload TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
