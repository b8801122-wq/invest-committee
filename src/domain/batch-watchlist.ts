/**
 * Subrequest-efficient batch watchlist health-check engine for Cloudflare Workers.
 *
 * Key optimization for Workers Free Plan (50 subrequests/invocation):
 * - Fetches shared TWSE OpenAPI tables (BWIBBU_ALL, t187ap05_L, punish, notice) ONCE per batch.
 * - Fetches shared TWSE T86 daily files (latest 5 trading days) ONCE per batch across all TW stocks.
 * - Fetches SEC company_tickers.json ONCE per batch across all US equities.
 * A 10-stock mixed TW+US watchlist uses ~20–22 subrequests total and executes concurrently.
 */

import { fetchJsonUnifiedCached } from "./edge-cache.js";
import { fetchFinMindOtcFallback } from "./finmind.js";
import { performTechnicalAnalysis } from "./indicators.js";
import { fetchYahooHistory } from "./market-data.js";
import { evaluateRiskRadar, type AssetType, type RiskRadarResult } from "./risk-radar.js";
import { routeSymbol, type MarketCode } from "./routing.js";
import {
  extractSecFinancials,
  fetchUsSecFilingsSignals,
  type SecCompanyFactsPayload,
  type UsSecFinancialsResult,
} from "./sec-edgar.js";
import {
  extractT86RowForCode,
  summarizeInstitutionalFlow,
  type RawT86Response,
  type TwInstitutionalDayRecord,
} from "./tw-institutional.js";
import {
  extractTwGovernanceForCode,
  fetchTpexSharedTables,
  fetchTwGovernanceSharedTables,
  fetchTwOpenJson,
  fetchTwseFhFinancialsMap,
  fetchTwseMarginMap,
  parseMisEtfMap,
  TW_FINANCIAL_HOLDING_CODES,
} from "./tw-open-intel.js";
import { fetchTwMisRealtimeQuotes, type TwMisTarget } from "./tw-realtime.js";
import { fetchYahooQuoteSummary, type YahooQuoteSummaryResult } from "./yahoo-client.js";

const FETCH_TIMEOUT_MS = 7000;
const USER_AGENT = "invest-committee-mcp/1.0 (contact@invest-committee.dev)";
const MANDATORY_DISCLAIMER = "僅供研究參考，非投資建議，下單與盈虧自負。";
const MAX_BATCH_QUOTE_SUMMARIES_US_ONLY = 12;
const MAX_BATCH_QUOTE_SUMMARIES_MIXED = 8;
const SAFE_SUBREQUEST_BUDGET = 44; // Leaves 6-subrequest headroom below Workers Free Plan's 50 limit

export interface WatchlistItemInput {
  symbol: string;
  market?: MarketCode;
  asset_type?: AssetType;
  is_financial_sector?: boolean;
  cost_price?: number;
  shares?: number;
  role_note?: string;
}

export interface WatchlistCheckItemResult {
  input_symbol: string;
  stock_code: string;
  market: MarketCode | null;
  asset_type: AssetType | "unknown";
  role_note: string | null;
  status: "ok" | "ambiguous" | "not_found";
  company_name: string | null;
  currency: string | null;
  current_price: number | null;
  change_pct: number | null;
  latest_trading_date: string | null;
  valuation_and_revenue: {
    pe: number | null;
    forward_pe: number | null;
    pb: number | null;
    dividend_yield_pct: number | null;
    beta: number | null;
    revenue_yoy_pct: number | null;
    cum_revenue_yoy_pct: number | null;
    fcf_margin_pct: number | null;
    debt_to_asset_ratio_pct: number | null;
  } | null;
  consensus_and_events: {
    recommendation_key: string | null;
    analyst_count: number | null;
    target_mean: number | null;
    upside_to_mean_pct: number | null;
    next_earnings_date: string | null;
    days_to_earnings: number | null;
    is_earnings_imminent: boolean;
    market_state: string | null;
    extended_hours_price: number | null;
    extended_hours_change_pct: number | null;
    eps_beat_4q: number | null;
    eps_revisions_30d: string | null;
  } | null;
  etf_digest: {
    category: string | null;
    expense_ratio_pct: number | null;
    top_3_holdings: Array<{ symbol: string; weight_pct: number }>;
    estimated_nav: number | null;
    premium_discount_pct: number | null;
    daily_unit_change: number | null;
    dca_rank: number | null;
  } | null;
  tw_institutional_digest: {
    days_available: number;
    sum_5d_foreign_shares: number | null;
    sum_5d_trust_shares: number | null;
    total_streak_days: number;
    flow_signal: string;
    margin_utilization_pct: number | null;
    short_to_margin_ratio_pct: number | null;
    realtime_time_taipei: string | null;
    bid_ask_spread_pct: number | null;
  } | null;
  technical_digest: {
    daily_trend: string;
    weekly_trend: string;
    resonance: string;
    rsi: number | null;
    rsi_signal: string;
    macd_signal: string | string[];
    kdj_j: number | null;
    kdj_signal: string | string[];
    bias_20: number | null;
    atr: number | null;
    atr_pct: number | null;
    volume_ratio: number | null;
    volume_signal: string | null;
    nearest_support: number | null;
    nearest_resistance: number | null;
    has_unfilled_gaps: boolean;
  } | null;
  risk_digest: {
    total_score: number;
    neutral_filled_score: number;
    observed_score: number | null;
    risk_level: RiskRadarResult["risk_level"];
    light: RiskRadarResult["light"];
    data_coverage_pct: number;
    score_confidence: RiskRadarResult["score_confidence"];
    veto_triggered: boolean;
    summary_line: string;
  } | null;
  holding_check: {
    cost_price: number;
    unrealized_pnl_pct: number | null;
    holding_status: "續抱" | "減碼觀察" | "觸發重評" | "未獲取";
    trigger_notes: string[];
  } | null;
  key_flags: string[];
  error_note: string | null;
}

export interface BatchWatchlistResult {
  total_requested: number;
  succeeded: number;
  failed_or_ambiguous: number;
  lights_summary: {
    green: number;
    yellow: number;
    red: number;
    insufficient_data: number;
  };
  notable_alerts: string[];
  items: WatchlistCheckItemResult[];
  data_sources: string[];
  disclaimer: string;
  fetch_time_utc: string;
}

type GenericRecord = Record<string, unknown>;
type SecTickersMap = Record<string, { cik_str: number; ticker: string; title: string }>;

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function parseNumberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const cleaned = value.replace(/,/g, "").trim();
    if (!cleaned || cleaned === "-" || cleaned === "N/A") return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function inferAssetType(
  market: MarketCode | null,
  stockCode: string,
  instrumentType: string | null,
  override?: AssetType,
): AssetType {
  if (override) return override;
  const upperType = instrumentType?.toUpperCase();
  if (upperType === "ETF" || upperType === "MUTUALFUND") return "etf";
  if (upperType === "EQUITY") return "equity";
  if (market === "TW" && /^00\d{2,4}[A-Z]?$/.test(stockCode)) return "etf";
  return "equity";
}

export function detectAbnormalMove(
  market: MarketCode,
  changePct: number | null,
): "none" | "limit_down" | "limit_up" | "us_10pct_move" | undefined {
  if (changePct == null) return undefined;
  if (market === "US") {
    return Math.abs(changePct) >= 10 ? "us_10pct_move" : "none";
  }
  if (market === "TW") {
    if (changePct <= -9.5) return "limit_down";
    if (changePct >= 9.5) return "limit_up";
    return "none";
  }
  return Math.abs(changePct) >= 10 ? "us_10pct_move" : "none";
}

export function evaluateHoldingStatus(params: {
  costPrice: number;
  currentPrice: number | null;
  riskLight: RiskRadarResult["light"] | null;
  vetoTriggered: boolean;
  twTotalStreakDays?: number;
  rsi?: number | null;
}): WatchlistCheckItemResult["holding_check"] {
  const { costPrice, currentPrice, riskLight, vetoTriggered, twTotalStreakDays, rsi } = params;
  if (currentPrice == null) {
    return {
      cost_price: costPrice,
      unrealized_pnl_pct: null,
      holding_status: "未獲取",
      trigger_notes: ["現價未獲取，無法計算未實現損益"],
    };
  }

  const pnlPct = round2(((currentPrice - costPrice) / costPrice) * 100);
  const triggers: string[] = [];

  if (vetoTriggered) triggers.push("觸發合規紅線一票否決");
  if (riskLight === "🔴") triggers.push("風險雷達轉 🔴 高風險");
  if (twTotalStreakDays != null && twTotalStreakDays <= -5) {
    triggers.push(`台股三大法人連續 ${Math.abs(twTotalStreakDays)} 日賣超`);
  }
  if (pnlPct <= -15) triggers.push(`帳面虧損 ${pnlPct}%，宜檢視停損紀律`);

  let holdingStatus: "續抱" | "減碼觀察" | "觸發重評" = "續抱";
  if (triggers.length > 0) {
    holdingStatus = "觸發重評";
  } else if (rsi != null && rsi >= 75) {
    holdingStatus = "減碼觀察";
    triggers.push(`RSI ${rsi} 進入超買區，留意短線獲利調節`);
  }

  return {
    cost_price: costPrice,
    unrealized_pnl_pct: pnlPct,
    holding_status: holdingStatus,
    trigger_notes: triggers,
  };
}

async function fetchJsonEdgeCached<T>(url: string, ttlSec: number): Promise<T> {
  return fetchJsonUnifiedCached<T>(url, {
    ttlSec,
    timeoutMs: FETCH_TIMEOUT_MS,
    headers: { "User-Agent": USER_AGENT },
  });
}

export interface BatchSubrequestBudgetInput {
  resolvedCount: number;
  hasTw: boolean;
  hasUs: boolean;
  sharedTwDatesCount: number;
  usEquityCount: number;
  hasTwEtf: boolean;
  hasTwEquity: boolean;
  hasTwFh: boolean;
  hasTwOtcCandidate: boolean;
}

/**
 * Dynamically caps Yahoo v10 `quoteSummary` calls so even a cold-start 15-stock
 * mixed TW+US batch stays safely within Cloudflare Workers Free Plan's 50-subrequest limit.
 */
export function computeBatchQuoteSummaryCap(input: BatchSubrequestBudgetInput): number {
  let reserved = input.resolvedCount; // Phase 1 Yahoo v8 chart calls
  if (input.hasTw) reserved += 4; // BWIBBU_ALL, t187ap05_L, punish, notice
  if (input.hasUs) reserved += 1; // SEC company_tickers.json
  reserved += input.sharedTwDatesCount; // TWSE T86 dates (0..5)
  reserved += input.usEquityCount * 2; // SEC companyfacts + submissions per US equity
  if (input.hasTw) reserved += 2; // TWSE MIS session cookie + batch getStockInfo.jsp
  if (input.hasTwEtf) reserved += 2; // MIS all_etf.txt + ETFRank
  if (input.hasTwEquity) reserved += 5; // 4 governance tables + MI_MARGN
  if (input.hasTwFh) reserved += 2; // FH income + balance sheet
  if (input.hasTwOtcCandidate) reserved += 3; // TPEx peratio + disposal + warning

  const yahooAuthOverhead = 2; // cookie + crumb on cold start
  const remaining = SAFE_SUBREQUEST_BUDGET - reserved - yahooAuthOverhead;
  const baseCap = input.hasTw ? MAX_BATCH_QUOTE_SUMMARIES_MIXED : MAX_BATCH_QUOTE_SUMMARIES_US_ONLY;
  return Math.max(0, Math.min(baseCap, remaining));
}

function indexByCode(rows: GenericRecord[]): Map<string, GenericRecord> {
  const map = new Map<string, GenericRecord>();
  for (const row of rows) {
    const c =
      row.Code ?? row.code ?? row["公司代號"] ?? row["證券代號"] ?? row.SecuritiesCompanyCode;
    if (typeof c === "string" && c.trim()) {
      map.set(c.trim(), row);
    }
  }
  return map;
}

interface SharedTwTables {
  bwibbu: Map<string, GenericRecord> | null;
  revenue: Map<string, GenericRecord> | null;
  punish: Map<string, GenericRecord> | null;
  notice: Map<string, GenericRecord> | null;
  sources: string[];
}

async function fetchSharedTwTables(): Promise<SharedTwTables> {
  const sources: string[] = [];
  const [bwRes, revRes, punRes, notRes] = await Promise.allSettled([
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL",
      3600,
    ),
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/opendata/t187ap05_L",
      3600,
    ),
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/announcement/punish",
      1800,
    ),
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/announcement/notice",
      1800,
    ),
  ]);

  let bwibbu: Map<string, GenericRecord> | null = null;
  if (bwRes.status === "fulfilled" && Array.isArray(bwRes.value)) {
    bwibbu = indexByCode(bwRes.value);
    sources.push("TWSE OpenAPI BWIBBU_ALL");
  }

  let revenue: Map<string, GenericRecord> | null = null;
  if (revRes.status === "fulfilled" && Array.isArray(revRes.value)) {
    revenue = indexByCode(revRes.value);
    sources.push("TWSE OpenAPI t187ap05_L");
  }

  let punish: Map<string, GenericRecord> | null = null;
  if (punRes.status === "fulfilled" && Array.isArray(punRes.value)) {
    punish = indexByCode(punRes.value);
    sources.push("TWSE OpenAPI announcement/punish");
  }

  let notice: Map<string, GenericRecord> | null = null;
  if (notRes.status === "fulfilled" && Array.isArray(notRes.value)) {
    notice = indexByCode(notRes.value);
    sources.push("TWSE OpenAPI announcement/notice");
  }

  return { bwibbu, revenue, punish, notice, sources };
}

export async function runBatchWatchlistCheck(
  items: WatchlistItemInput[],
  range: "3mo" | "6mo" | "1y" = "6mo",
  options?: { finmindToken?: string },
): Promise<BatchWatchlistResult> {
  const nowIso = new Date().toISOString();
  const sourcesSet = new Set<string>();

  // 1. Route all symbols upfront
  const routedItems = items.map((item) => ({
    item,
    route: routeSymbol(item.symbol, item.market),
  }));

  const hasTw = routedItems.some((r) => r.route.status === "resolved" && r.route.market === "TW");
  const hasUs = routedItems.some((r) => r.route.status === "resolved" && r.route.market === "US");

  // 2. Fetch Yahoo OHLCV for all resolved symbols + shared TWSE tables + shared SEC tickers in parallel
  const [yahooResults, twTables, secTickersMap] = await Promise.all([
    Promise.all(
      routedItems.map(({ route }) =>
        route.status === "resolved" && route.yahooCandidates.length > 0
          ? fetchYahooHistory(route.yahooCandidates, range)
          : Promise.resolve({ data: null, errors: [route.reason] }),
      ),
    ),
    hasTw ? fetchSharedTwTables() : Promise.resolve(null),
    hasUs
      ? fetchJsonEdgeCached<SecTickersMap>(
          "https://www.sec.gov/files/company_tickers.json",
          86400,
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (twTables) {
    for (const s of twTables.sources) sourcesSet.add(s);
  }

  // 3. Collect unique recent 5 TW trading dates from Yahoo results & fetch shared T86 payloads ONCE
  const twDateSet = new Set<string>();
  routedItems.forEach(({ route }, idx) => {
    const y = yahooResults[idx]?.data;
    if (route.market === "TW" && y) {
      for (const bar of y.historical.slice(-5)) {
        twDateSet.add(bar.date);
      }
    }
  });
  const sharedTwDates = [...twDateSet].sort().slice(-5);

  // Build SEC ticker -> CIK map once
  const secCikByTicker = new Map<string, string>();
  if (secTickersMap) {
    for (const entry of Object.values(secTickersMap)) {
      secCikByTicker.set(entry.ticker.toUpperCase(), String(entry.cik_str).padStart(10, "0"));
    }
  }

  // Identify US non-ETF equities needing SEC companyfacts
  const usEquityCiks = new Map<number, string>();
  routedItems.forEach(({ item, route }, idx) => {
    const y = yahooResults[idx]?.data;
    if (route.market === "US" && y) {
      const aType = inferAssetType("US", route.normalizedCode, y.instrument_type, item.asset_type);
      if (aType === "equity") {
        const secKey = route.normalizedCode.toUpperCase().replace(".", "-");
        const cik = secCikByTicker.get(secKey);
        if (cik) usEquityCiks.set(idx, cik);
      }
    }
  });

  // Detect TW subtypes to load only needed shared tables (staying safely under 50 subrequests)
  let hasTwEtf = false;
  let hasTwEquity = false;
  let hasTwFh = false;
  let hasTwOtcCandidate = false;
  const twMisTargets: TwMisTarget[] = [];
  routedItems.forEach(({ item, route }, idx) => {
    const y = yahooResults[idx]?.data;
    if (route.market === "TW" && y) {
      const clean = route.normalizedCode.replace(/\.(TW|TWO)$/i, "").trim();
      twMisTargets.push({
        code: clean,
        marketKind: y.yahoo_symbol.endsWith(".TWO") ? "otc" : "tse",
      });
      const aType = inferAssetType("TW", route.normalizedCode, y.instrument_type, item.asset_type);
      if (aType === "etf") {
        hasTwEtf = true;
      } else {
        hasTwEquity = true;
        if (TW_FINANCIAL_HOLDING_CODES.has(clean)) hasTwFh = true;
        if (twTables?.bwibbu && !twTables.bwibbu.has(clean)) hasTwOtcCandidate = true;
      }
    }
  });

  // Select up to dynamic budget cap symbols for Yahoo v10 quoteSummary
  // (prioritize non-TW stocks & ETFs first to stay safely inside Workers 50-subrequest budget)
  const resolvedCount = routedItems.filter((r) => r.route.status === "resolved").length;
  const summaryCap = computeBatchQuoteSummaryCap({
    resolvedCount,
    hasTw,
    hasUs,
    sharedTwDatesCount: sharedTwDates.length,
    usEquityCount: usEquityCiks.size,
    hasTwEtf,
    hasTwEquity,
    hasTwFh,
    hasTwOtcCandidate,
  });
  const quoteSummaryCandidates: Array<{ idx: number; symbol: string; currentPrice: number | null; priority: number }> = [];
  routedItems.forEach(({ route }, idx) => {
    const y = yahooResults[idx]?.data;
    if (route.status === "resolved" && y) {
      const priority = route.market !== "TW" ? 0 : 1;
      quoteSummaryCandidates.push({
        idx,
        symbol: y.yahoo_symbol,
        currentPrice: y.current_price,
        priority,
      });
    }
  });
  quoteSummaryCandidates.sort((a, b) => a.priority - b.priority || a.idx - b.idx);
  const selectedSummaries = quoteSummaryCandidates.slice(0, summaryCap);

  // Fetch shared T86 dates, US SEC facts/filings, Yahoo quoteSummaries, 1-call batch TWSE MIS, and conditional TW E1-E3 tables in parallel
  const [
    t86Payloads,
    secFactsEntries,
    quoteSummaryEntries,
    misEtfPayload,
    etfRankRows,
    twGovTables,
    twMarginMap,
    twFhMap,
    tpexTables,
    twMisMap,
  ] = await Promise.all([
    Promise.all(
      sharedTwDates.map(async (isoDate) => {
        const yyyymmdd = isoDate.replace(/-/g, "");
        const url = `https://www.twse.com.tw/rwd/zh/fund/T86?date=${yyyymmdd}&selectType=ALLBUT0999&response=json`;
        try {
          const payload = await fetchJsonEdgeCached<RawT86Response>(url, 3600);
          return { isoDate, payload };
        } catch {
          return { isoDate, payload: null };
        }
      }),
    ),
    Promise.all(
      [...usEquityCiks.entries()].map(async ([idx, cik]) => {
        try {
          const [facts, filings] = await Promise.all([
            fetchJsonEdgeCached<SecCompanyFactsPayload>(
              `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`,
              21600,
            ),
            fetchUsSecFilingsSignals(cik),
          ]);
          return { idx, result: extractSecFinancials(facts, cik, filings) };
        } catch {
          return { idx, result: null };
        }
      }),
    ),
    Promise.all(
      selectedSummaries.map(async ({ idx, symbol, currentPrice }) => {
        try {
          const summary = await fetchYahooQuoteSummary(symbol, currentPrice);
          return { idx, summary };
        } catch {
          return { idx, summary: null };
        }
      }),
    ),
    hasTwEtf
      ? fetchTwOpenJson<{ a1?: Array<{ msgArray?: Array<Record<string, unknown>> }> }>(
          "https://mis.twse.com.tw/stock/data/all_etf.txt",
          300,
        ).catch(() => null)
      : Promise.resolve(null),
    hasTwEtf
      ? fetchTwOpenJson<GenericRecord[]>(
          "https://openapi.twse.com.tw/v1/ETFReport/ETFRank",
          3600,
        ).catch(() => null)
      : Promise.resolve(null),
    hasTwEquity
      ? fetchTwGovernanceSharedTables({ includeShortfallAndNews: false }).catch(() => null)
      : Promise.resolve(null),
    hasTwEquity ? fetchTwseMarginMap().catch(() => null) : Promise.resolve(null),
    hasTwFh ? fetchTwseFhFinancialsMap().catch(() => null) : Promise.resolve(null),
    hasTwOtcCandidate ? fetchTpexSharedTables().catch(() => null) : Promise.resolve(null),
    twMisTargets.length > 0
      ? fetchTwMisRealtimeQuotes(twMisTargets).catch(() => new Map())
      : Promise.resolve(new Map()),
  ]);

  if (twMisMap.size > 0) sourcesSet.add("TWSE MIS 即時報價");

  const misEtfMap = misEtfPayload ? parseMisEtfMap(misEtfPayload) : null;
  if (misEtfMap && misEtfMap.size > 0) sourcesSet.add("TWSE MIS ETF 淨值與折溢價專區");

  const etfDcaRankMap = new Map<string, number>();
  if (Array.isArray(etfRankRows)) {
    for (const r of etfRankRows) {
      const code = typeof r.ETFsSecurityCode === "string" ? r.ETFsSecurityCode.trim() : "";
      const rank = parseNumberOrNull(r.No);
      if (code && rank != null) etfDcaRankMap.set(code, rank);
    }
    if (etfDcaRankMap.size > 0) sourcesSet.add("TWSE ETFReport 定期定額排行");
  }
  if (twGovTables) {
    for (const s of twGovTables.sources) sourcesSet.add(s);
  }
  if (twMarginMap && twMarginMap.size > 0) sourcesSet.add("TWSE OpenAPI MI_MARGN");
  if (twFhMap && twFhMap.size > 0) sourcesSet.add("TWSE OpenAPI 金控業季報");
  if (tpexTables) {
    for (const s of tpexTables.sources) sourcesSet.add(s);
  }

  if (t86Payloads.some((p) => p.payload?.stat === "OK")) {
    sourcesSet.add("TWSE T86 三大法人買賣超日報");
  }

  const secResultByIdx = new Map<number, UsSecFinancialsResult>();
  for (const entry of secFactsEntries) {
    if (entry.result) {
      secResultByIdx.set(entry.idx, entry.result);
      if (entry.result.status === "ok") {
        sourcesSet.add("SEC EDGAR XBRL (10-K/10-Q)");
      }
    }
  }

  const yahooSummaryByIdx = new Map<number, YahooQuoteSummaryResult>();
  for (const entry of quoteSummaryEntries) {
    if (entry.summary) {
      yahooSummaryByIdx.set(entry.idx, entry.summary);
      sourcesSet.add("Yahoo Finance v10 quoteSummary");
    }
  }

  // 4. Assemble compact per-stock diagnostics
  const results: WatchlistCheckItemResult[] = [];
  const lightsSummary = { green: 0, yellow: 0, red: 0, insufficient_data: 0 };
  const notableAlerts: string[] = [];
  let succeeded = 0;

  for (let i = 0; i < routedItems.length; i++) {
    const { item, route } = routedItems[i]!;
    const yahoo = yahooResults[i]!;

    if (route.status === "ambiguous" || !route.market) {
      results.push({
        input_symbol: item.symbol,
        stock_code: route.normalizedCode,
        market: null,
        asset_type: "unknown",
        role_note: item.role_note ?? null,
        status: "ambiguous",
        company_name: null,
        currency: null,
        current_price: null,
        change_pct: null,
        latest_trading_date: null,
        valuation_and_revenue: null,
        consensus_and_events: null,
        etf_digest: null,
        tw_institutional_digest: null,
        technical_digest: null,
        risk_digest: null,
        holding_check: null,
        key_flags: [],
        error_note: route.reason,
      });
      continue;
    }

    if (!yahoo.data) {
      results.push({
        input_symbol: item.symbol,
        stock_code: route.normalizedCode,
        market: route.market,
        asset_type: item.asset_type ?? "unknown",
        role_note: item.role_note ?? null,
        status: "not_found",
        company_name: null,
        currency: null,
        current_price: null,
        change_pct: null,
        latest_trading_date: null,
        valuation_and_revenue: null,
        consensus_and_events: null,
        etf_digest: null,
        tw_institutional_digest: null,
        technical_digest: null,
        risk_digest: null,
        holding_check: null,
        key_flags: [],
        error_note: yahoo.errors.join("; "),
      });
      continue;
    }

    succeeded++;
    const y = yahoo.data;
    sourcesSet.add("Yahoo Finance v8 (還原權息)");
    const assetType = inferAssetType(
      route.market,
      route.normalizedCode,
      y.instrument_type,
      item.asset_type,
    );
    const cleanTwCode = route.normalizedCode.replace(/\.(TW|TWO)$/i, "").trim();
    const twMis = route.market === "TW" ? (twMisMap.get(cleanTwCode) ?? null) : null;
    const useMisRealtime =
      twMis != null && twMis.price != null && (twMis.date ?? "") >= (y.latest_date ?? "");
    const effectivePrice = useMisRealtime ? twMis.price : y.current_price;
    const effectiveChangePct = useMisRealtime ? (twMis.change_pct ?? y.change_pct) : y.change_pct;
    const effectiveLatestDate = useMisRealtime ? (twMis.date ?? y.latest_date) : y.latest_date;
    const effectiveCompanyName = twMis?.name || y.short_name;

    // Indicators
    const ind = performTechnicalAnalysis({
      stock_code: route.normalizedCode,
      market: route.market,
      current_price: effectivePrice ?? undefined,
      data_source: y.data_source,
      fetch_time: effectiveLatestDate ?? undefined,
      historical: y.historical,
    });

    const nearestSupport = ind.support_resistance.support_levels[0]?.price ?? null;
    const nearestResistance = ind.support_resistance.resistance_levels[0]?.price ?? null;

    // Market-specific valuation, revenue, institutional flow & compliance
    let pe: number | null = null;
    let forwardPe: number | null = null;
    let pb: number | null = null;
    let dividendYield: number | null = null;
    let beta: number | null = null;
    let revYoY: number | null = null;
    let cumRevYoY: number | null = null;
    let fcfMargin: number | null = null;
    let opMargin: number | null = null;
    let cashRatio: number | null = null;
    let debtRatio: number | null = null;
    let deferredRatio: number | null = null;
    let pledgeRatioPct: number | undefined;
    let isDisposal: boolean | undefined;
    let isNotice = false;
    let hasTwPenalty = false;
    let hasTwInsiderSale = false;
    let twUpcomingExDate: string | null = null;
    let insiderContinuousSelling: boolean | undefined;
    let secComplianceRedFlag: boolean | undefined;
    let isFinancialSector = item.is_financial_sector;

    let twInstDigest: WatchlistCheckItemResult["tw_institutional_digest"] = null;

    if (route.market === "TW" && twTables) {
      if (isFinancialSector === undefined && TW_FINANCIAL_HOLDING_CODES.has(cleanTwCode)) {
        isFinancialSector = true;
      }
      const bwRow = twTables.bwibbu?.get(cleanTwCode);
      if (bwRow) {
        pe = parseNumberOrNull(bwRow.PEratio);
        pb = parseNumberOrNull(bwRow.PBratio);
        dividendYield = parseNumberOrNull(bwRow.DividendYield);
      }
      const revRow = twTables.revenue?.get(cleanTwCode);
      if (revRow) {
        revYoY = parseNumberOrNull(revRow["營業收入-去年同月增減(%)"]);
        cumRevYoY = parseNumberOrNull(revRow["累計營業收入-前期比較增減(%)"]);
      }
      if (twTables.punish) {
        isDisposal = twTables.punish.has(cleanTwCode);
      }
      if (twTables.notice) {
        isNotice = twTables.notice.has(cleanTwCode);
      }

      // E3: Native TPEx OTC compliance & valuation when not listed on TWSE
      if (!bwRow && tpexTables) {
        const otcPer = tpexTables.peratio?.get(cleanTwCode);
        if (otcPer) {
          pe = otcPer.pe;
          pb = otcPer.pb;
          dividendYield = otcPer.dividend_yield_pct;
        }
        if (tpexTables.disposal) {
          isDisposal = Boolean(isDisposal) || tpexTables.disposal.has(cleanTwCode);
        }
        if (tpexTables.warning) {
          isNotice = isNotice || tpexTables.warning.has(cleanTwCode);
        }
      }

      // E2: TWSE governance (pledge alert covering all buckets down to 20%以下, insider sale, penalty, ex-rights)
      if (twGovTables && assetType === "equity") {
        const gov = extractTwGovernanceForCode(twGovTables, cleanTwCode);
        if (gov.pledge_alert_ratio_pct != null) {
          pledgeRatioPct = gov.pledge_alert_ratio_pct;
        } else if (bwRow && twGovTables.pledgeMap) {
          // Listed TWSE equity absent from t187ap09_L (which lists all pledge buckets) => 0% director pledge
          pledgeRatioPct = 0;
        }
        if (gov.has_insider_sale_filing) {
          hasTwInsiderSale = true;
          insiderContinuousSelling = true;
        }
        if (gov.has_regulatory_penalty) {
          hasTwPenalty = true;
        }
        if (gov.upcoming_ex_dividend) {
          twUpcomingExDate = gov.upcoming_ex_dividend.date;
        }
      }

      // E3: Financial Holding official quarterly balance sheet debt ratio
      const fhFin = twFhMap?.get(cleanTwCode);
      if (fhFin && fhFin.debt_to_asset_ratio_pct != null) {
        debtRatio = fhFin.debt_to_asset_ratio_pct;
      }

      const dayRecs: TwInstitutionalDayRecord[] = [];
      for (const { isoDate, payload } of t86Payloads) {
        if (!payload) continue;
        const row = extractT86RowForCode(payload, cleanTwCode, isoDate);
        if (row) dayRecs.push(row);
      }
      let instSummary = summarizeInstitutionalFlow(dayRecs);

      // TPEx OTC (.TWO) fallback via FinMind when TWSE T86 had no entry
      if (instSummary.days_available === 0 && !bwRow) {
        const otcFallback = await fetchFinMindOtcFallback(cleanTwCode, options?.finmindToken);
        if (otcFallback.valuation && pe == null && pb == null) {
          pe = otcFallback.valuation.pe;
          pb = otcFallback.valuation.pb;
          dividendYield = otcFallback.valuation.dividend_yield_pct;
          sourcesSet.add("FinMind TaiwanStockPER (OTC)");
        }
        if (otcFallback.institutionalFlow.days_available > 0) {
          instSummary = otcFallback.institutionalFlow;
          sourcesSet.add("FinMind Institutional (OTC)");
        }
      }

      const marginSnap = twMarginMap?.get(cleanTwCode) ?? null;

      twInstDigest = {
        days_available: instSummary.days_available,
        sum_5d_foreign_shares: instSummary.sum_5d_foreign_shares,
        sum_5d_trust_shares: instSummary.sum_5d_trust_shares,
        total_streak_days: instSummary.total_streak_days,
        flow_signal: instSummary.flow_signal,
        margin_utilization_pct: marginSnap?.margin_utilization_pct ?? null,
        short_to_margin_ratio_pct: marginSnap?.short_to_margin_ratio_pct ?? null,
        realtime_time_taipei: twMis?.time_taipei ?? null,
        bid_ask_spread_pct: twMis?.bid_ask_spread_pct ?? null,
      };
    } else if (route.market === "US") {
      const sec = secResultByIdx.get(i);
      if (sec && sec.status === "ok") {
        revYoY = sec.latest_revenue_yoy_pct;
        fcfMargin = sec.fcf_margin_pct;
        opMargin = sec.operating_margin_pct;
        cashRatio = sec.net_income_cash_ratio;
        debtRatio = sec.debt_to_asset_ratio_pct;
        deferredRatio = sec.deferred_revenue_ratio_pct;
        if (sec.filings_and_insider?.checked) {
          insiderContinuousSelling = sec.filings_and_insider.frequent_insider_sale_signal;
          if (sec.filings_and_insider.has_compliance_red_flag != null) {
            secComplianceRedFlag = sec.filings_and_insider.has_compliance_red_flag;
          }
        }
      }
    }

    // Backfill valuation, analyst consensus, earnings catalyst & ETF digest from Yahoo quoteSummary + TW MIS ETF
    const ySum = yahooSummaryByIdx.get(i);
    if (ySum) {
      if (pe == null) pe = ySum.valuation.trailing_pe;
      forwardPe = ySum.valuation.forward_pe;
      if (pb == null) pb = ySum.valuation.price_to_book;
      if (dividendYield == null) dividendYield = ySum.valuation.dividend_yield_pct;
      beta = ySum.valuation.beta;
    }

    const extPrice =
      ySum?.extended_hours.market_state === "PRE"
        ? (ySum.extended_hours.pre_market_price ?? ySum.extended_hours.post_market_price)
        : (ySum?.extended_hours.post_market_price ?? ySum?.extended_hours.pre_market_price ?? null);
    const extChgPct =
      ySum?.extended_hours.market_state === "PRE"
        ? (ySum.extended_hours.pre_market_change_pct ?? ySum.extended_hours.post_market_change_pct)
        : (ySum?.extended_hours.post_market_change_pct ?? ySum?.extended_hours.pre_market_change_pct ?? null);

    const consensusAndEvents: WatchlistCheckItemResult["consensus_and_events"] =
      ySum &&
      (ySum.analyst_consensus.analyst_count != null ||
        ySum.analyst_consensus.target_mean != null ||
        ySum.events.next_earnings_date != null ||
        extPrice != null ||
        ySum.earnings_intelligence != null)
        ? {
            recommendation_key: ySum.analyst_consensus.recommendation_key,
            analyst_count: ySum.analyst_consensus.analyst_count,
            target_mean: ySum.analyst_consensus.target_mean,
            upside_to_mean_pct: ySum.analyst_consensus.upside_to_mean_pct,
            next_earnings_date: ySum.events.next_earnings_date,
            days_to_earnings: ySum.events.days_to_earnings,
            is_earnings_imminent: ySum.events.is_earnings_imminent,
            market_state: ySum.extended_hours.market_state,
            extended_hours_price: extPrice,
            extended_hours_change_pct: extChgPct,
            eps_beat_4q: ySum.earnings_intelligence
              ? ySum.earnings_intelligence.beat_count_4q
              : null,
            eps_revisions_30d: ySum.earnings_intelligence?.revision_momentum ?? null,
          }
        : null;

    const misEtf = route.market === "TW" && assetType === "etf" ? misEtfMap?.get(cleanTwCode) : undefined;
    const twDcaRank = route.market === "TW" && assetType === "etf" ? (etfDcaRankMap.get(cleanTwCode) ?? null) : null;

    const etfDigest: WatchlistCheckItemResult["etf_digest"] =
      assetType === "etf" && (ySum?.etf_profile || misEtf || twDcaRank != null)
        ? {
            category: ySum?.etf_profile?.category ?? null,
            expense_ratio_pct: ySum?.etf_profile?.expense_ratio_pct ?? null,
            top_3_holdings: (ySum?.etf_profile?.top_holdings ?? []).slice(0, 3).map((h) => ({
              symbol: h.symbol || h.name,
              weight_pct: h.weight_pct,
            })),
            estimated_nav: misEtf?.estimated_nav ?? null,
            premium_discount_pct: misEtf?.premium_discount_pct ?? null,
            daily_unit_change: misEtf?.daily_unit_change ?? null,
            dca_rank: twDcaRank,
          }
        : null;

    // Risk Radar (auto-wired with ETF mode, TW pledge/penalty/FH debt ratio, & US SEC fields)
    const complianceFlag =
      isDisposal !== undefined || hasTwPenalty
        ? Boolean(isDisposal) || hasTwPenalty
        : secComplianceRedFlag;

    const risk = evaluateRiskRadar({
      stock_code: route.normalizedCode,
      asset_type: assetType,
      is_financial_sector: isFinancialSector,
      debt_to_asset_ratio_pct: debtRatio ?? undefined,
      net_income_cash_ratio: cashRatio ?? undefined,
      revenue_yoy_pct: (cumRevYoY ?? revYoY) ?? undefined,
      fcf_margin_pct: fcfMargin ?? undefined,
      operating_margin_pct: opMargin ?? undefined,
      deferred_revenue_ratio_pct: deferredRatio ?? undefined,
      tw_board_pledged_ratio_pct: pledgeRatioPct,
      major_shareholder_continuous_selling: insiderContinuousSelling,
      single_day_change_pct: effectiveChangePct ?? undefined,
      abnormal_move_trigger: detectAbnormalMove(route.market, effectiveChangePct),
      has_investigation_or_disposal_or_delisting: complianceFlag,
    });

    if (risk.light === "🟢") lightsSummary.green++;
    else if (risk.light === "🟡") lightsSummary.yellow++;
    else if (risk.light === "🔴") lightsSummary.red++;
    else lightsSummary.insufficient_data++;

    // Key highlight flags
    const flags: string[] = [];
    if (isDisposal) flags.push("🔴 處置股");
    if (hasTwPenalty) flags.push("🔴 金管會裁罰");
    if (secComplianceRedFlag) flags.push("🔴 SEC合規預警");
    if (pledgeRatioPct != null && pledgeRatioPct >= 50) {
      flags.push(`🔴 董監高質押(${pledgeRatioPct}%)`);
    }
    if (hasTwInsiderSale) {
      flags.push("⚠️ 內部人申報轉讓");
    } else if (insiderContinuousSelling) {
      flags.push("⚠️ 內部人頻繁申報售股(Form 144)");
    }
    if (etfDigest?.premium_discount_pct != null && etfDigest.premium_discount_pct >= 1.5) {
      flags.push(`⚠️ ETF溢價偏高(+${etfDigest.premium_discount_pct}%)`);
    }
    if (twMis?.spread_warning && twMis.bid_ask_spread_pct != null) {
      flags.push(`⚠️ 價差偏寬(${twMis.bid_ask_spread_pct}%)`);
    }
    if (extChgPct != null && Math.abs(extChgPct) >= 2) {
      flags.push(`⚡ 盤前/盤後異動(${extChgPct >= 0 ? "+" : ""}${extChgPct}%)`);
    }
    if (twUpcomingExDate) {
      flags.push(`📅 除權息(${twUpcomingExDate})`);
    }
    if (consensusAndEvents?.is_earnings_imminent && consensusAndEvents.next_earnings_date) {
      flags.push(`📅 財報前夕(${consensusAndEvents.next_earnings_date})`);
    }
    if (isNotice) flags.push("⚠️ 注意股");
    if (ind.trend_analysis.resonance.resonance === "多週期共振看多") flags.push("多頭共振");
    if (ind.trend_analysis.resonance.resonance === "多週期共振看空") flags.push("空頭共振");
    if (ind.technical_indicators.rsi.value != null) {
      if (ind.technical_indicators.rsi.value >= 70) {
        flags.push(`RSI超買(${ind.technical_indicators.rsi.value})`);
      } else if (ind.technical_indicators.rsi.value <= 30) {
        flags.push(`RSI超賣(${ind.technical_indicators.rsi.value})`);
      }
    }
    if (twInstDigest && twInstDigest.total_streak_days <= -5) {
      flags.push(`三大法人連${Math.abs(twInstDigest.total_streak_days)}日賣超`);
    } else if (twInstDigest && twInstDigest.total_streak_days >= 3) {
      flags.push(`三大法人連${twInstDigest.total_streak_days}日買超`);
    }

    if (
      risk.light === "🔴" ||
      isDisposal ||
      hasTwPenalty ||
      secComplianceRedFlag ||
      consensusAndEvents?.is_earnings_imminent ||
      (extChgPct != null && Math.abs(extChgPct) >= 2) ||
      (etfDigest?.premium_discount_pct != null && etfDigest.premium_discount_pct >= 1.5) ||
      (twInstDigest && twInstDigest.total_streak_days <= -5)
    ) {
      notableAlerts.push(`${route.normalizedCode}: ${flags.join("、") || risk.summary_line}`);
    } else if (
      ind.technical_indicators.rsi.value != null &&
      (ind.technical_indicators.rsi.value >= 75 || ind.technical_indicators.rsi.value <= 28)
    ) {
      notableAlerts.push(`${route.normalizedCode}: ${flags.join("、")}`);
    }

    const holdingCheck =
      item.cost_price != null
        ? evaluateHoldingStatus({
            costPrice: item.cost_price,
            currentPrice: effectivePrice,
            riskLight: risk.light,
            vetoTriggered: risk.veto_triggered,
            twTotalStreakDays: twInstDigest?.total_streak_days,
            rsi: ind.technical_indicators.rsi.value,
          })
        : null;

    results.push({
      input_symbol: item.symbol,
      stock_code: route.normalizedCode,
      market: route.market,
      asset_type: assetType,
      role_note: item.role_note ?? null,
      status: "ok",
      company_name: effectiveCompanyName,
      currency: y.currency,
      current_price: effectivePrice,
      change_pct: effectiveChangePct,
      latest_trading_date: effectiveLatestDate,
      valuation_and_revenue:
        assetType === "etf"
          ? null
          : {
              pe,
              forward_pe: forwardPe,
              pb,
              dividend_yield_pct: dividendYield,
              beta,
              revenue_yoy_pct: revYoY,
              cum_revenue_yoy_pct: cumRevYoY,
              fcf_margin_pct: fcfMargin,
              debt_to_asset_ratio_pct: debtRatio,
            },
      consensus_and_events: consensusAndEvents,
      etf_digest: etfDigest,
      tw_institutional_digest: twInstDigest,
      technical_digest: {
        daily_trend: ind.trend_analysis.daily.trend,
        weekly_trend: ind.trend_analysis.weekly.trend,
        resonance: ind.trend_analysis.resonance.resonance,
        rsi: ind.technical_indicators.rsi.value,
        rsi_signal: ind.technical_indicators.rsi.signal,
        macd_signal: ind.technical_indicators.macd.signal,
        kdj_j: ind.technical_indicators.kdj.j ?? null,
        kdj_signal: ind.technical_indicators.kdj.signal,
        bias_20: ind.technical_indicators.bias.bias_20 ?? null,
        atr: ind.technical_indicators.atr.atr,
        atr_pct: ind.technical_indicators.atr.atr_pct,
        volume_ratio: ind.volume_analysis.volume_ratio ?? null,
        volume_signal: ind.volume_analysis.signal ?? null,
        nearest_support: nearestSupport,
        nearest_resistance: nearestResistance,
        has_unfilled_gaps: ind.gap_analysis.has_gaps,
      },
      risk_digest: {
        total_score: risk.total_score,
        neutral_filled_score: risk.neutral_filled_score,
        observed_score: risk.observed_score,
        risk_level: risk.risk_level,
        light: risk.light,
        data_coverage_pct: risk.data_coverage_pct,
        score_confidence: risk.score_confidence,
        veto_triggered: risk.veto_triggered,
        summary_line: risk.summary_line,
      },
      holding_check: holdingCheck,
      key_flags: flags,
      error_note: null,
    });
  }

  return {
    total_requested: items.length,
    succeeded,
    failed_or_ambiguous: items.length - succeeded,
    lights_summary: lightsSummary,
    notable_alerts: notableAlerts,
    items: results,
    data_sources: [...sourcesSet],
    disclaimer: MANDATORY_DISCLAIMER,
    fetch_time_utc: nowIso,
  };
}
