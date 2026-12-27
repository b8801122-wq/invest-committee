/**
 * Unified Isolate-Memory + Cloudflare `cf.cacheTtl` JSON fetch cache.
 *
 * Why not `caches.default`?
 * On Cloudflare Workers `*.workers.dev` subdomains, `caches.default` is a silent no-op.
 * Combining a bounded isolate-level TTL Map with `fetch(..., { cf: { cacheTtl } })` works
 * reliably on BOTH `workers.dev` and custom domains, and lets `get_stock_snapshot`,
 * `batch_watchlist_check`, `sec-edgar`, `tw-institutional`, and `finmind` share warm
 * upstream payloads across consecutive MCP requests.
 */

const MAX_CACHE_ENTRIES = 240;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const isolateJsonCache = new Map<string, CacheEntry<unknown>>();
const inflightRequests = new Map<string, Promise<unknown>>();

export function clearEdgeJsonCache(): void {
  isolateJsonCache.clear();
  inflightRequests.clear();
}

export function getEdgeJsonCacheSize(): number {
  return isolateJsonCache.size;
}

export function getCachedValue<T>(key: string): T | undefined {
  const entry = isolateJsonCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    isolateJsonCache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

export function setCachedValue<T>(key: string, value: T, ttlSec: number): void {
  const now = Date.now();
  if (isolateJsonCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of isolateJsonCache.entries()) {
      if (v.expiresAt <= now) isolateJsonCache.delete(k);
    }
    if (isolateJsonCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = isolateJsonCache.keys().next().value;
      if (oldestKey !== undefined) isolateJsonCache.delete(oldestKey);
    }
  }
  isolateJsonCache.set(key, { value, expiresAt: now + ttlSec * 1000 });
}

type WorkersRequestInit = RequestInit & {
  cf?: { cacheTtl?: number; cacheEverything?: boolean };
};

export interface FetchJsonCachedOptions {
  ttlSec: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Optional custom cache key (defaults to `url`). Useful when auth headers differ. */
  cacheKey?: string;
}

/**
 * Fetches JSON with:
 * 1. Bounded isolate-level TTL cache (works on `workers.dev` + Node tests)
 * 2. Single-flight deduplication for concurrent identical URLs in the same request
 * 3. Cloudflare edge caching via `cf: { cacheTtl, cacheEverything: true }`
 */
export async function fetchJsonUnifiedCached<T>(
  url: string,
  options: FetchJsonCachedOptions,
): Promise<T> {
  const key = options.cacheKey ?? url;
  const hit = getCachedValue<T>(key);
  if (hit !== undefined) return hit;

  const inflight = inflightRequests.get(key);
  if (inflight) return (await inflight) as T;

  const promise = (async () => {
    const init: WorkersRequestInit = {
      headers: {
        Accept: "application/json",
        ...(options.headers ?? {}),
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 7500),
      cf: { cacheTtl: options.ttlSec, cacheEverything: true },
    };
    const response = await fetch(url, init);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
    }
    const parsed = (await response.json()) as T;
    setCachedValue(key, parsed, options.ttlSec);
    return parsed;
  })();

  inflightRequests.set(key, promise);
  try {
    return await promise;
  } finally {
    inflightRequests.delete(key);
  }
}
