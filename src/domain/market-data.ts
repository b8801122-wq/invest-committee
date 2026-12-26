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

const FETCH_TIMEOUT_MS = 8000;
const USER_AGENT =
  "Mozilla/5.0 (compatible; invest-committee-mcp/1.0; +https://github.com/b8801122-wq/invest-committee)";

export interface YahooChartResult {
  yahoo_symbol: string;
  instrument_type: string | null;
  currency: string | null;
  exchange_name: string | null;
  short_name: string | null;
  current_price: number | null;
  previous_close: number | null;
  change_pct: number | null;
  latest_date: string | null;
  latest_volume: number | null;
  latest_turnover_estimate: number | null;
  historical: OhlcvBar[];
  data_source: string;
}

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
  data_sources: string[];
  degraded_reasons: string[];
  missing_fields: string[];
  fetch_time_utc: string;
}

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

interface RawYahooResponse {
  chart?: {
    result?: Array<{
      meta?: {
        symbol?: string;
        instrumentType?: string;
        currency?: string;
        exchangeName?: string;
        shortName?: string;
        longName?: string;
        regularMarketPrice?: number;
        chartPreviousClose?: number;
        previousClose?: number;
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
      };
    }>;
    error?: { code?: string; description?: string } | null;
  };
}

export async function fetchYahooHistory(
  yahooCandidates: string[],
  range: "3mo" | "6mo" | "1y" | "2y" = "1y",
): Promise<{ data: YahooChartResult | null; errors: string[] }> {
  const errors: string[] = [];

  for (const candidate of yahooCandidates) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(candidate)}?range=${range}&interval=1d`;
    try {
      const json = await fetchJsonWithTimeout<RawYahooResponse>(url);
      const result = json.chart?.result?.[0];
      if (!result) {
        errors.push(`${candidate}: Yahoo Finance 無此標的資料`);
        continue;
      }

      const timestamps = result.timestamp ?? [];
      const quote = result.indicators?.quote?.[0];
      const opens = quote?.open ?? [];
      const highs = quote?.high ?? [];
      const lows = quote?.low ?? [];
      const closes = quote?.close ?? [];
      const volumes = quote?.volume ?? [];

      const historical: OhlcvBar[] = [];
      for (let i = 0; i < timestamps.length; i++) {
        const ts = timestamps[i];
        const o = opens[i];
        const h = highs[i];
        const l = lows[i];
        const c = closes[i];
        const v = volumes[i];
        if (ts == null || o == null || h == null || l == null || c == null) continue;
        const dateStr = new Date(ts * 1000).toISOString().slice(0, 10);
        historical.push({
          date: dateStr,
          open: round2(o),
          high: round2(h),
          low: round2(l),
          close: round2(c),
          volume: v != null && Number.isFinite(v) ? Math.round(v) : 0,
        });
      }

      // Deduplicate by date (keep latest entry for a trading day)
      const byDate = new Map<string, OhlcvBar>();
      for (const bar of historical) {
        byDate.set(bar.date, bar);
      }
      const deduped = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
      if (deduped.length === 0) {
        errors.push(`${candidate}: Yahoo Finance 回傳 K 線筆數為 0`);
        continue;
      }

      const latestBar = deduped[deduped.length - 1]!;
      const prevBar = deduped.length >= 2 ? deduped[deduped.length - 2] : undefined;
      const meta = result.meta ?? {};
      const currentPrice =
        parseNumberOrNull(meta.regularMarketPrice) ?? latestBar.close;
      const prevClose =
        prevBar?.close ??
        parseNumberOrNull(meta.previousClose) ??
        parseNumberOrNull(meta.chartPreviousClose);
      const changePct =
        currentPrice != null && prevClose != null && prevClose > 0
          ? round2(((currentPrice - prevClose) / prevClose) * 100)
          : null;
      const turnoverEst =
        currentPrice != null && latestBar.volume > 0
          ? Math.round(currentPrice * latestBar.volume)
          : null;

      return {
        data: {
          yahoo_symbol: meta.symbol ?? candidate,
          instrument_type: meta.instrumentType ?? null,
          currency: meta.currency ?? null,
          exchange_name: meta.exchangeName ?? null,
          short_name: meta.shortName ?? meta.longName ?? null,
          current_price: currentPrice != null ? round2(currentPrice) : null,
          previous_close: prevClose != null ? round2(prevClose) : null,
          change_pct: changePct,
          latest_date: latestBar.date,
          latest_volume: latestBar.volume,
          latest_turnover_estimate: turnoverEst,
          historical: deduped,
          data_source: `Yahoo Finance v8 (${meta.symbol ?? candidate})`,
        },
        errors,
      };
    } catch (err) {
      errors.push(`${candidate}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { data: null, errors };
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
        data_sources: [],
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
        data_sources: twExtras?.sources_used ?? [],
        degraded_reasons: [
          "Yahoo Finance 查無此代碼或連線失敗（依紅線不猜測替代標的，請確認代碼）",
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

  // Enrich with TWSE T86 + FinMind deep data (TW) or SEC EDGAR XBRL financials (US equity)
  const [twInstRaw, usSecFin] = await Promise.all([
    routed.market === "TW"
      ? fetchTwseInstitutionalFlow(
          routed.normalizedCode,
          y.historical.slice(-5).map((b) => b.date),
        )
      : Promise.resolve(null),
    routed.market === "US" && assetTypeHint !== "etf"
      ? fetchUsSecFinancials(routed.normalizedCode)
      : Promise.resolve(null),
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

  const degradedReasons: string[] = [];
  if (routed.market === "TW") {
    degradedReasons.push(
      "遠端 Cloudflare Worker 無法存取本機 twstock Docker / Futu OpenD，改用 Yahoo Finance v8、TWSE OpenAPI/T86 與 FinMind API v4 公開源。",
    );
  } else if (routed.market === "US") {
    degradedReasons.push(
      assetTypeHint === "etf"
        ? "遠端 Cloudflare Worker 未連線 Futu OpenD，改用 Yahoo Finance v8 公開源（ETF 不適用公司財報）。"
        : "遠端 Cloudflare Worker 未連線 Futu OpenD，改用 Yahoo Finance v8 與 SEC EDGAR XBRL 公開財報源。",
    );
  } else {
    degradedReasons.push(
      "遠端 Cloudflare Worker 未連線 Futu OpenD，改用 Yahoo Finance v8 免費公開行情源。",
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
      data_sources: sources,
      degraded_reasons: degradedReasons,
      missing_fields: missingFields,
      fetch_time_utc: nowIso,
    },
    historical: y.historical,
  };
}
