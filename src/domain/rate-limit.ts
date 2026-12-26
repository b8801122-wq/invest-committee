/**
 * Lightweight bounded sliding-window rate limiter for public unauthenticated Worker endpoints.
 * Protects Cloudflare Workers free quota against runaway client loops or scrapers.
 * Note: Enforced per Worker isolate; for strict global limits across POPs, pair with Cloudflare WAF Rate Limiting Rules.
 */

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxKeys: number;

  constructor(maxKeys = 1000) {
    this.maxKeys = maxKeys;
  }

  check(key: string, limitPerMinute: number, nowMs = Date.now()): RateLimitDecision {
    if (limitPerMinute <= 0) {
      return { allowed: true, limit: 0, remaining: 0, retryAfterSeconds: 0 };
    }

    const windowMs = 60_000;
    const cutoff = nowMs - windowMs;
    const prev = this.hits.get(key) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= limitPerMinute) {
      const oldest = recent[0] ?? nowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
      this.hits.set(key, recent);
      return {
        allowed: false,
        limit: limitPerMinute,
        remaining: 0,
        retryAfterSeconds,
      };
    }

    recent.push(nowMs);
    this.hits.set(key, recent);

    // Bounded memory eviction if too many unique IPs accumulate
    if (this.hits.size > this.maxKeys) {
      for (const [k, timestamps] of this.hits.entries()) {
        const alive = timestamps.filter((ts) => ts > cutoff);
        if (alive.length === 0) {
          this.hits.delete(k);
        } else {
          this.hits.set(k, alive);
        }
        if (this.hits.size <= this.maxKeys) break;
      }
      if (this.hits.size > this.maxKeys) {
        const firstKey = this.hits.keys().next().value;
        if (firstKey !== undefined) this.hits.delete(firstKey);
      }
    }

    return {
      allowed: true,
      limit: limitPerMinute,
      remaining: Math.max(0, limitPerMinute - recent.length),
      retryAfterSeconds: 0,
    };
  }

  reset(): void {
    this.hits.clear();
  }
}
