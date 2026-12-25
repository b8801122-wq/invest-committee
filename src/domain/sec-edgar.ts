/**
 * US SEC EDGAR XBRL Company Facts financial extractor (100% free & keyless).
 * - Ticker -> CIK lookup: https://www.sec.gov/files/company_tickers.json
 * - XBRL facts: https://data.sec.gov/api/xbrl/companyfacts/CIK{10-digit}.json
 *
 * Uses SEC-compliant User-Agent header and Cloudflare Edge Cache (`caches.default`)
 * so ticker directory and audited filing JSONs are cached efficiently at the edge.
 */

const SEC_TIMEOUT_MS = 8000;
const SEC_USER_AGENT = "invest-committee-mcp/1.0 (contact@invest-committee.dev)";

export interface SecFactEntry {
  start?: string;
  end: string;
  val: number;
  form?: string;
  fp?: string;
  fy?: number;
  filed?: string;
}

export interface SecCompanyFactsPayload {
  cik?: number | string;
  entityName?: string;
  facts?: {
    "us-gaap"?: Record<
      string,
      {
        units?: {
          USD?: SecFactEntry[];
        };
      }
    >;
  };
}

export interface UsSecFinancialsResult {
  status: "ok" | "not_found" | "error";
  cik: string | null;
  entity_name: string | null;
  latest_fiscal_year_end: string | null;
  latest_filing_date: string | null;
  annual_revenues_usd: number[]; // Oldest to newest (up to 5 years)
  annual_net_incomes_usd: number[]; // Oldest to newest (up to 5 years)
  quarterly_gross_margins_pct: number[]; // Oldest to newest (up to 8 quarters)
  latest_revenue_yoy_pct: number | null;
  latest_operating_cash_flow_usd: number | null;
  latest_free_cash_flow_usd: number | null;
  latest_net_income_usd: number | null;
  latest_rd_expense_usd: number | null;
  net_income_cash_ratio: number | null;
  fcf_margin_pct: number | null;
  operating_margin_pct: number | null;
  debt_to_asset_ratio_pct: number | null;
  deferred_revenue_ratio_pct: number | null;
  source: string;
  note: string | null;
}

const REVENUE_TAGS = [
  "Revenues",
  "RevenueFromContractWithCustomerExcludingAssessedTax",
  "SalesRevenueNet",
  "RevenueFromContractWithCustomerIncludingAssessedTax",
  "SalesRevenueGoodsNet",
];

const NET_INCOME_TAGS = ["NetIncomeLoss", "ProfitLoss"];
const GROSS_PROFIT_TAGS = ["GrossProfit"];
const COST_OF_REV_TAGS = ["CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold"];
const OPERATING_INCOME_TAGS = ["OperatingIncomeLoss"];
const OCF_TAGS = [
  "NetCashProvidedByUsedInOperatingActivities",
  "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
];
const CAPEX_TAGS = [
  "PaymentsToAcquirePropertyPlantAndEquipment",
  "PaymentsToAcquireProductiveAssets",
];
const RD_TAGS = ["ResearchAndDevelopmentExpense"];
const ASSETS_TAGS = ["Assets"];
const LIABILITIES_TAGS = ["Liabilities"];
const EQUITY_TAGS = [
  "StockholdersEquity",
  "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
];
const DEFERRED_REV_TAGS = [
  "ContractWithCustomerLiabilityCurrent",
  "DeferredRevenueCurrent",
  "ContractWithCustomerLiability",
];

const ANNUAL_FORMS = new Set(["10-K", "10-K/A", "20-F", "20-F/A"]);
const FILING_FORMS = new Set(["10-K", "10-K/A", "10-Q", "10-Q/A", "20-F", "20-F/A"]);

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function durationDays(start?: string, end?: string): number | null {
  if (!start || !end) return null;
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.round((e - s) / 86_400_000);
}

interface PeriodValue {
  end: string;
  val: number;
  filed: string;
}

function extractAnnualSeriesForTag(
  usGaap: NonNullable<NonNullable<SecCompanyFactsPayload["facts"]>["us-gaap"]>,
  tag: string,
): PeriodValue[] {
  const entries = usGaap[tag]?.units?.USD;
  if (!Array.isArray(entries)) return [];

  // Deduplicate by fiscal period end date (preferring the most recently filed 10-K/20-F)
  const byEnd = new Map<string, PeriodValue>();
  for (const e of entries) {
    if (!e.form || !ANNUAL_FORMS.has(e.form)) continue;
    const days = durationDays(e.start, e.end);
    if (days == null || days < 320 || days > 400) continue;
    if (typeof e.val !== "number" || !Number.isFinite(e.val)) continue;

    const filed = e.filed ?? "";
    const existing = byEnd.get(e.end);
    if (!existing || filed >= existing.filed) {
      byEnd.set(e.end, { end: e.end, val: e.val, filed });
    }
  }

  return [...byEnd.values()].sort((a, b) => a.end.localeCompare(b.end));
}

function selectBestAnnualSeries(
  usGaap: NonNullable<NonNullable<SecCompanyFactsPayload["facts"]>["us-gaap"]>,
  candidateTags: string[],
  preferLargestOnTie = false,
): PeriodValue[] {
  let best: PeriodValue[] = [];
  for (const tag of candidateTags) {
    const series = extractAnnualSeriesForTag(usGaap, tag);
    if (series.length === 0) continue;
    if (best.length === 0) {
      best = series;
      continue;
    }
    const currLatest = series[series.length - 1]!;
    const bestLatest = best[best.length - 1]!;
    if (currLatest.end > bestLatest.end) {
      best = series;
    } else if (currLatest.end === bestLatest.end) {
      if (preferLargestOnTie && Math.abs(currLatest.val) > Math.abs(bestLatest.val)) {
        best = series;
      } else if (!preferLargestOnTie && series.length > best.length) {
        best = series;
      }
    }
  }
  return best;
}

function extractQuarterlyMap(
  usGaap: NonNullable<NonNullable<SecCompanyFactsPayload["facts"]>["us-gaap"]>,
  candidateTags: string[],
): Map<string, PeriodValue> {
  let bestMap = new Map<string, PeriodValue>();
  let bestLatestEnd = "";

  for (const tag of candidateTags) {
    const entries = usGaap[tag]?.units?.USD;
    if (!Array.isArray(entries)) continue;

    const byEnd = new Map<string, PeriodValue>();
    for (const e of entries) {
      if (!e.form || !FILING_FORMS.has(e.form)) continue;
      const days = durationDays(e.start, e.end);
      if (days == null || days < 70 || days > 110) continue;
      if (typeof e.val !== "number" || !Number.isFinite(e.val)) continue;

      const filed = e.filed ?? "";
      const existing = byEnd.get(e.end);
      if (!existing || filed >= existing.filed) {
        byEnd.set(e.end, { end: e.end, val: e.val, filed });
      }
    }

    const latestEnd = [...byEnd.keys()].sort().pop() ?? "";
    if (latestEnd > bestLatestEnd || (latestEnd === bestLatestEnd && byEnd.size > bestMap.size)) {
      bestMap = byEnd;
      bestLatestEnd = latestEnd;
    }
  }
  return bestMap;
}

function extractLatestInstant(
  usGaap: NonNullable<NonNullable<SecCompanyFactsPayload["facts"]>["us-gaap"]>,
  candidateTags: string[],
): PeriodValue | null {
  let best: PeriodValue | null = null;
  for (const tag of candidateTags) {
    const entries = usGaap[tag]?.units?.USD;
    if (!Array.isArray(entries)) continue;
    for (const e of entries) {
      if (!e.form || !FILING_FORMS.has(e.form)) continue;
      if (e.start) continue; // Instant balance sheet fact has no start date
      if (typeof e.val !== "number" || !Number.isFinite(e.val)) continue;
      const filed = e.filed ?? "";
      if (!best || e.end > best.end || (e.end === best.end && filed >= best.filed)) {
        best = { end: e.end, val: e.val, filed };
      }
    }
  }
  return best;
}

export function extractSecFinancials(
  payload: SecCompanyFactsPayload,
  cikPadded: string,
): UsSecFinancialsResult {
  const usGaap = payload.facts?.["us-gaap"];
  if (!usGaap) {
    return {
      status: "not_found",
      cik: cikPadded,
      entity_name: payload.entityName ?? null,
      latest_fiscal_year_end: null,
      latest_filing_date: null,
      annual_revenues_usd: [],
      annual_net_incomes_usd: [],
      quarterly_gross_margins_pct: [],
      latest_revenue_yoy_pct: null,
      latest_operating_cash_flow_usd: null,
      latest_free_cash_flow_usd: null,
      latest_net_income_usd: null,
      latest_rd_expense_usd: null,
      net_income_cash_ratio: null,
      fcf_margin_pct: null,
      operating_margin_pct: null,
      debt_to_asset_ratio_pct: null,
      deferred_revenue_ratio_pct: null,
      source: `SEC EDGAR XBRL CIK${cikPadded}`,
      note: "此公司財報未採用 US-GAAP（可能為 IFRS 外國發行人 20-F）",
    };
  }

  const revSeries = selectBestAnnualSeries(usGaap, REVENUE_TAGS, true).slice(-5);
  const niSeries = selectBestAnnualSeries(usGaap, NET_INCOME_TAGS).slice(-5);
  const opIncSeries = selectBestAnnualSeries(usGaap, OPERATING_INCOME_TAGS);
  const ocfSeries = selectBestAnnualSeries(usGaap, OCF_TAGS);
  const capexSeries = selectBestAnnualSeries(usGaap, CAPEX_TAGS);
  const rdSeries = selectBestAnnualSeries(usGaap, RD_TAGS);

  const latestRev = revSeries.length > 0 ? revSeries[revSeries.length - 1]! : null;
  const prevRev = revSeries.length >= 2 ? revSeries[revSeries.length - 2]! : null;
  const latestNi = niSeries.length > 0 ? niSeries[niSeries.length - 1]! : null;
  const latestOpInc = opIncSeries.length > 0 ? opIncSeries[opIncSeries.length - 1]! : null;
  const latestOcf = ocfSeries.length > 0 ? ocfSeries[ocfSeries.length - 1]! : null;
  const latestCapex = capexSeries.length > 0 ? capexSeries[capexSeries.length - 1]! : null;
  const latestRd = rdSeries.length > 0 ? rdSeries[rdSeries.length - 1]! : null;

  const latestAssets = extractLatestInstant(usGaap, ASSETS_TAGS);
  const latestLiabilities = extractLatestInstant(usGaap, LIABILITIES_TAGS);
  const latestEquity = extractLatestInstant(usGaap, EQUITY_TAGS);
  const latestDeferred = extractLatestInstant(usGaap, DEFERRED_REV_TAGS);

  // Revenue YoY %
  const revYoY =
    latestRev && prevRev && prevRev.val > 0
      ? round2(((latestRev.val - prevRev.val) / prevRev.val) * 100)
      : null;

  // Free Cash Flow & FCF Margin (only match CapEx if same fiscal year end)
  const matchedCapex =
    latestOcf && latestCapex && latestCapex.end === latestOcf.end
      ? Math.abs(latestCapex.val)
      : null;
  const fcf = latestOcf != null && matchedCapex != null ? latestOcf.val - matchedCapex : null;
  const fcfMargin =
    fcf != null && latestRev && latestRev.val > 0 && latestOcf?.end === latestRev.end
      ? round2((fcf / latestRev.val) * 100)
      : null;

  // Operating Margin %
  const opMargin =
    latestOpInc && latestRev && latestRev.val > 0 && latestOpInc.end === latestRev.end
      ? round2((latestOpInc.val / latestRev.val) * 100)
      : null;

  // Net Income Cash Content Ratio (OCF / Net Income)
  const cashRatio =
    latestOcf && latestNi && latestNi.val !== 0 && latestOcf.end === latestNi.end
      ? round2(latestOcf.val / latestNi.val)
      : null;

  // Debt-to-Asset Ratio %
  let debtToAsset: number | null = null;
  if (latestAssets && latestAssets.val > 0) {
    if (latestLiabilities && latestLiabilities.end === latestAssets.end) {
      debtToAsset = round2((latestLiabilities.val / latestAssets.val) * 100);
    } else if (latestEquity && latestEquity.end === latestAssets.end) {
      debtToAsset = round2(((latestAssets.val - latestEquity.val) / latestAssets.val) * 100);
    }
  }

  // Deferred Revenue Ratio %
  const deferredRatio =
    latestDeferred && latestRev && latestRev.val > 0
      ? round2((latestDeferred.val / latestRev.val) * 100)
      : null;

  // Quarterly Gross Margins (up to 8 quarters, oldest -> newest)
  const qRevMap = extractQuarterlyMap(usGaap, REVENUE_TAGS);
  const qGpMap = extractQuarterlyMap(usGaap, GROSS_PROFIT_TAGS);
  const qCostMap = extractQuarterlyMap(usGaap, COST_OF_REV_TAGS);

  const qMargins: number[] = [];
  const sortedQDates = [...qRevMap.keys()].sort();
  for (const d of sortedQDates) {
    const r = qRevMap.get(d);
    if (!r || r.val <= 0) continue;
    const gp = qGpMap.get(d);
    if (gp) {
      qMargins.push(round2((gp.val / r.val) * 100));
    } else {
      const cost = qCostMap.get(d);
      if (cost) {
        qMargins.push(round2(((r.val - cost.val) / r.val) * 100));
      }
    }
  }

  return {
    status: "ok",
    cik: cikPadded,
    entity_name: payload.entityName ?? null,
    latest_fiscal_year_end: latestRev?.end ?? latestNi?.end ?? latestAssets?.end ?? null,
    latest_filing_date: latestRev?.filed ?? latestAssets?.filed ?? null,
    annual_revenues_usd: revSeries.map((x) => x.val),
    annual_net_incomes_usd: niSeries.map((x) => x.val),
    quarterly_gross_margins_pct: qMargins.slice(-8),
    latest_revenue_yoy_pct: revYoY,
    latest_operating_cash_flow_usd: latestOcf?.val ?? null,
    latest_free_cash_flow_usd: fcf,
    latest_net_income_usd: latestNi?.val ?? null,
    latest_rd_expense_usd: latestRd?.val ?? null,
    net_income_cash_ratio: cashRatio,
    fcf_margin_pct: fcfMargin,
    operating_margin_pct: opMargin,
    debt_to_asset_ratio_pct: debtToAsset,
    deferred_revenue_ratio_pct: deferredRatio,
    source: `SEC EDGAR XBRL CIK${cikPadded} (10-K/10-Q)`,
    note: null,
  };
}

async function fetchSecJsonCached<T>(url: string, cacheTtlSec: number): Promise<T> {
  const cfCache =
    typeof caches !== "undefined" && "default" in caches
      ? (caches as unknown as { default: Cache }).default
      : null;

  const cacheKey = new Request(url, { method: "GET" });
  if (cfCache) {
    const cached = await cfCache.match(cacheKey);
    if (cached) {
      return (await cached.json()) as T;
    }
  }

  const response = await fetch(url, {
    headers: {
      "User-Agent": SEC_USER_AGENT,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(SEC_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`SEC EDGAR HTTP ${response.status}`);
  }

  const text = await response.text();
  const parsed = JSON.parse(text) as T;

  if (cfCache) {
    const toCache = new Response(text, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${cacheTtlSec}`,
      },
    });
    try {
      await cfCache.put(cacheKey, toCache);
    } catch {
      // Ignore cache write errors
    }
  }

  return parsed;
}

type SecTickersMap = Record<string, { cik_str: number; ticker: string; title: string }>;

export async function fetchUsSecFinancials(symbol: string): Promise<UsSecFinancialsResult> {
  const secTicker = symbol.trim().toUpperCase().replace(".", "-");
  try {
    const tickers = await fetchSecJsonCached<SecTickersMap>(
      "https://www.sec.gov/files/company_tickers.json",
      86400, // 24h edge cache
    );

    const match = Object.values(tickers).find((entry) => entry.ticker.toUpperCase() === secTicker);
    if (!match) {
      return {
        status: "not_found",
        cik: null,
        entity_name: null,
        latest_fiscal_year_end: null,
        latest_filing_date: null,
        annual_revenues_usd: [],
        annual_net_incomes_usd: [],
        quarterly_gross_margins_pct: [],
        latest_revenue_yoy_pct: null,
        latest_operating_cash_flow_usd: null,
        latest_free_cash_flow_usd: null,
        latest_net_income_usd: null,
        latest_rd_expense_usd: null,
        net_income_cash_ratio: null,
        fcf_margin_pct: null,
        operating_margin_pct: null,
        debt_to_asset_ratio_pct: null,
        deferred_revenue_ratio_pct: null,
        source: "SEC EDGAR (未查得 CIK)",
        note: `SEC EDGAR 公開代碼表查無 ${secTicker}（可能為 ETF、ADR 或非美國申報主體）`,
      };
    }

    const cikPadded = String(match.cik_str).padStart(10, "0");
    const facts = await fetchSecJsonCached<SecCompanyFactsPayload>(
      `https://data.sec.gov/api/xbrl/companyfacts/CIK${cikPadded}.json`,
      21600, // 6h edge cache
    );

    return extractSecFinancials(facts, cikPadded);
  } catch (err) {
    return {
      status: "error",
      cik: null,
      entity_name: null,
      latest_fiscal_year_end: null,
      latest_filing_date: null,
      annual_revenues_usd: [],
      annual_net_incomes_usd: [],
      quarterly_gross_margins_pct: [],
      latest_revenue_yoy_pct: null,
      latest_operating_cash_flow_usd: null,
      latest_free_cash_flow_usd: null,
      latest_net_income_usd: null,
      latest_rd_expense_usd: null,
      net_income_cash_ratio: null,
      fcf_margin_pct: null,
      operating_margin_pct: null,
      debt_to_asset_ratio_pct: null,
      deferred_revenue_ratio_pct: null,
      source: "SEC EDGAR（抓取失敗）",
      note: err instanceof Error ? err.message : String(err),
    };
  }
}
