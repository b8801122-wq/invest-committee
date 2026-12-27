/**
 * Resilient Yahoo Finance client for Cloudflare Workers runtime (inspired by ranaroussi/yfinance).
 *
 * Key stability & accuracy capabilities:
 * - Dual-host failover (query1 <-> query2) with short backoff retry on 429/5xx/timeouts.
 * - Bounded isolate-level TTL memory cache + single-flight cookie/crumb authentication.
 * - Split & dividend auto-adjustment via `adjclose` (`events=div,split`), exchange-local
 *   timezone date formatting (`exchangeTimezoneName`), and basic OHLCV candle repair.
 * - `v10/finance/quoteSummary` for Wall Street analyst consensus, valuation (with sanity guards),
 *   upcoming earnings/ex-dividend catalysts, and ETF expense ratio / top holdings.
 * - `v1/finance/search` for ticker disambiguation suggestions and recent news headlines.
 */

import type { OhlcvBar } from "./indicators.js";

const YAHOO_HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"] as const;
const FETCH_TIMEOUT_MS = 7500;
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CHART_CACHE_TTL_MS = 180_000; // 3 minutes
const SUMMARY_CACHE_TTL_MS = 600_000; // 10 minutes
const SEARCH_CACHE_TTL_MS = 600_000; // 10 minutes
const CRUMB_CACHE_TTL_MS = 1_800_000; // 30 minutes
const MAX_CACHE_ENTRIES = 300;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const memoryCache = new Map<string, CacheEntry<unknown>>();
let hostCursor = 0;

interface YahooAuthSession {
  cookie: string;
  crumb: string;
  expiresAt: number;
}

let cachedAuth: YahooAuthSession | null = null;
let inflightAuthPromise: Promise<YahooAuthSession | null> | null = null;

export function clearYahooCaches(): void {
  memoryCache.clear();
  cachedAuth = null;
  inflightAuthPromise = null;
  hostCursor = 0;
}

function getCached<T>(key: string): T | undefined {
  const entry = memoryCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    memoryCache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlMs: number): void {
  if (memoryCache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of memoryCache.entries()) {
      if (v.expiresAt <= now) memoryCache.delete(k);
    }
    if (memoryCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey !== undefined) memoryCache.delete(oldestKey);
    }
  }
  memoryCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round4(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function extractRawNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (val && typeof val === "object" && "raw" in val) {
    const raw = (val as { raw?: unknown }).raw;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  }
  if (typeof val === "string") {
    const cleaned = val.replace(/,/g, "").trim();
    if (!cleaned || cleaned === "-" || cleaned === "N/A") return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function extractFmtString(val: unknown): string | null {
  if (typeof val === "string" && val.trim()) return val.trim();
  if (val && typeof val === "object" && "fmt" in val) {
    const fmt = (val as { fmt?: unknown }).fmt;
    if (typeof fmt === "string" && fmt.trim()) return fmt.trim();
  }
  return null;
}

/**
 * Formats a Unix epoch timestamp (seconds) into YYYY-MM-DD in the exchange's local timezone.
 * Eliminates UTC day-shift bugs for Asia/Taipei and America/New_York trading sessions.
 */
export function formatTimestampInTimezone(epochSec: number, timezone?: string | null): string {
  const date = new Date(epochSec * 1000);
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
      // Fallback to UTC below
    }
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Fetches a Yahoo Finance JSON path with dual-host failover (query1 <-> query2) and short retry.
 */
export async function fetchYahooJsonWithFailover<T>(
  pathWithQuery: string,
  options?: { cookie?: string; timeoutMs?: number },
): Promise<{ status: number; data: T | null; host: string; error?: string }> {
  const timeoutMs = options?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const startIdx = hostCursor++ % YAHOO_HOSTS.length;
  const orderedHosts = [
    YAHOO_HOSTS[startIdx]!,
    YAHOO_HOSTS[(startIdx + 1) % YAHOO_HOSTS.length]!,
  ];

  let lastStatus = 0;
  let lastError = "";
  let lastHost: string = orderedHosts[0]!;

  for (let attempt = 0; attempt < orderedHosts.length; attempt++) {
    const host = orderedHosts[attempt]!;
    lastHost = host;
    const url = `https://${host}${pathWithQuery}`;
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json",
    };
    if (options?.cookie) {
      headers.Cookie = options.cookie;
    }

    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = res.status;

      if (res.ok) {
        const json = (await res.json()) as T;
        return { status: res.status, data: json, host };
      }

      lastError = `HTTP ${res.status} from ${host}`;
      // Do not retry deterministic client errors (except 429 rate limit)
      if (!isRetryableStatus(res.status)) {
        return { status: res.status, data: null, host, error: lastError };
      }
    } catch (err) {
      lastStatus = 0;
      lastError = `${host}: ${err instanceof Error ? err.message : String(err)}`;
    }

    if (attempt < orderedHosts.length - 1) {
      await sleep(200);
    }
  }

  return { status: lastStatus, data: null, host: lastHost, error: lastError };
}

// ---------- Adjusted History & Candle Repair ----------

export interface RawYahooChartResultNode {
  meta?: {
    symbol?: string;
    instrumentType?: string;
    currency?: string;
    exchangeName?: string;
    exchangeTimezoneName?: string;
    shortName?: string;
    longName?: string;
    regularMarketPrice?: number;
    chartPreviousClose?: number;
    previousClose?: number;
    fiftyTwoWeekHigh?: number;
    fiftyTwoWeekLow?: number;
  };
  timestamp?: number[];
  indicators?: {
    quote?: Array<{
      open?: Array<number | null>;
      high?: Array<number | null>;
      low?: Array<number | null>;
      close?: Array<number | null>;
      volume?: Array<number | null>;
    }>;
    adjclose?: Array<{
      adjclose?: Array<number | null>;
    }>;
  };
  events?: {
    splits?: Record<string, unknown>;
    dividends?: Record<string, unknown>;
  };
}

export interface RawYahooChartResponse {
  chart?: {
    result?: RawYahooChartResultNode[];
    error?: { code?: string; description?: string } | null;
  };
}

export interface YahooChartResult {
  yahoo_symbol: string;
  instrument_type: string | null;
  currency: string | null;
  exchange_name: string | null;
  exchange_timezone: string | null;
  short_name: string | null;
  current_price: number | null;
  previous_close: number | null;
  change_pct: number | null;
  fifty_two_week_high: number | null;
  fifty_two_week_low: number | null;
  latest_date: string | null;
  latest_volume: number | null;
  latest_turnover_estimate: number | null;
  adjusted: boolean;
  splits_in_range: number;
  dividends_in_range: number;
  historical: OhlcvBar[];
  data_source: string;
}

/**
 * Pure parser: converts a Yahoo Finance v8 chart node into split/dividend-adjusted,
 * timezone-aligned, candle-repaired OHLCV bars.
 */
export function parseYahooChartNode(
  node: RawYahooChartResultNode,
  fallbackSymbol: string,
): YahooChartResult | null {
  const meta = node.meta ?? {};
  const tz = meta.exchangeTimezoneName ?? null;
  const timestamps = node.timestamp ?? [];
  const quote = node.indicators?.quote?.[0];
  const opens = quote?.open ?? [];
  const highs = quote?.high ?? [];
  const lows = quote?.low ?? [];
  const closes = quote?.close ?? [];
  const volumes = quote?.volume ?? [];
  const adjCloses = node.indicators?.adjclose?.[0]?.adjclose ?? [];

  const byDate = new Map<string, OhlcvBar>();
  let appliedAdjCount = 0;

  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const o = opens[i];
    const h = highs[i];
    const l = lows[i];
    const c = closes[i];
    const v = volumes[i];

    // Basic candle repair: drop missing or non-positive bars
    if (
      ts == null ||
      o == null ||
      h == null ||
      l == null ||
      c == null ||
      !Number.isFinite(o) ||
      !Number.isFinite(h) ||
      !Number.isFinite(l) ||
      !Number.isFinite(c) ||
      o <= 0 ||
      h <= 0 ||
      l <= 0 ||
      c <= 0
    ) {
      continue;
    }

    // Apply split/dividend auto-adjustment ratio when valid adjclose exists
    let adjRatio = 1;
    const adjC = adjCloses[i];
    if (adjC != null && Number.isFinite(adjC) && adjC > 0) {
      const candidateRatio = adjC / c;
      if (
        Number.isFinite(candidateRatio) &&
        candidateRatio > 0.001 &&
        candidateRatio < 1000
      ) {
        adjRatio = candidateRatio;
        if (Math.abs(adjRatio - 1) > 1e-6) appliedAdjCount++;
      }
    }

    const adjO = round2(o * adjRatio);
    const adjCVal = round2(c * adjRatio);
    const rawAdjH = round2(h * adjRatio);
    const rawAdjL = round2(l * adjRatio);
    // Repair inverted/inconsistent high-low bounds
    const adjH = Math.max(adjO, adjCVal, rawAdjH, rawAdjL);
    const adjL = Math.min(adjO, adjCVal, rawAdjH, rawAdjL);
    const vol = v != null && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;

    const dateStr = formatTimestampInTimezone(ts, tz);
    const existing = byDate.get(dateStr);
    // Deduplicate same trading day: prefer newer bar unless it has 0 volume while existing has volume
    if (!existing || vol > 0 || existing.volume === 0) {
      byDate.set(dateStr, {
        date: dateStr,
        open: adjO,
        high: adjH,
        low: adjL,
        close: adjCVal,
        volume: vol,
      });
    }
  }

  const rawDeduped = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (rawDeduped.length === 0) return null;
  const deduped = repairIsolatedPriceSpikes(rawDeduped);

  const latestBar = deduped[deduped.length - 1]!;
  const prevBar = deduped.length >= 2 ? deduped[deduped.length - 2] : undefined;
  const currentPrice = extractRawNumber(meta.regularMarketPrice) ?? latestBar.close;
  const prevClose =
    prevBar?.close ??
    extractRawNumber(meta.previousClose) ??
    extractRawNumber(meta.chartPreviousClose);
  const changePct =
    currentPrice != null && prevClose != null && prevClose > 0
      ? round2(((currentPrice - prevClose) / prevClose) * 100)
      : null;
  const turnoverEst =
    currentPrice != null && latestBar.volume > 0
      ? Math.round(currentPrice * latestBar.volume)
      : null;

  const splitsCount = Object.keys(node.events?.splits ?? {}).length;
  const dividendsCount = Object.keys(node.events?.dividends ?? {}).length;
  const adjusted = adjCloses.some((x) => x != null && Number.isFinite(x) && x > 0) || appliedAdjCount > 0;
  const resolvedSym = meta.symbol ?? fallbackSymbol;

  return {
    yahoo_symbol: resolvedSym,
    instrument_type: meta.instrumentType ?? null,
    currency: meta.currency ?? null,
    exchange_name: meta.exchangeName ?? null,
    exchange_timezone: tz,
    short_name: meta.shortName ?? meta.longName ?? null,
    current_price: currentPrice != null ? round2(currentPrice) : null,
    previous_close: prevClose != null ? round2(prevClose) : null,
    change_pct: changePct,
    fifty_two_week_high:
      extractRawNumber(meta.fiftyTwoWeekHigh) != null
        ? round2(extractRawNumber(meta.fiftyTwoWeekHigh)!)
        : null,
    fifty_two_week_low:
      extractRawNumber(meta.fiftyTwoWeekLow) != null
        ? round2(extractRawNumber(meta.fiftyTwoWeekLow)!)
        : null,
    latest_date: latestBar.date,
    latest_volume: latestBar.volume,
    latest_turnover_estimate: turnoverEst,
    adjusted,
    splits_in_range: splitsCount,
    dividends_in_range: dividendsCount,
    historical: deduped,
    data_source: `Yahoo Finance v8 (${resolvedSym}${adjusted ? ", 還原權息" : ""})`,
  };
}

/**
 * F2 (inspired by yfinance _repair_unit_mixups):
 * Repairs isolated single-bar 100x or 0.01x currency/unit mixup glitches where neighboring
 * trading days agree within 2x but the middle bar jumped ~100x or dropped ~0.01x and reverted.
 */
export function repairIsolatedPriceSpikes(bars: OhlcvBar[]): OhlcvBar[] {
  if (bars.length < 3) return bars;
  const out = bars.map((b) => ({ ...b }));

  for (let i = 1; i < out.length - 1; i++) {
    const prev = out[i - 1]!;
    const curr = out[i]!;
    const next = out[i + 1]!;
    if (prev.close <= 0 || next.close <= 0 || curr.close <= 0) continue;

    // Ensure neighbors are consistent (not a real split or trading halt gap)
    const neighborRatio = Math.max(prev.close, next.close) / Math.min(prev.close, next.close);
    if (neighborRatio > 2) continue;

    const ref = (prev.close + next.close) / 2;
    const ratio = curr.close / ref;
    let scale = 1;
    if (ratio >= 50 && ratio <= 200) {
      scale = 0.01;
    } else if (ratio >= 0.005 && ratio <= 0.02) {
      scale = 100;
    }

    if (scale !== 1) {
      const o = round2(curr.open * scale);
      const h = round2(curr.high * scale);
      const l = round2(curr.low * scale);
      const c = round2(curr.close * scale);
      out[i] = {
        ...curr,
        open: o,
        high: Math.max(o, h, l, c),
        low: Math.min(o, h, l, c),
        close: c,
      };
    }
  }

  return out;
}

export async function fetchYahooChartResilient(
  yahooCandidates: string[],
  range: "3mo" | "6mo" | "1y" | "2y" = "1y",
): Promise<{ data: YahooChartResult | null; errors: string[] }> {
  const errors: string[] = [];

  for (const candidate of yahooCandidates) {
    const cacheKey = `chart:${candidate.toUpperCase()}:${range}`;
    const hit = getCached<YahooChartResult>(cacheKey);
    if (hit) {
      return { data: hit, errors };
    }

    const path = `/v8/finance/chart/${encodeURIComponent(candidate)}?range=${range}&interval=1d&events=div,split`;
    const res = await fetchYahooJsonWithFailover<RawYahooChartResponse>(path);
    if (!res.data) {
      errors.push(`${candidate}: ${res.error ?? `HTTP ${res.status}`}`);
      continue;
    }

    const node = res.data.chart?.result?.[0];
    if (!node) {
      errors.push(`${candidate}: Yahoo Finance 無此標的資料`);
      continue;
    }

    const parsed = parseYahooChartNode(node, candidate);
    if (!parsed) {
      errors.push(`${candidate}: Yahoo Finance 回傳有效 K 線筆數為 0`);
      continue;
    }

    setCached(cacheKey, parsed, CHART_CACHE_TTL_MS);
    return { data: parsed, errors };
  }

  return { data: null, errors };
}

// ---------- Cookie + Crumb Auth (Single-Flight + Dual-Track Fallback) ----------

function extractCookieHeader(headers: Headers): string {
  const headersAny = headers as Headers & { getSetCookie?: () => string[] };
  const setCookies =
    typeof headersAny.getSetCookie === "function"
      ? headersAny.getSetCookie()
      : [headers.get("set-cookie")].filter((c): c is string => Boolean(c));

  return setCookies
    .map((c) => c.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

async function fetchCrumbWithCookie(cookieHeader: string): Promise<string | null> {
  for (const host of YAHOO_HOSTS) {
    try {
      const crumbRes = await fetch(`https://${host}/v1/test/getcrumb`, {
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Cookie: cookieHeader,
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!crumbRes.ok) continue;
      const crumb = (await crumbRes.text()).trim();
      if (
        crumb &&
        crumb.length > 0 &&
        crumb.length < 64 &&
        !crumb.includes("Too Many") &&
        !crumb.includes("<")
      ) {
        return crumb;
      }
    } catch {
      // Try next host
    }
  }
  return null;
}

async function mintYahooAuthSession(): Promise<YahooAuthSession | null> {
  // F1 (inspired by yfinance/data.py): dual-track cookie harvesting for global edge PoP resilience
  const cookieEndpoints = ["https://fc.yahoo.com", "https://finance.yahoo.com/quote/AAPL"];

  for (const cookieUrl of cookieEndpoints) {
    try {
      const cookieRes = await fetch(cookieUrl, {
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      const cookieHeader = extractCookieHeader(cookieRes.headers);
      if (!cookieHeader) continue;

      const crumb = await fetchCrumbWithCookie(cookieHeader);
      if (crumb) {
        const session: YahooAuthSession = {
          cookie: cookieHeader,
          crumb,
          expiresAt: Date.now() + CRUMB_CACHE_TTL_MS,
        };
        cachedAuth = session;
        return session;
      }
    } catch {
      // Fall through to next cookie endpoint
    }
  }

  return null;
}

async function getYahooAuthSession(forceRefresh = false): Promise<YahooAuthSession | null> {
  if (!forceRefresh && cachedAuth && Date.now() < cachedAuth.expiresAt) {
    return cachedAuth;
  }
  if (forceRefresh) {
    cachedAuth = null;
  }
  if (inflightAuthPromise) {
    return inflightAuthPromise;
  }
  inflightAuthPromise = mintYahooAuthSession().finally(() => {
    inflightAuthPromise = null;
  });
  return inflightAuthPromise;
}

// ---------- Yahoo v10 quoteSummary (Valuation + Consensus + Events + ETF) ----------

export interface YahooQuoteSummaryResult {
  extended_hours: {
    market_state: string | null;
    pre_market_price: number | null;
    pre_market_change_pct: number | null;
    post_market_price: number | null;
    post_market_change_pct: number | null;
  };
  valuation: {
    trailing_pe: number | null;
    forward_pe: number | null;
    price_to_book: number | null;
    peg_ratio: number | null;
    ev_to_ebitda: number | null;
    dividend_yield_pct: number | null;
    beta: number | null;
    market_cap: number | null;
    roe_pct: number | null;
    profit_margin_pct: number | null;
  };
  analyst_consensus: {
    recommendation_key: string | null;
    recommendation_mean: number | null;
    analyst_count: number | null;
    target_low: number | null;
    target_mean: number | null;
    target_high: number | null;
    upside_to_mean_pct: number | null;
    institutions_held_pct: number | null;
    insiders_held_pct: number | null;
    short_pct_of_float: number | null;
  };
  earnings_intelligence: {
    recent_4q_surprises: Array<{
      quarter: string;
      eps_actual: number | null;
      eps_estimate: number | null;
      surprise_pct: number | null;
    }>;
    beat_count_4q: number;
    miss_count_4q: number;
    current_year_eps_growth_pct: number | null;
    next_year_eps_growth_pct: number | null;
    revisions_30d_up: number | null;
    revisions_30d_down: number | null;
    revision_momentum: string | null;
    recent_upgrades_downgrades: Array<{
      date: string;
      firm: string;
      to_grade: string;
      action: string;
    }>;
  } | null;
  events: {
    next_earnings_date: string | null;
    days_to_earnings: number | null;
    is_earnings_imminent: boolean;
    ex_dividend_date: string | null;
  };
  etf_profile: {
    category: string | null;
    family: string | null;
    expense_ratio_pct: number | null;
    top_holdings: Array<{
      symbol: string;
      name: string;
      weight_pct: number;
    }>;
  } | null;
  data_quality_notes: string[];
  source: string;
}

export interface RawQuoteSummaryNode {
  price?: Record<string, unknown>;
  summaryDetail?: Record<string, unknown>;
  defaultKeyStatistics?: Record<string, unknown>;
  financialData?: Record<string, unknown>;
  calendarEvents?: {
    earnings?: { earningsDate?: Array<Record<string, unknown>> };
    exDividendDate?: Record<string, unknown>;
  };
  majorHoldersBreakdown?: Record<string, unknown>;
  fundProfile?: {
    categoryName?: string | null;
    family?: string | null;
    feesExpensesInvestment?: {
      annualReportExpenseRatio?: unknown;
    };
  };
  topHoldings?: {
    holdings?: Array<{
      symbol?: string;
      holdingName?: string;
      holdingPercent?: unknown;
    }>;
  };
  earningsHistory?: {
    history?: Array<{
      quarter?: unknown;
      epsActual?: unknown;
      epsEstimate?: unknown;
      surprisePercent?: unknown;
    }>;
  };
  earningsTrend?: {
    trend?: Array<{
      period?: string;
      growth?: unknown;
      epsRevisions?: {
        upLast7days?: unknown;
        upLast30days?: unknown;
        downLast30days?: unknown;
      };
    }>;
  };
  upgradeDowngradeHistory?: {
    history?: Array<{
      epochGradeDate?: number;
      firm?: string;
      toGrade?: string;
      action?: string;
    }>;
  };
}

interface RawQuoteSummaryResponse {
  quoteSummary?: {
    result?: RawQuoteSummaryNode[];
    error?: unknown;
  };
}

/**
 * Pure parser for Yahoo v10 quoteSummary payload with built-in anomaly sanity guards
 * (e.g., rejects Yahoo's known BRK-B Class A/B priceToBook ~0.001 artifact).
 */
export function parseYahooQuoteSummary(
  node: RawQuoteSummaryNode,
  symbol: string,
  currentPrice?: number | null,
  referenceDate: Date = new Date(),
): YahooQuoteSummaryResult {
  const px = node.price ?? {};
  const sd = node.summaryDetail ?? {};
  const ks = node.defaultKeyStatistics ?? {};
  const fd = node.financialData ?? {};
  const mh = node.majorHoldersBreakdown ?? {};
  const notes: string[] = [];

  // Y1: Extended hours (pre-market / post-market) & market state
  const marketState =
    typeof px.marketState === "string" && px.marketState.trim() ? px.marketState.trim() : null;
  const rawPrePx = extractRawNumber(px.preMarketPrice);
  const preMarketPrice = rawPrePx != null && rawPrePx > 0 ? round2(rawPrePx) : null;
  const rawPreChg = extractRawNumber(px.preMarketChangePercent);
  const preMarketChangePct =
    rawPreChg != null && Math.abs(rawPreChg) <= 5 ? round2(rawPreChg * 100) : null;

  const rawPostPx = extractRawNumber(px.postMarketPrice);
  const postMarketPrice = rawPostPx != null && rawPostPx > 0 ? round2(rawPostPx) : null;
  const rawPostChg = extractRawNumber(px.postMarketChangePercent);
  const postMarketChangePct =
    rawPostChg != null && Math.abs(rawPostChg) <= 5 ? round2(rawPostChg * 100) : null;

  const rawTrailingPe = extractRawNumber(sd.trailingPE);
  const trailingPe =
    rawTrailingPe != null && rawTrailingPe > 0 && rawTrailingPe < 5000
      ? round2(rawTrailingPe)
      : null;

  const rawForwardPe = extractRawNumber(sd.forwardPE) ?? extractRawNumber(ks.forwardPE);
  const forwardPe =
    rawForwardPe != null && rawForwardPe > 0 && rawForwardPe < 5000
      ? round2(rawForwardPe)
      : null;

  // Sanity guard for Price-to-Book (filters Yahoo BRK-B 0.0011 Class A/B bug)
  const rawPb = extractRawNumber(ks.priceToBook);
  let priceToBook: number | null = null;
  if (rawPb != null) {
    if (rawPb >= 0.05 && rawPb <= 500) {
      priceToBook = round2(rawPb);
    } else {
      notes.push(`Yahoo priceToBook 異常值 (${round4(rawPb)}) 已過濾（常見於多類別股本換算誤差）`);
    }
  }

  const rawPeg = extractRawNumber(ks.pegRatio);
  const pegRatio = rawPeg != null && Math.abs(rawPeg) < 500 ? round2(rawPeg) : null;

  const rawEvEbitda = extractRawNumber(ks.enterpriseToEbitda);
  const evToEbitda =
    rawEvEbitda != null && rawEvEbitda > -500 && rawEvEbitda < 2000
      ? round2(rawEvEbitda)
      : null;

  const rawDivYield = extractRawNumber(sd.dividendYield);
  let dividendYieldPct: number | null = null;
  if (rawDivYield != null && rawDivYield >= 0 && rawDivYield <= 1) {
    dividendYieldPct = round2(rawDivYield * 100);
  }

  const rawBeta = extractRawNumber(sd.beta) ?? extractRawNumber(ks.beta);
  const beta = rawBeta != null && rawBeta > -10 && rawBeta < 15 ? round2(rawBeta) : null;

  const marketCap = extractRawNumber(sd.marketCap) ?? extractRawNumber(px.marketCap);
  const rawRoe = extractRawNumber(fd.returnOnEquity);
  const roePct = rawRoe != null && Math.abs(rawRoe) <= 20 ? round2(rawRoe * 100) : null;

  const rawProfitMargin = extractRawNumber(fd.profitMargins);
  const profitMarginPct =
    rawProfitMargin != null && Math.abs(rawProfitMargin) <= 10
      ? round2(rawProfitMargin * 100)
      : null;

  // Analyst consensus
  const recKeyRaw = typeof fd.recommendationKey === "string" ? fd.recommendationKey.trim() : null;
  const recommendationKey = recKeyRaw && recKeyRaw !== "none" ? recKeyRaw : null;
  const rawRecMean = extractRawNumber(fd.recommendationMean);
  const recommendationMean = rawRecMean != null ? round2(rawRecMean) : null;
  const rawAnalystCount = extractRawNumber(fd.numberOfAnalystOpinions);
  const analystCount = rawAnalystCount != null ? Math.round(rawAnalystCount) : null;

  const targetLow =
    extractRawNumber(fd.targetLowPrice) != null ? round2(extractRawNumber(fd.targetLowPrice)!) : null;
  const targetMean =
    extractRawNumber(fd.targetMeanPrice) != null
      ? round2(extractRawNumber(fd.targetMeanPrice)!)
      : null;
  const targetHigh =
    extractRawNumber(fd.targetHighPrice) != null
      ? round2(extractRawNumber(fd.targetHighPrice)!)
      : null;

  const refPrice = currentPrice ?? extractRawNumber(fd.currentPrice) ?? extractRawNumber(px.regularMarketPrice);
  const upsideToMeanPct =
    targetMean != null && refPrice != null && refPrice > 0
      ? round2(((targetMean - refPrice) / refPrice) * 100)
      : null;

  const rawInstHeld =
    extractRawNumber(mh.institutionsPercentHeld) ?? extractRawNumber(ks.heldPercentInstitutions);
  const institutionsHeldPct =
    rawInstHeld != null && rawInstHeld >= 0 && rawInstHeld <= 2
      ? round2(rawInstHeld * 100)
      : null;

  const rawInsidersHeld =
    extractRawNumber(mh.insidersPercentHeld) ?? extractRawNumber(ks.heldPercentInsiders);
  const insidersHeldPct =
    rawInsidersHeld != null && rawInsidersHeld >= 0 && rawInsidersHeld <= 1.5
      ? round2(rawInsidersHeld * 100)
      : null;

  const rawShortFloat = extractRawNumber(ks.shortPercentOfFloat);
  const shortPctOfFloat =
    rawShortFloat != null && rawShortFloat >= 0 && rawShortFloat <= 2
      ? round2(rawShortFloat * 100)
      : null;

  // Y2–Y4: Earnings surprises (4Q), EPS revision momentum (30d), and recent bank upgrades/downgrades
  const rawSurprises = node.earningsHistory?.history ?? [];
  const recent4qSurprises = rawSurprises
    .slice(-4)
    .map((h) => {
      const quarter = extractFmtString(h.quarter);
      if (!quarter) return null;
      const actual = extractRawNumber(h.epsActual);
      const est = extractRawNumber(h.epsEstimate);
      const surp = extractRawNumber(h.surprisePercent);
      return {
        quarter,
        eps_actual: actual != null ? round2(actual) : null,
        eps_estimate: est != null ? round2(est) : null,
        surprise_pct: surp != null && Math.abs(surp) <= 50 ? round2(surp * 100) : null,
      };
    })
    .filter(
      (
        x,
      ): x is {
        quarter: string;
        eps_actual: number | null;
        eps_estimate: number | null;
        surprise_pct: number | null;
      } => x !== null,
    );

  const beatCount4q = recent4qSurprises.filter((s) => s.surprise_pct != null && s.surprise_pct > 0).length;
  const missCount4q = recent4qSurprises.filter((s) => s.surprise_pct != null && s.surprise_pct < 0).length;

  const trendRows = node.earningsTrend?.trend ?? [];
  const row0y = trendRows.find((t) => t.period === "0y");
  const row1y = trendRows.find((t) => t.period === "+1y");
  const row0q = trendRows.find((t) => t.period === "0q");

  const rawCurYrGrowth = extractRawNumber(row0y?.growth);
  const currentYearEpsGrowthPct =
    rawCurYrGrowth != null && Math.abs(rawCurYrGrowth) <= 50 ? round2(rawCurYrGrowth * 100) : null;
  const rawNextYrGrowth = extractRawNumber(row1y?.growth);
  const nextYearEpsGrowthPct =
    rawNextYrGrowth != null && Math.abs(rawNextYrGrowth) <= 50 ? round2(rawNextYrGrowth * 100) : null;

  const revSource = row0y?.epsRevisions ?? row0q?.epsRevisions;
  const up30 = extractRawNumber(revSource?.upLast30days);
  const down30 = extractRawNumber(revSource?.downLast30days);
  const revUp30 = up30 != null ? Math.round(up30) : null;
  const revDown30 = down30 != null ? Math.round(down30) : null;

  let revisionMomentum: string | null = null;
  if (revUp30 != null && revDown30 != null && revUp30 + revDown30 > 0) {
    if (revUp30 >= revDown30 * 2 && revUp30 >= 2) {
      revisionMomentum = `強烈上修 (${revUp30}上/${revDown30}下)`;
    } else if (revDown30 >= revUp30 * 2 && revDown30 >= 2) {
      revisionMomentum = `明顯下修 (${revUp30}上/${revDown30}下)`;
    } else {
      revisionMomentum = `多空分歧/中性 (${revUp30}上/${revDown30}下)`;
    }
  }

  const recentUpgrades = (node.upgradeDowngradeHistory?.history ?? [])
    .slice(0, 3)
    .map((u) => {
      if (!u.firm || !u.toGrade || typeof u.epochGradeDate !== "number") return null;
      return {
        date: new Date(u.epochGradeDate * 1000).toISOString().slice(0, 10),
        firm: u.firm.trim(),
        to_grade: u.toGrade.trim(),
        action: (u.action ?? "reit").trim(),
      };
    })
    .filter((x): x is { date: string; firm: string; to_grade: string; action: string } => x !== null);

  const hasEarningsIntel =
    recent4qSurprises.length > 0 ||
    currentYearEpsGrowthPct != null ||
    nextYearEpsGrowthPct != null ||
    revisionMomentum != null ||
    recentUpgrades.length > 0;

  const earningsIntelligence = hasEarningsIntel
    ? {
        recent_4q_surprises: recent4qSurprises,
        beat_count_4q: beatCount4q,
        miss_count_4q: missCount4q,
        current_year_eps_growth_pct: currentYearEpsGrowthPct,
        next_year_eps_growth_pct: nextYearEpsGrowthPct,
        revisions_30d_up: revUp30,
        revisions_30d_down: revDown30,
        revision_momentum: revisionMomentum,
        recent_upgrades_downgrades: recentUpgrades,
      }
    : null;

  // Upcoming events (earnings & ex-dividend)
  const earningsDates = node.calendarEvents?.earnings?.earningsDate ?? [];
  const nextEarningsFmt = extractFmtString(earningsDates[0]);
  let daysToEarnings: number | null = null;
  if (nextEarningsFmt && /^\d{4}-\d{2}-\d{2}$/.test(nextEarningsFmt)) {
    const earningsTs = Date.parse(`${nextEarningsFmt}T00:00:00Z`);
    const todayUtc = Date.UTC(
      referenceDate.getUTCFullYear(),
      referenceDate.getUTCMonth(),
      referenceDate.getUTCDate(),
    );
    if (Number.isFinite(earningsTs)) {
      daysToEarnings = Math.round((earningsTs - todayUtc) / 86_400_000);
    }
  }
  const isEarningsImminent =
    daysToEarnings != null && daysToEarnings >= 0 && daysToEarnings <= 14;
  const exDividendDate = extractFmtString(node.calendarEvents?.exDividendDate);

  // ETF profile & top holdings
  const fp = node.fundProfile;
  const th = node.topHoldings?.holdings ?? [];
  const rawExpense = extractRawNumber(fp?.feesExpensesInvestment?.annualReportExpenseRatio);
  const expenseRatioPct =
    rawExpense != null && rawExpense >= 0 && rawExpense <= 0.2
      ? round4(rawExpense * 100)
      : null;
  const parsedHoldings = th
    .map((h) => {
      const w = extractRawNumber(h.holdingPercent);
      if (!h.symbol && !h.holdingName) return null;
      return {
        symbol: (h.symbol ?? "").trim(),
        name: (h.holdingName ?? h.symbol ?? "").trim(),
        weight_pct: w != null ? round2(w * 100) : 0,
      };
    })
    .filter((x): x is { symbol: string; name: string; weight_pct: number } => x !== null)
    .slice(0, 10);

  const hasEtfData =
    Boolean(fp?.categoryName) ||
    Boolean(fp?.family) ||
    expenseRatioPct != null ||
    parsedHoldings.length > 0;

  const etfProfile = hasEtfData
    ? {
        category: fp?.categoryName?.trim() || null,
        family: fp?.family?.trim() || null,
        expense_ratio_pct: expenseRatioPct,
        top_holdings: parsedHoldings,
      }
    : null;

  return {
    extended_hours: {
      market_state: marketState,
      pre_market_price: preMarketPrice,
      pre_market_change_pct: preMarketChangePct,
      post_market_price: postMarketPrice,
      post_market_change_pct: postMarketChangePct,
    },
    valuation: {
      trailing_pe: trailingPe,
      forward_pe: forwardPe,
      price_to_book: priceToBook,
      peg_ratio: pegRatio,
      ev_to_ebitda: evToEbitda,
      dividend_yield_pct: dividendYieldPct,
      beta,
      market_cap: marketCap != null ? Math.round(marketCap) : null,
      roe_pct: roePct,
      profit_margin_pct: profitMarginPct,
    },
    analyst_consensus: {
      recommendation_key: recommendationKey,
      recommendation_mean: recommendationMean,
      analyst_count: analystCount,
      target_low: targetLow,
      target_mean: targetMean,
      target_high: targetHigh,
      upside_to_mean_pct: upsideToMeanPct,
      institutions_held_pct: institutionsHeldPct,
      insiders_held_pct: insidersHeldPct,
      short_pct_of_float: shortPctOfFloat,
    },
    earnings_intelligence: earningsIntelligence,
    events: {
      next_earnings_date: nextEarningsFmt,
      days_to_earnings: daysToEarnings,
      is_earnings_imminent: isEarningsImminent,
      ex_dividend_date: exDividendDate,
    },
    etf_profile: etfProfile,
    data_quality_notes: notes,
    source: `Yahoo Finance v10 quoteSummary (${symbol})`,
  };
}

const QUOTE_SUMMARY_MODULES =
  "price,summaryDetail,defaultKeyStatistics,financialData,calendarEvents,majorHoldersBreakdown,fundProfile,topHoldings,earningsHistory,earningsTrend,upgradeDowngradeHistory";

export async function fetchYahooQuoteSummary(
  yahooSymbol: string,
  currentPrice?: number | null,
): Promise<YahooQuoteSummaryResult | null> {
  const cacheKey = `summary:${yahooSymbol.toUpperCase()}`;
  const hit = getCached<YahooQuoteSummaryResult>(cacheKey);
  if (hit) return hit;

  let auth = await getYahooAuthSession(false);
  if (!auth) return null;

  const buildPath = (crumb: string) =>
    `/v10/finance/quoteSummary/${encodeURIComponent(yahooSymbol)}?modules=${QUOTE_SUMMARY_MODULES}&crumb=${encodeURIComponent(crumb)}`;

  let res = await fetchYahooJsonWithFailover<RawQuoteSummaryResponse>(buildPath(auth.crumb), {
    cookie: auth.cookie,
  });

  // If crumb/cookie expired (401), force refresh once and retry
  if (res.status === 401) {
    auth = await getYahooAuthSession(true);
    if (!auth) return null;
    res = await fetchYahooJsonWithFailover<RawQuoteSummaryResponse>(buildPath(auth.crumb), {
      cookie: auth.cookie,
    });
  }

  const node = res.data?.quoteSummary?.result?.[0];
  if (!node) return null;

  const parsed = parseYahooQuoteSummary(node, yahooSymbol, currentPrice);
  setCached(cacheKey, parsed, SUMMARY_CACHE_TTL_MS);
  return parsed;
}

// ---------- Yahoo v1 Search (Ticker Suggestions & News Headlines) ----------

export interface YahooSearchCandidate {
  symbol: string;
  shortname: string;
  exchange: string | null;
  quote_type: string | null;
}

export interface YahooNewsHeadline {
  title: string;
  publisher: string | null;
  published_at: string | null;
  link: string | null;
}

export interface YahooSearchResult {
  candidates: YahooSearchCandidate[];
  news: YahooNewsHeadline[];
}

interface RawYahooSearchResponse {
  quotes?: Array<{
    symbol?: string;
    shortname?: string;
    longname?: string;
    exchDisp?: string;
    exchange?: string;
    quoteType?: string;
  }>;
  news?: Array<{
    title?: string;
    publisher?: string;
    providerPublishTime?: number;
    link?: string;
  }>;
}

export async function fetchYahooSearchAndNews(
  query: string,
  options?: { quotesCount?: number; newsCount?: number },
): Promise<YahooSearchResult> {
  const q = query.trim();
  if (!q) return { candidates: [], news: [] };

  const quotesCount = options?.quotesCount ?? 5;
  const newsCount = options?.newsCount ?? 3;
  const cacheKey = `search:${q.toUpperCase()}:${quotesCount}:${newsCount}`;
  const hit = getCached<YahooSearchResult>(cacheKey);
  if (hit) return hit;

  const path = `/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=${quotesCount}&newsCount=${newsCount}`;
  const res = await fetchYahooJsonWithFailover<RawYahooSearchResponse>(path);

  if (!res.data) return { candidates: [], news: [] };

  const candidates: YahooSearchCandidate[] = (res.data.quotes ?? [])
    .filter((item) => Boolean(item.symbol))
    .slice(0, quotesCount)
    .map((item) => ({
      symbol: item.symbol!,
      shortname: item.shortname ?? item.longname ?? item.symbol!,
      exchange: item.exchDisp ?? item.exchange ?? null,
      quote_type: item.quoteType ?? null,
    }));

  const news: YahooNewsHeadline[] = (res.data.news ?? [])
    .filter((item) => Boolean(item.title))
    .slice(0, newsCount)
    .map((item) => ({
      title: item.title!.trim(),
      publisher: item.publisher ?? null,
      published_at:
        typeof item.providerPublishTime === "number" && Number.isFinite(item.providerPublishTime)
          ? new Date(item.providerPublishTime * 1000).toISOString().slice(0, 10)
          : null,
      link: item.link ?? null,
    }));

  const result = { candidates, news };
  setCached(cacheKey, result, SEARCH_CACHE_TTL_MS);
  return result;
}
