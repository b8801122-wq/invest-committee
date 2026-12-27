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

export interface SecSubmissionsPayload {
  cik?: string;
  name?: string;
  filings?: {
    recent?: {
      form?: string[];
      filingDate?: string[];
      items?: string[];
      accessionNumber?: string[];
      primaryDocument?: string[];
      primaryDocDescription?: string[];
    };
  };
}

export interface SecRisk8kEvent {
  date: string;
  form: string;
  items: string[];
  label: string;
}

export interface SecForm4Trade {
  date: string;
  insider_name: string;
  role: string;
  code: string;
  action: "公開市場買進" | "公開市場賣出" | "選擇權/RSU" | "其他";
  shares: number;
  price_usd: number | null;
  value_usd: number | null;
  filing_url: string;
}

export interface SecMajorHolderFiling {
  date: string;
  form: string;
  kind: "13D(激進/控制權)" | "13G(被動>5%大股東)";
  filing_url: string;
}

export interface SecFilingsSignals {
  checked: boolean;
  form4_count_90d: number;
  form144_count_90d: number;
  latest_form4_date: string | null;
  latest_form144_date: string | null;
  frequent_insider_sale_signal: boolean;
  open_market_buy_count_sampled: number;
  open_market_sell_count_sampled: number;
  open_market_buy_usd_sampled: number;
  open_market_sell_usd_sampled: number;
  cluster_buy_signal: boolean;
  recent_form4_trades: SecForm4Trade[];
  schedule_13d_13g_12m: SecMajorHolderFiling[];
  late_filing_notices_12m: string[];
  risk_8k_events_12m: SecRisk8kEvent[];
  has_compliance_red_flag: boolean | null;
  edgar_company_url: string | null;
  summary: string;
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
  filings_and_insider: SecFilingsSignals | null;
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

const SEVERE_8K_ITEMS: Record<string, string> = {
  "1.03": "破產或接管（Item 1.03）",
  "3.01": "下市或不符上市標準通知（Item 3.01）",
  "4.02": "既有財報不可信賴/重編（Item 4.02）",
};

const WATCH_8K_ITEMS: Record<string, string> = {
  "2.06": "重大資產減損（Item 2.06）",
  "4.01": "更換簽證會計師（Item 4.01）",
  "5.02": "董事或高階主管異動（Item 5.02）",
};

function subtractDaysIso(referenceIso: string, days: number): string {
  const ms = Date.parse(`${referenceIso}T00:00:00Z`);
  return new Date(ms - days * 86_400_000).toISOString().slice(0, 10);
}

function extractTagText(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = xml.match(re);
  if (!m?.[1]) return null;
  // Unwrap nested <value>...</value> if present
  const nested = m[1].match(/<value[^>]*>([\s\S]*?)<\/value>/i);
  const raw = (nested?.[1] ?? m[1]).replace(/<[^>]+>/g, "").trim();
  return raw || null;
}

function classifyForm4Code(code: string): SecForm4Trade["action"] {
  const c = code.trim().toUpperCase();
  if (c === "P") return "公開市場買進";
  if (c === "S") return "公開市場賣出";
  if (c === "M" || c === "A" || c === "F" || c === "C") return "選擇權/RSU";
  return "其他";
}

/**
 * Pure parser for SEC Form 4 XML: distinguishes open-market buys (P), open-market sales (S),
 * and option/RSU grants/exercises (M/A/F) with insider name, role, shares, and USD value.
 */
export function parseForm4Xml(
  xml: string,
  filingDate: string,
  filingUrl: string,
): SecForm4Trade[] {
  const ownerName = extractTagText(xml, "rptOwnerName") ?? "Unknown Insider";
  const officerTitle = extractTagText(xml, "officerTitle");
  const isDirector = extractTagText(xml, "isDirector") === "1" || extractTagText(xml, "isDirector")?.toLowerCase() === "true";
  const isTenPct = extractTagText(xml, "isTenPercentOwner") === "1" || extractTagText(xml, "isTenPercentOwner")?.toLowerCase() === "true";

  const role =
    officerTitle && officerTitle.toLowerCase() !== "see remarks"
      ? officerTitle
      : isDirector
        ? "Director"
        : isTenPct
          ? "10% Owner"
          : officerTitle || "Officer/Insider";

  const blocks = xml.match(/<nonDerivativeTransaction\b[^>]*>[\s\S]*?<\/nonDerivativeTransaction>/gi) ?? [];
  const trades: SecForm4Trade[] = [];

  for (const block of blocks) {
    const code = (extractTagText(block, "transactionCode") ?? "").toUpperCase();
    if (!code) continue;
    const rawShares = extractTagText(block, "transactionShares");
    const shares = rawShares ? Number(rawShares.replace(/,/g, "")) : NaN;
    if (!Number.isFinite(shares) || shares <= 0) continue;

    const rawPrice = extractTagText(block, "transactionPricePerShare");
    const parsedPrice = rawPrice ? Number(rawPrice.replace(/,/g, "")) : NaN;
    const priceUsd = Number.isFinite(parsedPrice) && parsedPrice > 0 ? round2(parsedPrice) : null;
    const valueUsd = priceUsd != null ? Math.round(shares * priceUsd) : null;
    const txDate = extractTagText(block, "transactionDate") ?? filingDate;

    trades.push({
      date: txDate,
      insider_name: ownerName,
      role,
      code,
      action: classifyForm4Code(code),
      shares: Math.round(shares),
      price_usd: priceUsd,
      value_usd: valueUsd,
      filing_url: filingUrl,
    });
  }

  return trades;
}

/**
 * Pure parser for SEC EDGAR `submissions/CIK{10}.json` recent filings:
 * - Form 4 (insider ownership) & Form 144 (proposed restricted insider sales) within 90 days
 * - Schedule 13D / 13G (>5% major holders & activist stakes) within 12 months
 * - NT 10-K / NT 10-Q (late filings), Form 25 / 25-NSE (delisting), and 8-K risk items within 12 months
 * - Optional sampled Form 4 XML trades distinguishing true open-market buys (P) vs sales (S)
 */
export function extractSecFilingsSignals(
  payload: SecSubmissionsPayload,
  referenceDateIso = new Date().toISOString().slice(0, 10),
  options?: { cikPadded?: string; sampledForm4Trades?: SecForm4Trade[] },
): SecFilingsSignals {
  const recent = payload.filings?.recent;
  const forms = recent?.form ?? [];
  const dates = recent?.filingDate ?? [];
  const itemsList = recent?.items ?? [];
  const accessions = recent?.accessionNumber ?? [];

  const cikPadded = options?.cikPadded ?? (payload.cik ? String(payload.cik).padStart(10, "0") : null);
  const cikInt = cikPadded ? String(Number(cikPadded)) : null;
  const edgarCompanyUrl = cikPadded ? `https://www.sec.gov/edgar/browse/?CIK=${cikPadded}` : null;

  if (forms.length === 0 || dates.length === 0) {
    return {
      checked: false,
      form4_count_90d: 0,
      form144_count_90d: 0,
      latest_form4_date: null,
      latest_form144_date: null,
      frequent_insider_sale_signal: false,
      open_market_buy_count_sampled: 0,
      open_market_sell_count_sampled: 0,
      open_market_buy_usd_sampled: 0,
      open_market_sell_usd_sampled: 0,
      cluster_buy_signal: false,
      recent_form4_trades: [],
      schedule_13d_13g_12m: [],
      late_filing_notices_12m: [],
      risk_8k_events_12m: [],
      has_compliance_red_flag: null,
      edgar_company_url: edgarCompanyUrl,
      summary: "SEC submissions 無近期申報紀錄",
    };
  }

  const cutoff90d = subtractDaysIso(referenceDateIso, 90);
  const cutoff365d = subtractDaysIso(referenceDateIso, 365);

  let form4Count90d = 0;
  let form144Count90d = 0;
  let latestForm4: string | null = null;
  let latestForm144: string | null = null;
  const lateFilings: string[] = [];
  const risk8kEvents: SecRisk8kEvent[] = [];
  const schedule13Filings: SecMajorHolderFiling[] = [];
  let severeRedFlag = false;

  const len = Math.min(forms.length, dates.length);
  for (let i = 0; i < len; i++) {
    const form = (forms[i] ?? "").trim().toUpperCase();
    const date = (dates[i] ?? "").trim();
    const rawItems = itemsList[i] ?? "";
    const acc = accessions[i];
    if (!date) continue;

    // 90-day insider tracking
    if (date >= cutoff90d) {
      if (form === "4" || form === "4/A") {
        form4Count90d++;
        if (!latestForm4 || date > latestForm4) latestForm4 = date;
      } else if (form === "144" || form === "144/A") {
        form144Count90d++;
        if (!latestForm144 || date > latestForm144) latestForm144 = date;
      }
    }

    // 12-month compliance, 13D/13G major holders & material risk events
    if (date >= cutoff365d) {
      if (/^(SC 13D|SCHEDULE 13D|SC 13G|SCHEDULE 13G)/i.test(form)) {
        const is13d = form.includes("13D");
        const filingUrl =
          cikInt && acc
            ? `https://www.sec.gov/Archives/edgar/data/${cikInt}/${acc.replace(/-/g, "")}/${acc}-index.htm`
            : (edgarCompanyUrl ?? "https://www.sec.gov/edgar/searchedgar/companysearch");
        if (schedule13Filings.length < 6) {
          schedule13Filings.push({
            date,
            form,
            kind: is13d ? "13D(激進/控制權)" : "13G(被動>5%大股東)",
            filing_url: filingUrl,
          });
        }
      } else if (form === "NT 10-K" || form === "NT 10-Q" || form === "NT 20-F") {
        lateFilings.push(`${date} ${form}`);
        severeRedFlag = true;
      } else if (form === "25" || form === "25-NSE") {
        severeRedFlag = true;
        risk8kEvents.push({
          date,
          form,
          items: [],
          label: "交易所下市申報（Form 25）",
        });
      } else if (form === "8-K" || form === "8-K/A") {
        const parsedItems = rawItems
          .split(/[,\s]+/)
          .map((x) => x.trim())
          .filter(Boolean);
        const matchedLabels: string[] = [];
        const matchedCodes: string[] = [];
        for (const code of parsedItems) {
          if (SEVERE_8K_ITEMS[code]) {
            severeRedFlag = true;
            matchedCodes.push(code);
            matchedLabels.push(SEVERE_8K_ITEMS[code]!);
          } else if (WATCH_8K_ITEMS[code]) {
            matchedCodes.push(code);
            matchedLabels.push(WATCH_8K_ITEMS[code]!);
          }
        }
        if (matchedCodes.length > 0) {
          risk8kEvents.push({
            date,
            form,
            items: matchedCodes,
            label: matchedLabels.join("、"),
          });
        }
      }
    }
  }

  // Summarize sampled Form 4 XML trades (prioritizing open-market P/S over RSU/option M/A/F)
  const sampled = options?.sampledForm4Trades ?? [];
  const openBuys = sampled.filter((t) => t.code === "P");
  const openSells = sampled.filter((t) => t.code === "S");
  const distinctBuyers = new Set(openBuys.map((t) => t.insider_name.toUpperCase()));
  const clusterBuy = distinctBuyers.size >= 2;
  const openBuyUsd = openBuys.reduce((s, t) => s + (t.value_usd ?? 0), 0);
  const openSellUsd = openSells.reduce((s, t) => s + (t.value_usd ?? 0), 0);

  const orderedTrades = [
    ...sampled.filter((t) => t.code === "P" || t.code === "S"),
    ...sampled.filter((t) => t.code !== "P" && t.code !== "S"),
  ].slice(0, 8);

  const frequentInsiderSale = form144Count90d >= 3;
  const parts: string[] = [];
  if (severeRedFlag) {
    parts.push("🔴 近12月偵測到重大 SEC 合規事件（遲交財報／財報重編／下市或破產預警）");
  } else {
    parts.push("🟢 近12月無遲交財報、財報重編或下市預警");
  }
  if (clusterBuy) {
    parts.push(`🟢 偵測到內部人公開市場群聚買進（${distinctBuyers.size} 位內部人買入 $${openBuyUsd.toLocaleString("en-US")}）`);
  } else if (openBuys.length > 0) {
    parts.push(`內部人抽樣見公開市場買進 ${openBuys.length} 筆`);
  }
  if (frequentInsiderSale) {
    parts.push(`近90日出現 ${form144Count90d} 筆 Form 144 內部人預告售股（${form4Count90d} 筆 Form 4）`);
  } else {
    parts.push(`近90日 Form 4 申報 ${form4Count90d} 筆、Form 144 預告售股 ${form144Count90d} 筆`);
  }
  const has13d = schedule13Filings.some((f) => f.kind.startsWith("13D"));
  if (has13d) {
    parts.push("⚠️ 近12月出現 Schedule 13D 激進投資人申報");
  } else if (schedule13Filings.length > 0) {
    parts.push(`近12月有 ${schedule13Filings.length} 筆 13G 大股東申報`);
  }

  return {
    checked: true,
    form4_count_90d: form4Count90d,
    form144_count_90d: form144Count90d,
    latest_form4_date: latestForm4,
    latest_form144_date: latestForm144,
    frequent_insider_sale_signal: frequentInsiderSale,
    open_market_buy_count_sampled: openBuys.length,
    open_market_sell_count_sampled: openSells.length,
    open_market_buy_usd_sampled: openBuyUsd,
    open_market_sell_usd_sampled: openSellUsd,
    cluster_buy_signal: clusterBuy,
    recent_form4_trades: orderedTrades,
    schedule_13d_13g_12m: schedule13Filings,
    late_filing_notices_12m: lateFilings.slice(0, 5),
    risk_8k_events_12m: risk8kEvents.slice(0, 8),
    has_compliance_red_flag: severeRedFlag,
    edgar_company_url: edgarCompanyUrl,
    summary: parts.join("；"),
  };
}

async function fetchSecTextSimple(url: string): Promise<string> {
  const init: RequestInit & { cf?: { cacheTtl?: number; cacheEverything?: boolean } } = {
    headers: { "User-Agent": SEC_USER_AGENT, Accept: "application/xml, text/xml, */*" },
    signal: AbortSignal.timeout(SEC_TIMEOUT_MS),
    cf: { cacheTtl: 86400, cacheEverything: true },
  };
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`SEC XML HTTP ${res.status}`);
  return res.text();
}

export async function fetchUsSecFilingsSignals(
  cikPadded: string,
  options?: { parseForm4Xml?: boolean },
): Promise<SecFilingsSignals | null> {
  try {
    const submissions = await fetchSecJsonCached<SecSubmissionsPayload>(
      `https://data.sec.gov/submissions/CIK${cikPadded}.json`,
      21600, // 6h edge cache
    );

    let sampledTrades: SecForm4Trade[] = [];
    if (options?.parseForm4Xml) {
      const recent = submissions.filings?.recent;
      const forms = recent?.form ?? [];
      const dates = recent?.filingDate ?? [];
      const accessions = recent?.accessionNumber ?? [];
      const docs = recent?.primaryDocument ?? [];
      const cikInt = String(Number(cikPadded));

      const targets: Array<{ url: string; indexUrl: string; date: string }> = [];
      for (let i = 0; i < forms.length && targets.length < 5; i++) {
        const f = (forms[i] ?? "").trim().toUpperCase();
        if (f !== "4" && f !== "4/A") continue;
        const acc = accessions[i];
        const rawDoc = docs[i]?.split("/").pop();
        const dt = dates[i] ?? "";
        if (!acc || !rawDoc || !rawDoc.toLowerCase().endsWith(".xml")) continue;
        const accClean = acc.replace(/-/g, "");
        targets.push({
          url: `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accClean}/${rawDoc}`,
          indexUrl: `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accClean}/${acc}-index.htm`,
          date: dt,
        });
      }

      const xmlResults = await Promise.allSettled(
        targets.map(async (t) => {
          const xml = await fetchSecTextSimple(t.url);
          return parseForm4Xml(xml, t.date, t.indexUrl);
        }),
      );
      for (const r of xmlResults) {
        if (r.status === "fulfilled") sampledTrades.push(...r.value);
      }
    }

    return extractSecFilingsSignals(submissions, undefined, {
      cikPadded,
      sampledForm4Trades: sampledTrades,
    });
  } catch {
    return null;
  }
}

export function extractSecFinancials(
  payload: SecCompanyFactsPayload,
  cikPadded: string,
  filingsSignals: SecFilingsSignals | null = null,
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
      filings_and_insider: filingsSignals,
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
    filings_and_insider: filingsSignals,
    source: `SEC EDGAR XBRL & Submissions CIK${cikPadded}`,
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
        filings_and_insider: null,
        source: "SEC EDGAR (未查得 CIK)",
        note: `SEC EDGAR 公開代碼表查無 ${secTicker}（可能為 ETF、ADR 或非美國申報主體）`,
      };
    }

    const cikPadded = String(match.cik_str).padStart(10, "0");
    const [facts, filingsSignals] = await Promise.all([
      fetchSecJsonCached<SecCompanyFactsPayload>(
        `https://data.sec.gov/api/xbrl/companyfacts/CIK${cikPadded}.json`,
        21600, // 6h edge cache
      ),
      fetchUsSecFilingsSignals(cikPadded, { parseForm4Xml: true }),
    ]);

    return extractSecFinancials(facts, cikPadded, filingsSignals);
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
      filings_and_insider: null,
      source: "SEC EDGAR（抓取失敗）",
      note: err instanceof Error ? err.message : String(err),
    };
  }
}
