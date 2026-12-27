/**
 * Zero-delay Taiwan real-time quotes (TWSE MIS API, inspired by lovebuizel/stock-tab-spy)
 * and Traditional Chinese stock news via Google News RSS (inspired by Clementtang/marketvue).
 *
 * 100% free, keyless, and Cloudflare Workers compatible:
 * - Single HTTP batch request for multiple TWSE + TPEx stocks + TAIEX (`tse_t00.tw`)
 * - Handles pre-open / closing auction `z === "-"` via best-bid / best-ask / prev-close fallback
 * - Computes 5-level bid/ask spread % for intraday liquidity & day-trading slippage checks
 * - Zero-dependency RSS parser for Google News `hl=zh-TW&gl=TW`
 */

import type { YahooNewsHeadline } from "./yahoo-client.js";

const FETCH_TIMEOUT_MS = 7000;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MIS_SESSION_TTL_MS = 300_000; // 5 minutes
const MIS_QUOTE_CACHE_TTL_MS = 10_000; // 10 seconds
const GNEWS_CACHE_TTL_MS = 600_000; // 10 minutes

let cachedMisCookie: { value: string; expiresAt: number } | null = null;
const quoteCache = new Map<string, { value: TwRealtimeQuote; expiresAt: number }>();
const newsCache = new Map<string, { value: YahooNewsHeadline[]; expiresAt: number }>();

export function clearTwRealtimeCaches(): void {
  cachedMisCookie = null;
  quoteCache.clear();
  newsCache.clear();
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round3(n: number): number {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

function parsePrice(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s || s === "-" || s === "--") return null;
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function parseIntOrNull(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
  if (typeof raw === "string") {
    const s = raw.replace(/,/g, "").trim();
    if (!s || s === "-") return null;
    const n = Number(s);
    return Number.isFinite(n) ? Math.round(n) : null;
  }
  return null;
}

function parseOrderBookTop(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  for (const token of raw.split("_")) {
    const p = parsePrice(token);
    if (p != null) return p;
  }
  return null;
}

export interface TwRealtimeQuote {
  code: string;
  name: string | null;
  exchange: "TWSE" | "TPEx" | "INDEX";
  date: string | null;
  time_taipei: string | null;
  price: number | null;
  price_basis: "last_trade" | "best_bid" | "best_ask" | "prev_close" | "unavailable";
  previous_close: number | null;
  change_pct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  limit_up: number | null;
  limit_down: number | null;
  volume_lots: number | null;
  best_bid: number | null;
  best_ask: number | null;
  bid_ask_spread_pct: number | null;
  spread_warning: string | null;
  source: string;
}

export interface RawTwMisRow {
  c?: string; // code
  n?: string; // name
  ex?: string; // tse / otc
  d?: string; // YYYYMMDD
  t?: string; // HH:MM:SS
  z?: string; // last trade price
  y?: string; // previous close
  o?: string; // open
  h?: string; // high
  l?: string; // low
  u?: string; // limit up
  w?: string; // limit down
  v?: string; // volume in lots (張)
  b?: string; // 5-level bid prices separated by _
  a?: string; // 5-level ask prices separated by _
}

/**
 * Pure parser for a single TWSE MIS `getStockInfo.jsp` `msgArray` entry.
 * Handles auction `z === "-"` gracefully via best-bid / best-ask / prev-close fallback.
 */
export function parseTwMisQuoteRow(row: RawTwMisRow): TwRealtimeQuote | null {
  const code = row.c?.trim();
  if (!code) return null;

  const prevClose = parsePrice(row.y);
  const lastTrade = parsePrice(row.z);
  const bestBid = parseOrderBookTop(row.b);
  const bestAsk = parseOrderBookTop(row.a);

  let price: number | null = null;
  let priceBasis: TwRealtimeQuote["price_basis"] = "unavailable";
  if (lastTrade != null) {
    price = round2(lastTrade);
    priceBasis = "last_trade";
  } else if (bestBid != null) {
    price = round2(bestBid);
    priceBasis = "best_bid";
  } else if (bestAsk != null) {
    price = round2(bestAsk);
    priceBasis = "best_ask";
  } else if (prevClose != null) {
    price = round2(prevClose);
    priceBasis = "prev_close";
  }

  const changePct =
    price != null && prevClose != null && prevClose > 0
      ? round2(((price - prevClose) / prevClose) * 100)
      : null;

  let spreadPct: number | null = null;
  let spreadWarning: string | null = null;
  if (bestBid != null && bestAsk != null && bestAsk >= bestBid) {
    const mid = (bestBid + bestAsk) / 2;
    if (mid > 0) {
      spreadPct = round3(((bestAsk - bestBid) / mid) * 100);
      if (spreadPct >= 0.5) {
        spreadWarning = `⚠️ 買賣五檔價差偏寬 (${spreadPct}%)，盤中當沖須留意滑價風險`;
      }
    }
  }

  const rawDate = row.d?.replace(/[^\d]/g, "") ?? "";
  const isoDate =
    rawDate.length === 8
      ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
      : null;

  const exRaw = row.ex?.toLowerCase();
  const exchange: TwRealtimeQuote["exchange"] =
    code === "t00" ? "INDEX" : exRaw === "otc" ? "TPEx" : "TWSE";

  return {
    code,
    name: row.n?.trim() || null,
    exchange,
    date: isoDate,
    time_taipei: row.t?.trim() || null,
    price,
    price_basis: priceBasis,
    previous_close: prevClose != null ? round2(prevClose) : null,
    change_pct: changePct,
    open: parsePrice(row.o) != null ? round2(parsePrice(row.o)!) : null,
    high: parsePrice(row.h) != null ? round2(parsePrice(row.h)!) : null,
    low: parsePrice(row.l) != null ? round2(parsePrice(row.l)!) : null,
    limit_up: parsePrice(row.u) != null ? round2(parsePrice(row.u)!) : null,
    limit_down: parsePrice(row.w) != null ? round2(parsePrice(row.w)!) : null,
    volume_lots: parseIntOrNull(row.v),
    best_bid: bestBid != null ? round2(bestBid) : null,
    best_ask: bestAsk != null ? round2(bestAsk) : null,
    bid_ask_spread_pct: spreadPct,
    spread_warning: spreadWarning,
    source: "TWSE MIS 即時報價",
  };
}

async function getMisSessionCookie(): Promise<string> {
  if (cachedMisCookie && Date.now() < cachedMisCookie.expiresAt) {
    return cachedMisCookie.value;
  }
  try {
    const res = await fetch("https://mis.twse.com.tw/stock/", {
      headers: { "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(4000),
    });
    const headersAny = res.headers as Headers & { getSetCookie?: () => string[] };
    const setCookies =
      typeof headersAny.getSetCookie === "function"
        ? headersAny.getSetCookie()
        : [res.headers.get("set-cookie")].filter((c): c is string => Boolean(c));
    const cookie = setCookies
      .map((c) => c.split(";")[0]?.trim())
      .filter(Boolean)
      .join("; ");
    cachedMisCookie = { value: cookie, expiresAt: Date.now() + MIS_SESSION_TTL_MS };
    return cookie;
  } catch {
    return "";
  }
}

export interface TwMisTarget {
  code: string; // e.g. "2330", "6488", "0050", "t00"
  marketKind?: "tse" | "otc" | "auto";
}

/**
 * Fetches zero-delay TWSE/TPEx real-time quotes + 5-level bid/ask for 1..N Taiwan targets
 * in a SINGLE HTTP batch call to `mis.twse.com.tw/stock/api/getStockInfo.jsp`.
 */
export async function fetchTwMisRealtimeQuotes(
  targets: TwMisTarget[],
): Promise<Map<string, TwRealtimeQuote>> {
  const result = new Map<string, TwRealtimeQuote>();
  if (targets.length === 0) return result;

  const now = Date.now();
  const toFetch: TwMisTarget[] = [];
  for (const t of targets) {
    const code = t.code.replace(/\.(TW|TWO)$/i, "").trim();
    if (!code) continue;
    const hit = quoteCache.get(code);
    if (hit && now < hit.expiresAt) {
      result.set(code, hit.value);
    } else {
      toFetch.push({ code, marketKind: t.marketKind ?? "auto" });
    }
  }

  if (toFetch.length === 0) return result;

  const exChTokens: string[] = [];
  for (const t of toFetch) {
    if (t.code === "t00") {
      exChTokens.push("tse_t00.tw");
    } else if (t.marketKind === "tse") {
      exChTokens.push(`tse_${t.code}.tw`);
    } else if (t.marketKind === "otc") {
      exChTokens.push(`otc_${t.code}.tw`);
    } else {
      exChTokens.push(`tse_${t.code}.tw`, `otc_${t.code}.tw`);
    }
  }

  const uniqueTokens = [...new Set(exChTokens)];
  const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${encodeURIComponent(uniqueTokens.join("|"))}&json=1&delay=0`;

  try {
    const cookie = await getMisSessionCookie();
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Referer: "https://mis.twse.com.tw/stock/fibest.jsp",
      Accept: "application/json, text/plain, */*",
    };
    if (cookie) headers.Cookie = cookie;

    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return result;

    const json = (await res.json()) as { msgArray?: RawTwMisRow[] };
    for (const row of json.msgArray ?? []) {
      const parsed = parseTwMisQuoteRow(row);
      if (!parsed || parsed.price == null) continue;
      quoteCache.set(parsed.code, {
        value: parsed,
        expiresAt: Date.now() + MIS_QUOTE_CACHE_TTL_MS,
      });
      result.set(parsed.code, parsed);
    }
  } catch {
    // Graceful degradation: caller retains Yahoo/TWSE baseline price
  }

  return result;
}

// ---------- M2: Traditional Chinese Google News RSS (inspired by marketvue) ----------

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .trim();
}

/**
 * Pure zero-dependency parser for Google News RSS XML (`hl=zh-TW&gl=TW`).
 */
export function parseGoogleNewsRssXml(xml: string, limit = 4): YahooNewsHeadline[] {
  const items = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) ?? [];
  const results: YahooNewsHeadline[] = [];
  const seenTitles = new Set<string>();

  for (const item of items) {
    if (results.length >= limit) break;
    const rawTitle = item.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
    if (!rawTitle) continue;
    const fullTitle = decodeHtmlEntities(rawTitle);
    if (!fullTitle) continue;

    // Google News titles typically end with " - PublisherName"
    const sourceTag = item.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1];
    let publisher = sourceTag ? decodeHtmlEntities(sourceTag) : null;
    let title = fullTitle;
    if (!publisher && fullTitle.includes(" - ")) {
      const idx = fullTitle.lastIndexOf(" - ");
      title = fullTitle.slice(0, idx).trim();
      publisher = fullTitle.slice(idx + 3).trim() || null;
    } else if (publisher && fullTitle.endsWith(` - ${publisher}`)) {
      title = fullTitle.slice(0, fullTitle.length - publisher.length - 3).trim();
    }

    const dedupeKey = title.toLowerCase();
    if (seenTitles.has(dedupeKey)) continue;
    seenTitles.add(dedupeKey);

    const rawPubDate = item.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1];
    let publishedAt: string | null = null;
    if (rawPubDate) {
      const ms = Date.parse(decodeHtmlEntities(rawPubDate));
      if (Number.isFinite(ms)) {
        publishedAt = new Date(ms).toISOString().slice(0, 10);
      }
    }

    const rawLink = item.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1];
    const decodedLink = rawLink ? decodeHtmlEntities(rawLink) : null;
    // Omit bloated opaque Google News redirect URLs (~500 chars each) to preserve LLM context budget
    const link =
      decodedLink &&
      decodedLink.length <= 160 &&
      !decodedLink.includes("news.google.com/rss/articles/")
        ? decodedLink
        : null;

    results.push({
      title,
      publisher,
      published_at: publishedAt,
      link,
    });
  }

  return results;
}

type WorkersRequestInit = RequestInit & {
  cf?: { cacheTtl?: number; cacheEverything?: boolean };
};

export async function fetchGoogleNewsZhTw(
  query: string,
  limit = 4,
): Promise<YahooNewsHeadline[]> {
  const q = query.trim();
  if (!q) return [];

  const cacheKey = `${q}:${limit}`;
  const hit = newsCache.get(cacheKey);
  if (hit && Date.now() < hit.expiresAt) {
    return hit.value;
  }

  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;
  try {
    const init: WorkersRequestInit = {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/rss+xml, application/xml, text/xml, */*",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      cf: { cacheTtl: 600, cacheEverything: true },
    };
    const res = await fetch(url, init);
    if (!res.ok) return [];
    const xml = await res.text();
    const parsed = parseGoogleNewsRssXml(xml, limit);
    newsCache.set(cacheKey, { value: parsed, expiresAt: Date.now() + GNEWS_CACHE_TTL_MS });
    return parsed;
  } catch {
    return [];
  }
}
