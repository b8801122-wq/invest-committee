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
  extractTwGovernanceForCode,
  fetchTpexSharedTables,
  fetchTwEtfIntel,
  fetchTwGovernanceSharedTables,
  fetchTwOpenJson,
  fetchTwseFhFinancialsMap,
  fetchTwseMarginMap,
  searchTwChineseCandidates,
  TW_FINANCIAL_HOLDING_CODES,
  type TwEtfIntel,
  type TwGovernanceAndEvents,
  type TwseFhQuarterlyFinancials,
  type TwseMarginSnapshot,
} from "./tw-open-intel.js";
import {
  fetchGoogleNewsZhTw,
  fetchTwMisRealtimeQuotes,
  type TwRealtimeQuote,
} from "./tw-realtime.js";
import {
  fetchYahooChartResilient,
  fetchYahooQuoteSummary,
  fetchYahooSearchAndNews,
  type YahooChartResult,
  type YahooNewsHeadline,
  type YahooQuoteSummaryResult,
  type YahooSearchCandidate,
} from "./yahoo-client.js";

export type {
  TwEtfIntel,
  TwGovernanceAndEvents,
  TwRealtimeQuote,
  TwseFhQuarterlyFinancials,
  TwseMarginSnapshot,
  YahooChartResult,
  YahooNewsHeadline,
  YahooQuoteSummaryResult,
  YahooSearchCandidate,
};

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
  tw_realtime_quote: TwRealtimeQuote | null;
  tw_valuation: TwExtrasResult["valuation"] | null;
  tw_monthly_revenue: TwExtrasResult["monthly_revenue"] | null;
  tw_compliance_and_daytrading: DayTradingGateStatus | null;
  tw_institutional_flow: TwInstitutionalFlowResult | null;
  tw_finmind_fundamentals: TwFinMindFundamentalsResult | null;
  tw_etf_intel: TwEtfIntel | null;
  tw_governance_and_events: TwGovernanceAndEvents | null;
  tw_margin_snapshot: TwseMarginSnapshot | null;
  tw_fh_financials: TwseFhQuarterlyFinancials | null;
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
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/exchangeReport/TWTB4U",
      3600,
    ),
  ]);

  // 1. Valuation (PE / PB / Yield)
  let pe: number | null = null;
  let pb: number | null = null;
  let dividendYield: number | null = null;
  let valSource = "未獲取（TWSE BWIBBU_ALL 無資料或屬上櫃股）";
  let foundInTwse = false;

  if (bwibbuRes.status === "fulfilled" && Array.isArray(bwibbuRes.value)) {
    const row = findByCode(bwibbuRes.value, code);
    if (row) {
      foundInTwse = true;
      pe = parseNumberOrNull(row.PEratio);
      pb = parseNumberOrNull(row.PBratio);
      dividendYield = parseNumberOrNull(row.DividendYield);
      valSource = "TWSE OpenAPI BWIBBU_ALL";
      sources.push(valSource);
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
    gateNotes.push(`上市處置名單已核對(${isDisposal ? "是" : "否"})`);
  } else {
    missing.push("tw_disposal_status");
    gateNotes.push("處置名單未獲取");
  }

  if (noticeRes.status === "fulfilled" && Array.isArray(noticeRes.value)) {
    isNotice = Boolean(findByCode(noticeRes.value, code));
    sources.push("TWSE OpenAPI announcement/notice");
    gateNotes.push(`上市注意股名單已核對(${isNotice ? "是" : "否"})`);
  } else {
    missing.push("tw_notice_status");
  }

  // E3: TPEx OTC native compliance & valuation check when not found in TWSE BWIBBU_ALL
  if (!foundInTwse) {
    const tpex = await fetchTpexSharedTables().catch(() => null);
    if (tpex) {
      const otcPer = tpex.peratio?.get(code);
      if (otcPer) {
        pe = otcPer.pe;
        pb = otcPer.pb;
        dividendYield = otcPer.dividend_yield_pct;
        valSource = "TPEx OpenAPI 上櫃估值";
        sources.push(valSource);
      } else if (bwibbuRes.status === "fulfilled") {
        missing.push("tw_valuation(PE/PB/殖利率)");
      }
      if (tpex.disposal) {
        const otcDisp = tpex.disposal.has(code);
        isDisposal = Boolean(isDisposal) || otcDisp;
        sources.push("TPEx OpenAPI 上櫃處置股");
        gateNotes.push(`上櫃處置名單已核對(${otcDisp ? "是" : "否"})`);
      }
      if (tpex.warning) {
        const otcWarn = tpex.warning.has(code);
        isNotice = Boolean(isNotice) || otcWarn;
        sources.push("TPEx OpenAPI 上櫃注意股");
        gateNotes.push(`上櫃注意名單已核對(${otcWarn ? "是" : "否"})`);
      }
    } else if (bwibbuRes.status === "fulfilled") {
      missing.push("tw_valuation(PE/PB/殖利率)");
    }
  }

  if (dtRes.status === "fulfilled" && Array.isArray(dtRes.value)) {
    const row = findByCode(dtRes.value, code);
    if (row) {
      const suspension = typeof row.Suspension === "string" ? row.Suspension.trim() : "";
      isEligibleDt = suspension === "" || suspension === "N";
      sources.push("TWSE OpenAPI TWTB4U");
      gateNotes.push("已比對上市當日沖銷資料");
    } else {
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
    sources_used: [...new Set(sources)],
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
  let routed = routeSymbol(rawSymbol, marketHint);

  if (routed.status === "ambiguous" || !routed.market) {
    const [twMatches, searchRes] = await Promise.all([
      searchTwChineseCandidates(rawSymbol, 5).catch(() => []),
      fetchYahooSearchAndNews(rawSymbol, { quotesCount: 5, newsCount: 0 }).catch(() => ({
        candidates: [],
        news: [],
      })),
    ]);

    const exactTw = twMatches.filter((m) => m.exact);
    if (exactTw.length === 1) {
      const hit = exactTw[0]!;
      routed = {
        input: rawSymbol,
        status: "resolved",
        market: "TW",
        normalizedCode: hit.code,
        yahooCandidates: [
          hit.yahoo_symbol,
          hit.exchange === "TWSE" ? `${hit.code}.TWO` : `${hit.code}.TW`,
        ],
        reason: `依 ${hit.exchange} 官方中文名錄精確解析「${hit.name}」→ ${hit.yahoo_symbol}`,
      };
    } else {
      const mergedCandidates: YahooSearchCandidate[] = [
        ...twMatches.map((m) => ({
          symbol: m.yahoo_symbol,
          shortname: m.name,
          exchange: m.exchange,
          quote_type: m.quote_type,
        })),
        ...searchRes.candidates.filter(
          (c) => !twMatches.some((m) => m.yahoo_symbol === c.symbol || m.code === c.symbol),
        ),
      ].slice(0, 6);

      const sources: string[] = [];
      if (twMatches.length > 0) sources.push("TWSE/TPEx 官方中文名錄");
      if (searchRes.candidates.length > 0) sources.push("Yahoo Finance v1 Search");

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
          tw_realtime_quote: null,
          tw_valuation: null,
          tw_monthly_revenue: null,
          tw_compliance_and_daytrading: null,
          tw_institutional_flow: null,
          tw_finmind_fundamentals: null,
          tw_etf_intel: null,
          tw_governance_and_events: null,
          tw_margin_snapshot: null,
          tw_fh_financials: null,
          us_sec_financials: null,
          yahoo_quote_summary: null,
          recent_news: [],
          suggested_candidates: mergedCandidates,
          data_sources: sources,
          degraded_reasons: [routed.reason],
          missing_fields: ["all_market_data"],
          fetch_time_utc: nowIso,
        },
        historical: [],
      };
    }
  }

  const cleanInitialTwCode = routed.normalizedCode.replace(/\.(TW|TWO)$/i, "").trim();
  const initialMisKind: "tse" | "otc" = routed.yahooCandidates[0]?.endsWith(".TWO") ? "otc" : "tse";

  const yahooPromise = fetchYahooHistory(routed.yahooCandidates, range);
  const twPromise =
    routed.market === "TW" ? fetchTwseExtras(routed.normalizedCode) : Promise.resolve(null);
  const initialMisPromise =
    routed.market === "TW"
      ? fetchTwMisRealtimeQuotes([{ code: cleanInitialTwCode, marketKind: initialMisKind }]).catch(
          () => new Map<string, TwRealtimeQuote>(),
        )
      : Promise.resolve(new Map<string, TwRealtimeQuote>());

  const [yahooRes, twExtras, initialMisMap] = await Promise.all([
    yahooPromise,
    twPromise,
    initialMisPromise,
  ]);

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
        tw_realtime_quote: null,
        tw_valuation: twExtras?.valuation ?? null,
        tw_monthly_revenue: twExtras?.monthly_revenue ?? null,
        tw_compliance_and_daytrading: twExtras?.gate ?? null,
        tw_institutional_flow: null,
        tw_finmind_fundamentals: null,
        tw_etf_intel: null,
        tw_governance_and_events: null,
        tw_margin_snapshot: null,
        tw_fh_financials: null,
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
  const cleanTwCode = routed.normalizedCode.replace(/\.(TW|TWO)$/i, "").trim();
  const isTwEtf = routed.market === "TW" && assetTypeHint === "etf";
  const isTwEquity = routed.market === "TW" && assetTypeHint !== "etf";
  const isTwFh = isTwEquity && TW_FINANCIAL_HOLDING_CODES.has(cleanTwCode);
  const twMisMarketKind: "tse" | "otc" = y.yahoo_symbol.endsWith(".TWO") ? "otc" : "tse";
  const initialMisQuote = routed.market === "TW" ? (initialMisMap.get(cleanTwCode) ?? null) : null;
  const needMisFallback = routed.market === "TW" && !initialMisQuote && twMisMarketKind !== initialMisKind;

  // Enrich Google News zh-TW query with official Chinese short name when available (e.g. "環球晶 6488")
  const rawCjkName = /[\u4e00-\u9fff]/.test(rawSymbol) ? rawSymbol.trim() : null;
  const twZhName = initialMisQuote?.name || rawCjkName;
  const gnewsQuery =
    routed.market === "TW"
      ? twZhName
        ? `${twZhName} ${cleanTwCode}`
        : `${cleanTwCode} 台股`
      : routed.market === "HK"
        ? `${routed.normalizedCode} 港股`
        : "";

  // Enrich in parallel: fallback TWSE MIS (if OTC mismatch) / Google News zh-TW / T86 / SEC EDGAR / Yahoo v10 / TW E1-E3 Intel
  const [
    twInstRaw,
    usSecFin,
    yahooSummary,
    yahooNewsRes,
    twEtfIntel,
    twGovTables,
    twMarginMap,
    twFhMap,
    fallbackMisMap,
    googleNewsZhTw,
  ] = await Promise.all([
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
    isTwEtf ? fetchTwEtfIntel(cleanTwCode, { includeProfile: true }).catch(() => null) : Promise.resolve(null),
    isTwEquity
      ? fetchTwGovernanceSharedTables({ includeShortfallAndNews: true }).catch(() => null)
      : Promise.resolve(null),
    routed.market === "TW" ? fetchTwseMarginMap().catch(() => null) : Promise.resolve(null),
    isTwFh ? fetchTwseFhFinancialsMap().catch(() => null) : Promise.resolve(null),
    needMisFallback
      ? fetchTwMisRealtimeQuotes([{ code: cleanTwCode, marketKind: twMisMarketKind }]).catch(
          () => new Map<string, TwRealtimeQuote>(),
        )
      : Promise.resolve(new Map<string, TwRealtimeQuote>()),
    gnewsQuery ? fetchGoogleNewsZhTw(gnewsQuery, 4).catch(() => []) : Promise.resolve([]),
  ]);

  const twRealtimeQuote =
    routed.market === "TW" ? (initialMisQuote ?? fallbackMisMap.get(cleanTwCode) ?? null) : null;
  const useMisRealtime =
    twRealtimeQuote != null &&
    twRealtimeQuote.price != null &&
    (twRealtimeQuote.date ?? "") >= (y.latest_date ?? "");

  const effectivePrice = useMisRealtime ? twRealtimeQuote.price : y.current_price;
  const effectivePrevClose = useMisRealtime
    ? (twRealtimeQuote.previous_close ?? y.previous_close)
    : y.previous_close;
  const effectiveChangePct = useMisRealtime
    ? (twRealtimeQuote.change_pct ?? y.change_pct)
    : y.change_pct;
  const effectiveLatestDate = useMisRealtime
    ? (twRealtimeQuote.date ?? y.latest_date)
    : y.latest_date;
  const effectiveCompanyName = twRealtimeQuote?.name || y.short_name;

  // Merge Traditional Chinese Google News RSS ahead of Yahoo English news (deduped, max 5)
  const mergedNews: YahooNewsHeadline[] = [];
  const seenNewsTitles = new Set<string>();
  for (const item of [...googleNewsZhTw, ...yahooNewsRes.news]) {
    const key = item.title.trim().toLowerCase();
    if (!key || seenNewsTitles.has(key)) continue;
    seenNewsTitles.add(key);
    mergedNews.push(item);
    if (mergedNews.length >= 5) break;
  }

  const twGovEvents = twGovTables ? extractTwGovernanceForCode(twGovTables, cleanTwCode) : null;
  const twMarginSnap = twMarginMap ? (twMarginMap.get(cleanTwCode) ?? null) : null;
  const twFhFin = twFhMap ? (twFhMap.get(cleanTwCode) ?? null) : null;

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

    // Backfill valuation from FinMind PER when TWSE & TPEx had no entry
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
        source: "FinMind TaiwanStockPER（歷史退回源）",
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
  if (twRealtimeQuote) {
    sources.push(twRealtimeQuote.source);
  }
  if (twInstFlow && twInstFlow.days_available > 0 && !sources.includes(twInstFlow.source)) {
    sources.push(twInstFlow.source);
  }
  if (twEtfIntel) sources.push(twEtfIntel.source);
  if (twGovEvents) {
    for (const s of twGovEvents.sources) {
      if (!sources.includes(s)) sources.push(s);
    }
  }
  if (twMarginSnap) sources.push(twMarginSnap.source);
  if (twFhFin) sources.push(twFhFin.source);
  if (twFinMind && (twFinMind.status === "ok" || twFinMind.status === "partial")) {
    sources.push(twFinMind.source);
  }
  if (usSecFin && usSecFin.status === "ok") {
    sources.push(usSecFin.source);
  }
  if (yahooSummary) {
    sources.push(yahooSummary.source);
  }
  if (googleNewsZhTw.length > 0) {
    sources.push("Google News RSS (zh-TW)");
  }
  if (yahooNewsRes.news.length > 0) {
    sources.push("Yahoo Finance v1 News");
  }

  const degradedReasons: string[] = [];
  if (routed.market === "TW") {
    degradedReasons.push(
      "遠端 Cloudflare Worker 改用 TWSE MIS 即時報價、Yahoo Finance v8/v10、TWSE/TPEx OpenAPI、Google News RSS 與 FinMind API v4 公開源。",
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
      company_name: effectiveCompanyName,
      currency: y.currency,
      exchange: y.exchange_name,
      current_price: effectivePrice,
      previous_close: effectivePrevClose,
      change_pct: effectiveChangePct,
      fifty_two_week_high: y.fifty_two_week_high,
      fifty_two_week_low: y.fifty_two_week_low,
      latest_trading_date: effectiveLatestDate,
      latest_volume: y.latest_volume,
      latest_turnover_estimate: y.latest_turnover_estimate,
      historical_days_available: y.historical.length,
      tw_realtime_quote: twRealtimeQuote,
      tw_valuation: twValuation,
      tw_monthly_revenue: twExtras?.monthly_revenue ?? null,
      tw_compliance_and_daytrading: twExtras?.gate ?? null,
      tw_institutional_flow: twInstFlow,
      tw_finmind_fundamentals: twFinMind,
      tw_etf_intel: twEtfIntel,
      tw_governance_and_events: twGovEvents,
      tw_margin_snapshot: twMarginSnap,
      tw_fh_financials: twFhFin,
      us_sec_financials: usSecFin,
      yahoo_quote_summary: yahooSummary,
      recent_news: mergedNews,
      suggested_candidates: [],
      data_sources: [...new Set(sources)],
      degraded_reasons: degradedReasons,
      missing_fields: missingFields,
      fetch_time_utc: nowIso,
    },
    historical: y.historical,
  };
}
