/**
 * Free, keyless public market data fetchers for Cloudflare Workers runtime.
 * - Yahoo Finance v8 Chart API (US / TW / HK / CN daily OHLCV & quote)
 * - TWSE OpenAPI (Taiwan valuation PE/PB/Yield, monthly revenue YoY, disposal/notice stocks, day-trading list)
 *
 * Strictly enforces §4 Data Discipline:
 * - Every fetched value carries source attribution & fetch timestamp.
 * - Network/API failures degrade gracefully and list missing fields rather than fabricating numbers.
 */

import type { OhlcvBar } from "./indicators.js";
import type { DayTradingGateStatus } from "./daytrading.js";
import { fetchFinMindTwDeepData, type TwFinMindFundamentalsResult } from "./finmind.js";
import { routeSymbol, type MarketCode } from "./routing.js";
import { fetchUsSecFinancials, type UsSecFinancialsResult } from "./sec-edgar.js";
import { fetchTwseInstitutionalFlow, type TwInstitutionalFlowResult } from "./tw-institutional.js";
import {
  fetchYahooChartResilient,
  fetchYahooQuoteSummary,
  fetchYahooSearchAndNews,
  type YahooChartResult,
  type YahooNewsHeadline,
  type YahooQuoteSummaryResult,
  type YahooSearchCandidate,
} from "./yahoo-client.js";

export type { YahooChartResult, YahooNewsHeadline, YahooQuoteSummaryResult, YahooSearchCandidate };

const FETCH_TIMEOUT_MS = 8000;
const USER_AGENT =
  "Mozilla/5.0 (compatible; invest-committee-mcp/1.0; +https://github.com/b8801122-wq/invest-committee)";

export interface TwExtrasResult {
  valuation: {
    pe: number | null;
    pb: number | null;
    dividend_yield_pct: number | null;
    source: string;
  };
  monthly_revenue: {
    ym: string | null;
    revenue_thousand_twd: number | null;
    yoy_pct: number | null;
    cum_yoy_pct: number | null;
    source: string;
  };
  gate: DayTradingGateStatus;
  missing_fields: string[];
  sources_used: string[];
}

export interface StockSnapshotResult {
  status: "ok" | "ambiguous" | "not_found";
  input_symbol: string;
  stock_code: string;
  market: MarketCode | null;
  asset_type_hint: "equity" | "etf" | "unknown";
  route_reason: string;
  company_name: string | null;
  currency: string | null;
  exchange: string | null;
  current_price: number | null;
  previous_close: number | null;
  change_pct: number | null;
  fifty_two_week_high: number | null;
  fifty_two_week_low: number | null;
  latest_trading_date: string | null;
  latest_volume: number | null;
  latest_turnover_estimate: number | null;
  historical_days_available: number;
  tw_valuation: TwExtrasResult["valuation"] | null;
  tw_monthly_revenue: TwExtrasResult["monthly_revenue"] | null;
  tw_compliance_and_daytrading: DayTradingGateStatus | null;
  tw_institutional_flow: TwInstitutionalFlowResult | null;
  tw_finmind_fundamentals: TwFinMindFundamentalsResult | null;
  us_sec_financials: UsSecFinancialsResult | null;
  yahoo_quote_summary: YahooQuoteSummaryResult | null;
  recent_news: YahooNewsHeadline[];
  suggested_candidates: YahooSearchCandidate[];
  data_sources: string[];
  degraded_reasons: string[];
  missing_fields: string[];
  fetch_time_utc: string;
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

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<T> {
  const response = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
  }
  return (await response.json()) as T;
}

export async function fetchYahooHistory(
  yahooCandidates: string[],
  range: "3mo" | "6mo" | "1y" | "2y" = "1y",
): Promise<{ data: YahooChartResult | null; errors: string[] }> {
  return fetchYahooChartResilient(yahooCandidates, range);
}

type GenericRecord = Record<string, unknown>;

function findByCode(rows: GenericRecord[], code: string): GenericRecord | undefined {
  return rows.find((row) => {
    const c =
      row.Code ??
      row.code ??
      row["公司代號"] ??
      row["證券代號"] ??
      row.SecuritiesCompanyCode;
    return typeof c === "string" && c.trim() === code;
  });
}

export async function fetchTwseExtras(stockCode: string): Promise<TwExtrasResult> {
  const code = stockCode.replace(/\.(TW|TWO)$/i, "").trim();
  const missing: string[] = [];
  const sources: string[] = [];

  const [bwibbuRes, revRes, punishRes, noticeRes, dtRes] = await Promise.allSettled([
    fetchJsonWithTimeout<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL",
      6000,
    ),
    fetchJsonWithTimeout<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/opendata/t187ap05_L",
      6000,
    ),
    fetchJsonWithTimeout<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/announcement/punish",
      6000,
    ),
    fetchJsonWithTimeout<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/announcement/notice",
      6000,
    ),
    fetchJsonWithTimeout<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/exchangeReport/TWTB4U",
      6000,
    ),
  ]);

  // 1. Valuation (PE / PB / Yield)
  let pe: number | null = null;
  let pb: number | null = null;
  let dividendYield: number | null = null;
  let valSource = "未獲取（TWSE BWIBBU_ALL 無資料或屬上櫃股）";

  if (bwibbuRes.status === "fulfilled" && Array.isArray(bwibbuRes.value)) {
    const row = findByCode(bwibbuRes.value, code);
    if (row) {
      pe = parseNumberOrNull(row.PEratio);
      pb = parseNumberOrNull(row.PBratio);
      dividendYield = parseNumberOrNull(row.DividendYield);
      valSource = "TWSE OpenAPI BWIBBU_ALL";
      sources.push(valSource);
    } else {
      missing.push("tw_valuation(PE/PB/殖利率)");
    }
  } else {
    missing.push("tw_valuation(TWSE API逾時或失敗)");
  }

  // 2. Monthly Revenue YoY
  let revYm: string | null = null;
  let revThousand: number | null = null;
  let revYoY: number | null = null;
  let cumYoY: number | null = null;
  let revSource = "未獲取（TWSE 月營收無資料或屬上櫃股）";

  if (revRes.status === "fulfilled" && Array.isArray(revRes.value)) {
    const row = findByCode(revRes.value, code);
    if (row) {
      revYm = typeof row["資料年月"] === "string" ? row["資料年月"] : null;
      revThousand = parseNumberOrNull(row["營業收入-當月營收"]);
      revYoY = parseNumberOrNull(row["營業收入-去年同月增減(%)"]);
      cumYoY = parseNumberOrNull(row["累計營業收入-前期比較增減(%)"]);
      revSource = "TWSE OpenAPI t187ap05_L（上市月營收）";
      sources.push(revSource);
    } else {
      missing.push("tw_monthly_revenue");
    }
  } else {
    missing.push("tw_monthly_revenue(TWSE API逾時或失敗)");
  }

  // 3. Disposal / Notice / Day-Trading Gate
  let isDisposal: boolean | null = null;
  let isNotice: boolean | null = null;
  let isEligibleDt: boolean | null = null;
  const gateNotes: string[] = [];

  if (punishRes.status === "fulfilled" && Array.isArray(punishRes.value)) {
    isDisposal = Boolean(findByCode(punishRes.value, code));
    sources.push("TWSE OpenAPI announcement/punish");
    gateNotes.push(`處置名單已核對(${isDisposal ? "是" : "否"})`);
  } else {
    missing.push("tw_disposal_status");
    gateNotes.push("處置名單未獲取");
  }

  if (noticeRes.status === "fulfilled" && Array.isArray(noticeRes.value)) {
    isNotice = Boolean(findByCode(noticeRes.value, code));
    sources.push("TWSE OpenAPI announcement/notice");
    gateNotes.push(`注意股名單已核對(${isNotice ? "是" : "否"})`);
  } else {
    missing.push("tw_notice_status");
  }

  if (dtRes.status === "fulfilled" && Array.isArray(dtRes.value)) {
    const row = findByCode(dtRes.value, code);
    if (row) {
      // TWTB4U lists daily day-trading stats/targets for TWSE listed stocks
      const suspension = typeof row.Suspension === "string" ? row.Suspension.trim() : "";
      isEligibleDt = suspension === "" || suspension === "N";
      sources.push("TWSE OpenAPI TWTB4U");
      gateNotes.push("已比對上市當日沖銷資料");
    } else {
      // Could be OTC (.TWO) or not in today's TWSE list; keep null rather than guessing false
      isEligibleDt = null;
      missing.push("tw_daytrading_eligibility(可能為上櫃股或非上市當沖清單)");
      gateNotes.push("上市 TWTB4U 未見此代碼，請向券商確認當沖資格");
    }
  } else {
    missing.push("tw_daytrading_eligibility");
    gateNotes.push("當沖名單未獲取");
  }

  return {
    valuation: {
      pe,
      pb,
      dividend_yield_pct: dividendYield,
      source: valSource,
    },
    monthly_revenue: {
      ym: revYm,
      revenue_thousand_twd: revThousand,
      yoy_pct: revYoY,
      cum_yoy_pct: cumYoY,
      source: revSource,
    },
    gate: {
      is_eligible_day_trading: isEligibleDt,
      is_suspended_day_trading: null,
      is_disposal_stock: isDisposal,
      is_notice_stock: isNotice,
      source_note: gateNotes.join("；"),
    },
    missing_fields: missing,
    sources_used: sources,
  };
}

function inferAssetTypeHint(
  market: MarketCode | null,
  stockCode: string,
  instrumentType: string | null,
): "equity" | "etf" | "unknown" {
  const upperType = instrumentType?.toUpperCase();
  if (upperType === "ETF" || upperType === "MUTUALFUND") return "etf";
  if (upperType === "EQUITY") return "equity";
  // Taiwan ETFs conventionally start with "00" (e.g. 0050, 0056, 00878, 006208, 00919)
  if (market === "TW" && /^00\d{2,4}[A-Z]?$/.test(stockCode)) return "etf";
  return market ? "equity" : "unknown";
}

export async function fetchStockSnapshot(
  rawSymbol: string,
  marketHint?: MarketCode,
  range: "3mo" | "6mo" | "1y" | "2y" = "1y",
  options?: { finmindToken?: string },
): Promise<{ snapshot: StockSnapshotResult; historical: OhlcvBar[] }> {
  const nowIso = new Date().toISOString();
  const routed = routeSymbol(rawSymbol, marketHint);

  if (routed.status === "ambiguous" || !routed.market) {
    const searchRes = await fetchYahooSearchAndNews(rawSymbol, {
      quotesCount: 5,
      newsCount: 0,
    }).catch(() => ({ candidates: [], news: [] }));

    return {
      snapshot: {
        status: "ambiguous",
        input_symbol: rawSymbol,
        stock_code: routed.normalizedCode,
        market: null,
        asset_type_hint: "unknown",
        route_reason: routed.reason,
        company_name: null,
        currency: null,
        exchange: null,
        current_price: null,
        previous_close: null,
        change_pct: null,
        fifty_two_week_high: null,
        fifty_two_week_low: null,
        latest_trading_date: null,
        latest_volume: null,
        latest_turnover_estimate: null,
        historical_days_available: 0,
        tw_valuation: null,
        tw_monthly_revenue: null,
        tw_compliance_and_daytrading: null,
        tw_institutional_flow: null,
        tw_finmind_fundamentals: null,
        us_sec_financials: null,
        yahoo_quote_summary: null,
        recent_news: [],
        suggested_candidates: searchRes.candidates,
        data_sources: searchRes.candidates.length > 0 ? ["Yahoo Finance v1 Search"] : [],
        degraded_reasons: [routed.reason],
        missing_fields: ["all_market_data"],
        fetch_time_utc: nowIso,
      },
      historical: [],
    };
  }

  const yahooPromise = fetchYahooHistory(routed.yahooCandidates, range);
  const twPromise =
    routed.market === "TW" ? fetchTwseExtras(routed.normalizedCode) : Promise.resolve(null);

  const [yahooRes, twExtras] = await Promise.all([yahooPromise, twPromise]);

  if (!yahooRes.data) {
    const searchRes = await fetchYahooSearchAndNews(rawSymbol, {
      quotesCount: 5,
      newsCount: 0,
    }).catch(() => ({ candidates: [], news: [] }));

    const notFoundSources = [...(twExtras?.sources_used ?? [])];
    if (searchRes.candidates.length > 0) notFoundSources.push("Yahoo Finance v1 Search");

    return {
      snapshot: {
        status: "not_found",
        input_symbol: rawSymbol,
        stock_code: routed.normalizedCode,
        market: routed.market,
        asset_type_hint: inferAssetTypeHint(routed.market, routed.normalizedCode, null),
        route_reason: routed.reason,
        company_name: null,
        currency: null,
        exchange: null,
        current_price: null,
        previous_close: null,
        change_pct: null,
        fifty_two_week_high: null,
        fifty_two_week_low: null,
        latest_trading_date: null,
        latest_volume: null,
        latest_turnover_estimate: null,
        historical_days_available: 0,
        tw_valuation: twExtras?.valuation ?? null,
        tw_monthly_revenue: twExtras?.monthly_revenue ?? null,
        tw_compliance_and_daytrading: twExtras?.gate ?? null,
        tw_institutional_flow: null,
        tw_finmind_fundamentals: null,
        us_sec_financials: null,
        yahoo_quote_summary: null,
        recent_news: [],
        suggested_candidates: searchRes.candidates,
        data_sources: notFoundSources,
        degraded_reasons: [
          "Yahoo Finance 查無此代碼或連線失敗（依紅線不猜測替代標的，請參考 suggested_candidates 確認代碼）",
          ...yahooRes.errors,
        ],
        missing_fields: ["price", "historical_ohlcv", ...(twExtras?.missing_fields ?? [])],
        fetch_time_utc: nowIso,
      },
      historical: [],
    };
  }

  const y = yahooRes.data;
  const assetTypeHint = inferAssetTypeHint(routed.market, routed.normalizedCode, y.instrument_type);

  // Enrich in parallel: TWSE T86 / SEC EDGAR / Yahoo v10 quoteSummary (consensus, events, ETF) / recent news
  const [twInstRaw, usSecFin, yahooSummary, yahooNewsRes] = await Promise.all([
    routed.market === "TW"
      ? fetchTwseInstitutionalFlow(
          routed.normalizedCode,
          y.historical.slice(-5).map((b) => b.date),
        )
      : Promise.resolve(null),
    routed.market === "US" && assetTypeHint !== "etf"
      ? fetchUsSecFinancials(routed.normalizedCode)
      : Promise.resolve(null),
    fetchYahooQuoteSummary(y.yahoo_symbol, y.current_price).catch(() => null),
    fetchYahooSearchAndNews(y.yahoo_symbol, { quotesCount: 0, newsCount: 3 }).catch(() => ({
      candidates: [],
      news: [],
    })),
  ]);

  let twInstFlow = twInstRaw;
  let twFinMind: TwFinMindFundamentalsResult | null = null;
  let twValuation = twExtras?.valuation ?? null;

  if (routed.market === "TW") {
    const needInstFallback = !twInstFlow || twInstFlow.days_available === 0;
    const fmRes = await fetchFinMindTwDeepData(routed.normalizedCode, {
      isEtf: assetTypeHint === "etf",
      includeInstitutionalFallback: needInstFallback,
      token: options?.finmindToken,
    });
    twFinMind = fmRes.fundamentals;

    // Backfill valuation from FinMind PER when TWSE BWIBBU_ALL had no entry (e.g. TPEx OTC .TWO)
    if (
      twValuation &&
      twValuation.pe === null &&
      twValuation.pb === null &&
      twFinMind.valuation_5y
    ) {
      twValuation = {
        pe: twFinMind.valuation_5y.pe,
        pb: twFinMind.valuation_5y.pb,
        dividend_yield_pct: twFinMind.valuation_5y.dividend_yield_pct,
        source: "FinMind TaiwanStockPER（上櫃/歷史退回源）",
      };
    }

    // Backfill 5-day institutional flow from FinMind when TWSE T86 had no entry (e.g. TPEx OTC .TWO)
    if (
      needInstFallback &&
      fmRes.institutionalFallback &&
      fmRes.institutionalFallback.days_available > 0
    ) {
      twInstFlow = fmRes.institutionalFallback;
    }
  }

  const sources = [y.data_source, ...(twExtras?.sources_used ?? [])];
  if (twInstFlow && twInstFlow.days_available > 0 && !sources.includes(twInstFlow.source)) {
    sources.push(twInstFlow.source);
  }
  if (twFinMind && (twFinMind.status === "ok" || twFinMind.status === "partial")) {
    sources.push(twFinMind.source);
  }
  if (usSecFin && usSecFin.status === "ok") {
    sources.push(usSecFin.source);
  }
  if (yahooSummary) {
    sources.push(yahooSummary.source);
  }
  if (yahooNewsRes.news.length > 0) {
    sources.push("Yahoo Finance v1 News");
  }

  const degradedReasons: string[] = [];
  if (routed.market === "TW") {
    degradedReasons.push(
      "遠端 Cloudflare Worker 無法存取本機 twstock Docker / Futu OpenD，改用 Yahoo Finance v8/v10、TWSE OpenAPI/T86 與 FinMind API v4 公開源。",
    );
  } else if (routed.market === "US") {
    degradedReasons.push(
      assetTypeHint === "etf"
        ? "遠端 Cloudflare Worker 未連線 Futu OpenD，改用 Yahoo Finance v8/v10 公開源（含 ETF 費用率與成分股，ETF 不適用公司財報）。"
        : "遠端 Cloudflare Worker 未連線 Futu OpenD，改用 Yahoo Finance v8/v10（含華爾街共識與財報日）與 SEC EDGAR XBRL/Form 4 公開源。",
    );
  } else {
    degradedReasons.push(
      "遠端 Cloudflare Worker 未連線 Futu OpenD，改用 Yahoo Finance v8/v10 免費公開行情源。",
    );
  }

  let missingFields =
    assetTypeHint === "etf"
      ? (twExtras?.missing_fields ?? []).filter(
          (f) => !f.startsWith("tw_valuation") && !f.startsWith("tw_monthly_revenue"),
        )
      : [...(twExtras?.missing_fields ?? [])];

  // Clear tw_valuation missing flag if FinMind successfully backfilled it (e.g. OTC .TWO)
  if (twValuation && (twValuation.pe != null || twValuation.pb != null)) {
    missingFields = missingFields.filter((f) => !f.startsWith("tw_valuation"));
  }

  if (twInstFlow && twInstFlow.days_available === 0) {
    missingFields.push("tw_institutional_flow(T86與FinMind皆未獲取)");
  }
  if (twFinMind && twFinMind.status === "rate_limited") {
    missingFields.push("tw_finmind_fundamentals(FinMind達每小時限額)");
  }
  if (usSecFin && usSecFin.status !== "ok") {
    missingFields.push(`us_sec_financials(${usSecFin.note ?? "未獲取"})`);
  }
  if (!yahooSummary) {
    missingFields.push("yahoo_quote_summary(共識與事件暫未取得)");
  }

  return {
    snapshot: {
      status: "ok",
      input_symbol: rawSymbol,
      stock_code: routed.normalizedCode,
      market: routed.market,
      asset_type_hint: assetTypeHint,
      route_reason: routed.reason,
      company_name: y.short_name,
      currency: y.currency,
      exchange: y.exchange_name,
      current_price: y.current_price,
      previous_close: y.previous_close,
      change_pct: y.change_pct,
      fifty_two_week_high: y.fifty_two_week_high,
      fifty_two_week_low: y.fifty_two_week_low,
      latest_trading_date: y.latest_date,
      latest_volume: y.latest_volume,
      latest_turnover_estimate: y.latest_turnover_estimate,
      historical_days_available: y.historical.length,
      tw_valuation: twValuation,
      tw_monthly_revenue: twExtras?.monthly_revenue ?? null,
      tw_compliance_and_daytrading: twExtras?.gate ?? null,
      tw_institutional_flow: twInstFlow,
      tw_finmind_fundamentals: twFinMind,
      us_sec_financials: usSecFin,
      yahoo_quote_summary: yahooSummary,
      recent_news: yahooNewsRes.news,
      suggested_candidates: [],
      data_sources: sources,
      degraded_reasons: degradedReasons,
      missing_fields: missingFields,
      fetch_time_utc: nowIso,
    },
    historical: y.historical,
  };
}
