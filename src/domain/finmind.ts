/**
 * FinMind REST API v4 client & Taiwan stock deep-data extractor (TWSE & TPEx OTC).
 * - Endpoint: https://api.finmindtrade.com/api/v4/data
 * - Works anonymously (300 req/hr) or with optional FINMIND_TOKEN secret (600+ req/hr).
 * - Uses Cloudflare Edge Cache (`caches.default`) aggressively (1h–12h) to preserve quota.
 * - Gracefully degrades on HTTP 402 (rate limit) or network timeout without fabricating values.
 */

import {
  summarizeInstitutionalFlow,
  type TwInstitutionalDayRecord,
  type TwInstitutionalFlowResult,
} from "./tw-institutional.js";

const FINMIND_API_URL = "https://api.finmindtrade.com/api/v4/data";
const FINMIND_TIMEOUT_MS = 8000;
const USER_AGENT = "invest-committee-mcp/1.0 (+https://github.com/b8801122-wq/invest-committee)";

export interface FinMindEnvelope<T> {
  msg?: string;
  status?: number;
  data?: T[];
}

export interface FinMindPerRow {
  date: string;
  stock_id: string;
  dividend_yield: number;
  PER: number;
  PBR: number;
}

export interface FinMindStatementRow {
  date: string;
  stock_id: string;
  type: string;
  value: number;
  origin_name?: string;
}

export interface FinMindDividendRow {
  date: string;
  stock_id: string;
  year?: string;
  CashEarningsDistribution?: number;
  CashStatutorySurplus?: number;
  StockEarningsDistribution?: number;
  StockStatutorySurplus?: number;
  CashExDividendTradingDate?: string;
}

export interface FinMindMarginRow {
  date: string;
  stock_id: string;
  MarginPurchaseTodayBalance: number;
  MarginPurchaseYesterdayBalance: number;
  MarginPurchaseLimit: number;
  ShortSaleTodayBalance: number;
  ShortSaleYesterdayBalance: number;
}

export interface FinMindInstRow {
  date: string;
  stock_id: string;
  name: string;
  buy: number;
  sell: number;
}

export interface TwFinMindFundamentalsResult {
  status: "ok" | "partial" | "rate_limited" | "error";
  valuation_5y: {
    latest_date: string | null;
    pe: number | null;
    pb: number | null;
    dividend_yield_pct: number | null;
    pe_5y_percentile: number | null;
    pe_5y_min: number | null;
    pe_5y_median: number | null;
    pe_5y_max: number | null;
    pe_samples_count: number;
  } | null;
  financials: {
    latest_fiscal_year: string | null;
    latest_bs_date: string | null;
    annual_revenues_twd: number[]; // Up to 5 completed calendar years (oldest -> newest)
    annual_net_incomes_twd: number[]; // Up to 5 completed calendar years
    quarterly_gross_margins_pct: number[]; // Up to 8 quarters
    latest_revenue_yoy_pct: number | null;
    operating_margin_pct: number | null;
    debt_to_asset_ratio_pct: number | null;
    net_income_cash_ratio: number | null;
    fcf_margin_pct: number | null;
    latest_operating_cash_flow_twd: number | null;
    latest_free_cash_flow_twd: number | null;
  } | null;
  dividends_5y: {
    years_count: number;
    avg_cash_dividend: number | null;
    latest_cash_dividend: number | null;
    records: Array<{
      year: string;
      cash_dividend: number;
      stock_dividend: number;
      ex_dividend_date: string | null;
    }>;
  } | null;
  margin_trading: {
    latest_date: string | null;
    margin_balance_lots: number | null;
    margin_5d_change_lots: number | null;
    margin_utilization_pct: number | null;
    short_balance_lots: number | null;
    short_5d_change_lots: number | null;
    signal: string;
  } | null;
  source: string;
  note: string | null;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function isoYearsAgo(years: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
}

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

async function fetchFinMindDataset<T>(
  dataset: string,
  stockCode: string,
  startDate: string,
  cacheTtlSec: number,
  token?: string,
): Promise<{ rows: T[]; rateLimited: boolean; error?: string }> {
  const params = new URLSearchParams({
    dataset,
    data_id: stockCode,
    start_date: startDate,
  });
  const url = `${FINMIND_API_URL}?${params.toString()}`;

  const cfCache =
    typeof caches !== "undefined" && "default" in caches
      ? (caches as unknown as { default: Cache }).default
      : null;
  // Cache key excludes auth token so cached public datasets can be shared safely
  const cacheKey = new Request(url, { method: "GET" });

  if (cfCache) {
    const cached = await cfCache.match(cacheKey);
    if (cached) {
      const json = (await cached.json()) as FinMindEnvelope<T>;
      return { rows: Array.isArray(json.data) ? json.data : [], rateLimited: false };
    }
  }

  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Accept: "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(FINMIND_TIMEOUT_MS),
    });

    if (response.status === 402 || response.status === 429) {
      return { rows: [], rateLimited: true, error: `FinMind 達每小時配額上限 (HTTP ${response.status})` };
    }
    if (!response.ok) {
      return { rows: [], rateLimited: false, error: `FinMind HTTP ${response.status}` };
    }

    const text = await response.text();
    const json = JSON.parse(text) as FinMindEnvelope<T>;
    if (json.status === 402 || json.status === 429) {
      return { rows: [], rateLimited: true, error: json.msg ?? "FinMind rate limit reached" };
    }

    const rows = Array.isArray(json.data) ? json.data : [];
    if (cfCache && rows.length > 0) {
      try {
        await cfCache.put(
          cacheKey,
          new Response(text, {
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": `public, max-age=${cacheTtlSec}`,
            },
          }),
        );
      } catch {
        // Ignore cache write errors
      }
    }

    return { rows, rateLimited: false };
  } catch (err) {
    return {
      rows: [],
      rateLimited: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Pure parser: 5-year PE/PB valuation percentile from TaiwanStockPER rows.
 */
export function parseFinMindPer5y(
  rows: FinMindPerRow[],
): TwFinMindFundamentalsResult["valuation_5y"] {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const latest = sorted[sorted.length - 1]!;

  const positivePes = sorted
    .map((r) => r.PER)
    .filter((pe) => typeof pe === "number" && Number.isFinite(pe) && pe > 0 && pe < 500)
    .sort((a, b) => a - b);

  const latestPe = latest.PER > 0 ? round2(latest.PER) : null;
  let percentile: number | null = null;
  if (latestPe != null && positivePes.length >= 20) {
    const lessOrEqual = positivePes.filter((pe) => pe <= latestPe).length;
    percentile = round2((lessOrEqual / positivePes.length) * 100);
  }

  const median =
    positivePes.length > 0 ? round2(positivePes[Math.floor(positivePes.length / 2)]!) : null;

  return {
    latest_date: latest.date,
    pe: latestPe,
    pb: latest.PBR > 0 ? round2(latest.PBR) : null,
    dividend_yield_pct: Number.isFinite(latest.dividend_yield) ? round2(latest.dividend_yield) : null,
    pe_5y_percentile: percentile,
    pe_5y_min: positivePes.length > 0 ? round2(positivePes[0]!) : null,
    pe_5y_median: median,
    pe_5y_max: positivePes.length > 0 ? round2(positivePes[positivePes.length - 1]!) : null,
    pe_samples_count: positivePes.length,
  };
}

/**
 * Pure parser: Taiwan financial statements (single-quarter IS + instant BS + YTD cumulative CF).
 */
export function parseFinMindFinancials(params: {
  incomeRows: FinMindStatementRow[];
  balanceRows: FinMindStatementRow[];
  cashFlowRows: FinMindStatementRow[];
}): TwFinMindFundamentalsResult["financials"] {
  const { incomeRows, balanceRows, cashFlowRows } = params;
  if (incomeRows.length === 0 && balanceRows.length === 0 && cashFlowRows.length === 0) {
    return null;
  }

  // Group Income Statement by quarter date
  const isByQuarter = new Map<string, Map<string, number>>();
  for (const r of incomeRows) {
    if (typeof r.value !== "number" || !Number.isFinite(r.value)) continue;
    let qMap = isByQuarter.get(r.date);
    if (!qMap) {
      qMap = new Map();
      isByQuarter.set(r.date, qMap);
    }
    qMap.set(r.type, r.value);
  }

  const pickIsVal = (qMap: Map<string, number>, keys: string[]): number | null => {
    for (const k of keys) {
      const v = qMap.get(k);
      if (v != null) return v;
    }
    return null;
  };

  // Sum 4 quarters per completed calendar year (single-quarter IS rows)
  const yearlyRevMap = new Map<string, { sum: number; quarters: number }>();
  const yearlyNiMap = new Map<string, { sum: number; quarters: number }>();
  const yearlyOpIncMap = new Map<string, { sum: number; quarters: number }>();
  const quarterlyGm: Array<{ date: string; gm: number }> = [];

  for (const [date, qMap] of [...isByQuarter.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const year = date.slice(0, 4);
    const rev = pickIsVal(qMap, ["Revenue"]);
    const gp = pickIsVal(qMap, ["GrossProfit"]);
    const opInc = pickIsVal(qMap, ["OperatingIncome"]);
    const ni = pickIsVal(qMap, [
      "EquityAttributableToOwnersOfParent",
      "IncomeAfterTaxes",
      "IncomeAfterTax",
    ]);

    if (rev != null) {
      const entry = yearlyRevMap.get(year) ?? { sum: 0, quarters: 0 };
      entry.sum += rev;
      entry.quarters += 1;
      yearlyRevMap.set(year, entry);
    }
    if (ni != null) {
      const entry = yearlyNiMap.get(year) ?? { sum: 0, quarters: 0 };
      entry.sum += ni;
      entry.quarters += 1;
      yearlyNiMap.set(year, entry);
    }
    if (opInc != null) {
      const entry = yearlyOpIncMap.get(year) ?? { sum: 0, quarters: 0 };
      entry.sum += opInc;
      entry.quarters += 1;
      yearlyOpIncMap.set(year, entry);
    }
    if (rev != null && rev > 0 && gp != null) {
      quarterlyGm.push({ date, gm: round2((gp / rev) * 100) });
    }
  }

  const fullRevYears = [...yearlyRevMap.entries()]
    .filter(([, v]) => v.quarters === 4)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-5);
  const fullNiYears = [...yearlyNiMap.entries()]
    .filter(([, v]) => v.quarters === 4)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-5);

  const latestFullYear =
    fullRevYears[fullRevYears.length - 1]?.[0] ??
    fullNiYears[fullNiYears.length - 1]?.[0] ??
    null;

  let latestRevYoY: number | null = null;
  if (fullRevYears.length >= 2) {
    const prev = fullRevYears[fullRevYears.length - 2]![1].sum;
    const curr = fullRevYears[fullRevYears.length - 1]![1].sum;
    if (prev > 0) latestRevYoY = round2(((curr - prev) / prev) * 100);
  }

  let opMarginPct: number | null = null;
  if (latestFullYear) {
    const revEntry = yearlyRevMap.get(latestFullYear);
    const opEntry = yearlyOpIncMap.get(latestFullYear);
    if (revEntry && revEntry.quarters === 4 && revEntry.sum > 0 && opEntry && opEntry.quarters === 4) {
      opMarginPct = round2((opEntry.sum / revEntry.sum) * 100);
    }
  }

  // Balance sheet: latest snapshot date (TotalAssets & Liabilities)
  const bsByDate = new Map<string, Map<string, number>>();
  for (const r of balanceRows) {
    if (typeof r.value !== "number" || !Number.isFinite(r.value)) continue;
    let m = bsByDate.get(r.date);
    if (!m) {
      m = new Map();
      bsByDate.set(r.date, m);
    }
    m.set(r.type, r.value);
  }
  const latestBsDate = [...bsByDate.keys()].sort().pop() ?? null;
  let debtToAssetPct: number | null = null;
  if (latestBsDate) {
    const m = bsByDate.get(latestBsDate)!;
    const assets = m.get("TotalAssets");
    const liabilities = m.get("Liabilities") ?? m.get("TotalLiabilities");
    const equity = m.get("Equity");
    if (assets != null && assets > 0) {
      if (liabilities != null) {
        debtToAssetPct = round2((liabilities / assets) * 100);
      } else if (equity != null) {
        debtToAssetPct = round2(((assets - equity) / assets) * 100);
      }
    }
  }

  // Cash flow statement: rows are cumulative YTD! Full year = YYYY-12-31 entry.
  const cfQ4ByYear = new Map<string, Map<string, number>>();
  for (const r of cashFlowRows) {
    if (!r.date.endsWith("-12-31")) continue;
    if (typeof r.value !== "number" || !Number.isFinite(r.value)) continue;
    const year = r.date.slice(0, 4);
    let m = cfQ4ByYear.get(year);
    if (!m) {
      m = new Map();
      cfQ4ByYear.set(year, m);
    }
    m.set(r.type, r.value);
  }

  const cfYear =
    (latestFullYear && cfQ4ByYear.has(latestFullYear) ? latestFullYear : null) ??
    [...cfQ4ByYear.keys()].sort().pop() ??
    null;

  let latestOcf: number | null = null;
  let latestFcf: number | null = null;
  let cashRatio: number | null = null;
  let fcfMarginPct: number | null = null;

  if (cfYear) {
    const cfMap = cfQ4ByYear.get(cfYear)!;
    const ocf =
      cfMap.get("CashFlowsFromOperatingActivities") ??
      cfMap.get("NetCashInflowFromOperatingActivities") ??
      null;
    const capex = cfMap.get("PropertyAndPlantAndEquipment") ?? null;

    if (ocf != null) {
      latestOcf = Math.round(ocf);
      if (capex != null) {
        latestFcf = Math.round(ocf - Math.abs(capex));
      }

      const matchedNi = yearlyNiMap.get(cfYear);
      if (matchedNi && matchedNi.quarters === 4 && matchedNi.sum !== 0) {
        cashRatio = round2(ocf / matchedNi.sum);
      }
      const matchedRev = yearlyRevMap.get(cfYear);
      if (latestFcf != null && matchedRev && matchedRev.quarters === 4 && matchedRev.sum > 0) {
        fcfMarginPct = round2((latestFcf / matchedRev.sum) * 100);
      }
    }
  }

  return {
    latest_fiscal_year: latestFullYear,
    latest_bs_date: latestBsDate,
    annual_revenues_twd: fullRevYears.map(([, v]) => Math.round(v.sum)),
    annual_net_incomes_twd: fullNiYears.map(([, v]) => Math.round(v.sum)),
    quarterly_gross_margins_pct: quarterlyGm.slice(-8).map((x) => x.gm),
    latest_revenue_yoy_pct: latestRevYoY,
    operating_margin_pct: opMarginPct,
    debt_to_asset_ratio_pct: debtToAssetPct,
    net_income_cash_ratio: cashRatio,
    fcf_margin_pct: fcfMarginPct,
    latest_operating_cash_flow_twd: latestOcf,
    latest_free_cash_flow_twd: latestFcf,
  };
}

/**
 * Pure parser: 5-year Taiwan dividend summary (cash + stock dividends).
 */
export function parseFinMindDividends(
  rows: FinMindDividendRow[],
): TwFinMindFundamentalsResult["dividends_5y"] {
  if (rows.length === 0) return null;

  // Aggregate by payout year (some stocks like 2330 pay quarterly dividends in the same year)
  const byYear = new Map<
    string,
    { cash: number; stock: number; latestExDate: string | null }
  >();
  for (const r of rows) {
    const yr = r.date.slice(0, 4);
    const cash = (r.CashEarningsDistribution ?? 0) + (r.CashStatutorySurplus ?? 0);
    const stock = (r.StockEarningsDistribution ?? 0) + (r.StockStatutorySurplus ?? 0);
    if (cash === 0 && stock === 0) continue;

    const existing = byYear.get(yr) ?? { cash: 0, stock: 0, latestExDate: null };
    existing.cash += cash;
    existing.stock += stock;
    if (r.CashExDividendTradingDate && (!existing.latestExDate || r.CashExDividendTradingDate > existing.latestExDate)) {
      existing.latestExDate = r.CashExDividendTradingDate;
    }
    byYear.set(yr, existing);
  }

  const records = [...byYear.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-5)
    .map(([year, v]) => ({
      year,
      cash_dividend: round2(v.cash),
      stock_dividend: round2(v.stock),
      ex_dividend_date: v.latestExDate,
    }));

  if (records.length === 0) return null;
  const avgCash = round2(
    records.reduce((acc, r) => acc + r.cash_dividend, 0) / records.length,
  );

  return {
    years_count: records.length,
    avg_cash_dividend: avgCash,
    latest_cash_dividend: records[records.length - 1]!.cash_dividend,
    records,
  };
}

/**
 * Pure parser: recent 5-day Taiwan margin purchase & short sale balance changes.
 */
export function parseFinMindMargin(
  rows: FinMindMarginRow[],
): TwFinMindFundamentalsResult["margin_trading"] {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const latest = sorted[sorted.length - 1]!;
  const baseIdx = Math.max(0, sorted.length - 5);
  const prev5 = sorted[baseIdx]!;

  const margin5dDelta = latest.MarginPurchaseTodayBalance - prev5.MarginPurchaseYesterdayBalance;
  const short5dDelta = latest.ShortSaleTodayBalance - prev5.ShortSaleYesterdayBalance;
  const utilization =
    latest.MarginPurchaseLimit > 0
      ? round2((latest.MarginPurchaseTodayBalance / latest.MarginPurchaseLimit) * 100)
      : null;

  let signal = "融資券變化溫和";
  if (utilization != null && utilization >= 40) {
    signal = `融資使用率偏高（${utilization}%），籌碼偏向散戶須防回檔殺融資`;
  } else if (prev5.MarginPurchaseYesterdayBalance > 0) {
    const pctChange = (margin5dDelta / prev5.MarginPurchaseYesterdayBalance) * 100;
    if (pctChange >= 10) {
      signal = `近5日融資大增 ${round2(pctChange)}%（若股價滯漲須防散戶接刀）`;
    } else if (pctChange <= -10) {
      signal = `近5日融資大減 ${round2(Math.abs(pctChange))}%（浮額清洗）`;
    }
  }

  return {
    latest_date: latest.date,
    margin_balance_lots: latest.MarginPurchaseTodayBalance,
    margin_5d_change_lots: margin5dDelta,
    margin_utilization_pct: utilization,
    short_balance_lots: latest.ShortSaleTodayBalance,
    short_5d_change_lots: short5dDelta,
    signal,
  };
}

/**
 * Pure parser: FinMind institutional investors rows (used as OTC .TWO fallback for TWSE T86).
 */
export function parseFinMindInstitutionalFlow(rows: FinMindInstRow[]): TwInstitutionalFlowResult {
  const byDate = new Map<string, { foreign: number; trust: number; dealer: number }>();
  for (const r of rows) {
    const net = (r.buy ?? 0) - (r.sell ?? 0);
    const acc = byDate.get(r.date) ?? { foreign: 0, trust: 0, dealer: 0 };
    if (r.name === "Foreign_Investor" || r.name === "Foreign_Dealer_Self") {
      acc.foreign += net;
    } else if (r.name === "Investment_Trust") {
      acc.trust += net;
    } else if (r.name === "Dealer_self" || r.name === "Dealer_Hedging") {
      acc.dealer += net;
    }
    byDate.set(r.date, acc);
  }

  const dailyRecords: TwInstitutionalDayRecord[] = [...byDate.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-5)
    .map(([date, v]) => ({
      date,
      foreign_net_shares: Math.round(v.foreign),
      trust_net_shares: Math.round(v.trust),
      dealer_net_shares: Math.round(v.dealer),
      total_net_shares: Math.round(v.foreign + v.trust + v.dealer),
    }));

  const summary = summarizeInstitutionalFlow(dailyRecords);
  if (dailyRecords.length > 0) {
    summary.source = "FinMind TaiwanStockInstitutionalInvestorsBuySell（上市/上櫃）";
  }
  return summary;
}

/**
 * Fetch lightweight FinMind fallback (valuation + 5-day institutional flow) for OTC (.TWO) stocks.
 */
export async function fetchFinMindOtcFallback(
  stockCode: string,
  token?: string,
): Promise<{
  valuation: { pe: number | null; pb: number | null; dividend_yield_pct: number | null; source: string } | null;
  institutionalFlow: TwInstitutionalFlowResult;
}> {
  const code = stockCode.replace(/\.(TW|TWO)$/i, "").trim();
  const [perRes, instRes] = await Promise.all([
    fetchFinMindDataset<FinMindPerRow>("TaiwanStockPER", code, isoDaysAgo(30), 21600, token),
    fetchFinMindDataset<FinMindInstRow>(
      "TaiwanStockInstitutionalInvestorsBuySell",
      code,
      isoDaysAgo(15),
      3600,
      token,
    ),
  ]);

  const parsedPer = parseFinMindPer5y(perRes.rows);
  const valuation = parsedPer
    ? {
        pe: parsedPer.pe,
        pb: parsedPer.pb,
        dividend_yield_pct: parsedPer.dividend_yield_pct,
        source: "FinMind TaiwanStockPER（上櫃/歷史退回源）",
      }
    : null;

  return {
    valuation,
    institutionalFlow: parseFinMindInstitutionalFlow(instRes.rows),
  };
}

/**
 * Full FinMind deep-data fetch for single-stock snapshot (5y PER, financials, dividends, margin).
 * Skips corporate statements for ETFs to save subrequests and quota.
 */
export async function fetchFinMindTwDeepData(
  stockCode: string,
  options: { isEtf?: boolean; includeInstitutionalFallback?: boolean; token?: string } = {},
): Promise<{
  fundamentals: TwFinMindFundamentalsResult;
  institutionalFallback: TwInstitutionalFlowResult | null;
}> {
  const code = stockCode.replace(/\.(TW|TWO)$/i, "").trim();
  const token = options.token;

  if (options.isEtf) {
    const [marginRes, instRes] = await Promise.all([
      fetchFinMindDataset<FinMindMarginRow>(
        "TaiwanStockMarginPurchaseShortSale",
        code,
        isoDaysAgo(15),
        3600,
        token,
      ),
      options.includeInstitutionalFallback
        ? fetchFinMindDataset<FinMindInstRow>(
            "TaiwanStockInstitutionalInvestorsBuySell",
            code,
            isoDaysAgo(15),
            3600,
            token,
          )
        : Promise.resolve({ rows: [] as FinMindInstRow[], rateLimited: false }),
    ]);

    const margin = parseFinMindMargin(marginRes.rows);
    const rateLimited = marginRes.rateLimited || instRes.rateLimited;
    return {
      fundamentals: {
        status: rateLimited ? "rate_limited" : margin ? "ok" : "partial",
        valuation_5y: null,
        financials: null,
        dividends_5y: null,
        margin_trading: margin,
        source: "FinMind API v4（ETF 僅查詢融資券/籌碼）",
        note: rateLimited ? "FinMind 達每小時配額上限，可設定 FINMIND_TOKEN 提升額度" : null,
      },
      institutionalFallback: options.includeInstitutionalFallback
        ? parseFinMindInstitutionalFlow(instRes.rows)
        : null,
    };
  }

  const start5y = isoYearsAgo(5);
  const start2y = isoYearsAgo(2);
  const start1y = isoYearsAgo(1);
  const start15d = isoDaysAgo(15);

  const [perRes, isRes, bsRes, cfRes, divRes, marginRes, instRes] = await Promise.all([
    fetchFinMindDataset<FinMindPerRow>("TaiwanStockPER", code, start5y, 21600, token),
    fetchFinMindDataset<FinMindStatementRow>("TaiwanStockFinancialStatements", code, start5y, 43200, token),
    fetchFinMindDataset<FinMindStatementRow>("TaiwanStockBalanceSheet", code, start1y, 43200, token),
    fetchFinMindDataset<FinMindStatementRow>("TaiwanStockCashFlowsStatement", code, start2y, 43200, token),
    fetchFinMindDataset<FinMindDividendRow>("TaiwanStockDividend", code, start5y, 43200, token),
    fetchFinMindDataset<FinMindMarginRow>("TaiwanStockMarginPurchaseShortSale", code, start15d, 3600, token),
    options.includeInstitutionalFallback
      ? fetchFinMindDataset<FinMindInstRow>(
          "TaiwanStockInstitutionalInvestorsBuySell",
          code,
          start15d,
          3600,
          token,
        )
      : Promise.resolve({ rows: [] as FinMindInstRow[], rateLimited: false }),
  ]);

  const anyRateLimited = [perRes, isRes, bsRes, cfRes, divRes, marginRes, instRes].some(
    (r) => r.rateLimited,
  );
  const valuation5y = parseFinMindPer5y(perRes.rows);
  const financials = parseFinMindFinancials({
    incomeRows: isRes.rows,
    balanceRows: bsRes.rows,
    cashFlowRows: cfRes.rows,
  });
  const dividends5y = parseFinMindDividends(divRes.rows);
  const marginTrading = parseFinMindMargin(marginRes.rows);

  const hasAny = Boolean(valuation5y || financials || dividends5y || marginTrading);
  const status: TwFinMindFundamentalsResult["status"] = anyRateLimited
    ? hasAny
      ? "partial"
      : "rate_limited"
    : hasAny
      ? "ok"
      : "error";

  const note = anyRateLimited
    ? "部分 FinMind 請求達每小時限額（匿名 300/hr），建議設定 wrangler secret put FINMIND_TOKEN 升級至 600/hr。"
    : null;

  return {
    fundamentals: {
      status,
      valuation_5y: valuation5y,
      financials,
      dividends_5y: dividends5y,
      margin_trading: marginTrading,
      source: "FinMind API v4 (PER/財報三表/股利/融資券)",
      note,
    },
    institutionalFallback: options.includeInstitutionalFallback
      ? parseFinMindInstitutionalFlow(instRes.rows)
      : null,
  };
}
