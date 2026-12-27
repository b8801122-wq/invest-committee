/**
 * Taiwan official open-data intelligence layer (inspired by twjackysu/TWSEMCPServer & taux-io/twse-mcp).
 *
 * All endpoints are free, keyless, lightweight (3–265 KB), and Cloudflare Workers compatible:
 * - E1: TWSE MIS ETF real-time NAV / premium-discount / unit flow + t187ap47_L profile + ETFRank DCA
 * - E2: TWSE governance & event alerts (t187ap09_L pledge alert, t187ap08_L director shortfall,
 *       t187ap12_L insider pre-sale, t187ap22_L penalties, t187ap04_L material news, TWT48U_ALL ex-rights)
 * - E3: TPEx OTC native disposal/warning/valuation + TWSE MI_MARGN free margin + Financial Holding (fh) financials
 * - E4: Taiwan market context (TAIFEX Put/Call Ratio, Foreign TX futures net OI, TWSE holiday calendar, TAIEX & USD/TWD)
 * - E5: Outbound FetchLimiter concurrency throttling + Cloudflare `cf.cacheTtl` edge caching + isolate TTL cache
 */

import { fetchTwMisRealtimeQuotes } from "./tw-realtime.js";
import { fetchYahooChartResilient } from "./yahoo-client.js";

const FETCH_TIMEOUT_MS = 7500;
const USER_AGENT =
  "Mozilla/5.0 (compatible; invest-committee-mcp/1.3; +https://github.com/b8801122-wq/invest-committee)";
const MAX_CACHE_ENTRIES = 120;
const MANDATORY_DISCLAIMER = "僅供研究參考，非投資建議，下單與盈虧自負。";

// ---------- E5: Outbound Concurrency Limiter & Cache ----------

export class FetchLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency = 4) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const twFetchLimiter = new FetchLimiter(4);
const openDataCache = new Map<string, { value: unknown; expiresAt: number }>();

export function clearTwOpenIntelCache(): void {
  openDataCache.clear();
}

function getCached<T>(key: string): T | undefined {
  const entry = openDataCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    openDataCache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

function setCached<T>(key: string, value: T, ttlSec: number): void {
  if (openDataCache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of openDataCache.entries()) {
      if (v.expiresAt <= now) openDataCache.delete(k);
    }
    if (openDataCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = openDataCache.keys().next().value;
      if (oldest !== undefined) openDataCache.delete(oldest);
    }
  }
  openDataCache.set(key, { value, expiresAt: Date.now() + ttlSec * 1000 });
}

type WorkersRequestInit = RequestInit & {
  cf?: { cacheTtl?: number; cacheEverything?: boolean };
};

export async function fetchTwOpenJson<T>(url: string, ttlSec = 1800): Promise<T> {
  const hit = getCached<T>(url);
  if (hit !== undefined) return hit;

  const data = await twFetchLimiter.run(async () => {
    const init: WorkersRequestInit = {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      cf: { cacheTtl: ttlSec, cacheEverything: true },
    };
    const res = await fetch(url, init);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    }
    return (await res.json()) as T;
  });

  setCached(url, data, ttlSec);
  return data;
}

// ---------- Helpers ----------

type GenericRecord = Record<string, unknown>;

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function parseNum(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const cleaned = value.replace(/,/g, "").replace(/%/g, "").trim();
    if (!cleaned || cleaned === "-" || cleaned === "N/A" || cleaned === "--") return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function getTrimmedField(row: GenericRecord, ...keys: string[]): string {
  for (const key of keys) {
    if (key in row && row[key] != null) return String(row[key]).trim();
  }
  // Handle upstream trailing-space keys such as "主旨 "
  for (const [k, v] of Object.entries(row)) {
    if (v != null && keys.includes(k.trim())) return String(v).trim();
  }
  return "";
}

/**
 * Converts ROC date strings (e.g. "1151226", "115/12/26", "1160107") or YYYYMMDD to ISO YYYY-MM-DD.
 */
export function rocToIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, "");
  if (digits.length === 8) {
    const y = Number(digits.slice(0, 4));
    if (y >= 1990 && y <= 2100) {
      return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
    }
  }
  if (digits.length === 7) {
    const rocYear = Number(digits.slice(0, 3));
    if (rocYear >= 80 && rocYear <= 200) {
      return `${rocYear + 1911}-${digits.slice(3, 5)}-${digits.slice(5, 7)}`;
    }
  }
  return null;
}

export function getTaipeiIsoDate(now: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback
  }
  return now.toISOString().slice(0, 10);
}

// ---------- E1: Taiwan ETF Live NAV / Premium-Discount / Profile / DCA Rank ----------

export interface TwEtfIntel {
  nav_date: string | null;
  market_price: number | null;
  estimated_nav: number | null;
  premium_discount_pct: number | null;
  premium_warning: string | null;
  issued_units: number | null;
  daily_unit_change: number | null;
  flow_signal: string | null;
  fund_type: string | null;
  tracking_index: string | null;
  dca_rank: number | null;
  dca_accounts: number | null;
  source: string;
}

interface MisEtfRawPayload {
  a1?: Array<{
    msgArray?: Array<{
      a?: string; // code
      b?: string; // name
      c?: number | string; // issued units
      d?: number | string; // unit delta
      e?: number | string; // market price
      f?: number | string; // estimated NAV
      g?: number | string; // premium/discount %
      i?: string; // date YYYYMMDD
    }>;
  }>;
}

export function parseMisEtfMap(payload: MisEtfRawPayload): Map<string, Omit<TwEtfIntel, "fund_type" | "tracking_index" | "dca_rank" | "dca_accounts">> {
  const map = new Map<string, Omit<TwEtfIntel, "fund_type" | "tracking_index" | "dca_rank" | "dca_accounts">>();
  const rows = payload.a1?.flatMap((group) => group.msgArray ?? []) ?? [];
  for (const r of rows) {
    const code = r.a?.trim();
    if (!code) continue;
    const marketPrice = parseNum(r.e);
    const estNav = parseNum(r.f);
    const premPct = parseNum(r.g);
    const units = parseNum(r.c);
    const unitDelta = parseNum(r.d);

    let premiumWarning: string | null = null;
    if (premPct != null) {
      if (premPct >= 1.5) premiumWarning = `⚠️ 溢價偏高 (+${round2(premPct)}%)，留意追高風險`;
      else if (premPct <= -1.5) premiumWarning = `折價較深 (${round2(premPct)}%)`;
    }

    let flowSignal: string | null = null;
    if (unitDelta != null) {
      if (unitDelta > 0) flowSignal = `淨申購 +${Math.round(unitDelta).toLocaleString("en-US")} 單位`;
      else if (unitDelta < 0) flowSignal = `淨買回 ${Math.round(unitDelta).toLocaleString("en-US")} 單位`;
      else flowSignal = "單位數持平";
    }

    map.set(code, {
      nav_date: rocToIsoDate(r.i),
      market_price: marketPrice != null ? round2(marketPrice) : null,
      estimated_nav: estNav != null ? round2(estNav) : null,
      premium_discount_pct: premPct != null ? round2(premPct) : null,
      premium_warning: premiumWarning,
      issued_units: units != null ? Math.round(units) : null,
      daily_unit_change: unitDelta != null ? Math.round(unitDelta) : null,
      flow_signal: flowSignal,
      source: "TWSE MIS ETF 淨值與折溢價專區",
    });
  }
  return map;
}

export async function fetchTwEtfIntel(
  code: string,
  options?: { includeProfile?: boolean },
): Promise<TwEtfIntel | null> {
  const cleanCode = code.replace(/\.(TW|TWO)$/i, "").trim();
  const [misRes, rankRes, profileRes] = await Promise.allSettled([
    fetchTwOpenJson<MisEtfRawPayload>("https://mis.twse.com.tw/stock/data/all_etf.txt", 300),
    fetchTwOpenJson<GenericRecord[]>("https://openapi.twse.com.tw/v1/ETFReport/ETFRank", 3600),
    options?.includeProfile
      ? fetchTwOpenJson<GenericRecord[]>("https://openapi.twse.com.tw/v1/opendata/t187ap47_L", 21600)
      : Promise.resolve(null),
  ]);

  const misEntry =
    misRes.status === "fulfilled" ? parseMisEtfMap(misRes.value).get(cleanCode) : undefined;

  let dcaRank: number | null = null;
  let dcaAccounts: number | null = null;
  if (rankRes.status === "fulfilled" && Array.isArray(rankRes.value)) {
    const hit = rankRes.value.find((r) => getTrimmedField(r, "ETFsSecurityCode") === cleanCode);
    if (hit) {
      dcaRank = parseNum(hit.No);
      dcaAccounts = parseNum(hit.ETFsNumberofTradingAccounts);
    }
  }

  let fundType: string | null = null;
  let trackingIndex: string | null = null;
  if (profileRes.status === "fulfilled" && Array.isArray(profileRes.value)) {
    const hit = profileRes.value.find((r) => getTrimmedField(r, "基金代號") === cleanCode);
    if (hit) {
      fundType = getTrimmedField(hit, "基金類型") || null;
      const idxName = getTrimmedField(hit, "標的指數/追蹤指數名稱");
      trackingIndex = idxName && idxName !== "不適用" ? idxName : null;
    }
  }

  if (!misEntry && dcaRank == null && !fundType) return null;

  return {
    nav_date: misEntry?.nav_date ?? null,
    market_price: misEntry?.market_price ?? null,
    estimated_nav: misEntry?.estimated_nav ?? null,
    premium_discount_pct: misEntry?.premium_discount_pct ?? null,
    premium_warning: misEntry?.premium_warning ?? null,
    issued_units: misEntry?.issued_units ?? null,
    daily_unit_change: misEntry?.daily_unit_change ?? null,
    flow_signal: misEntry?.flow_signal ?? null,
    fund_type: fundType,
    tracking_index: trackingIndex,
    dca_rank: dcaRank,
    dca_accounts: dcaAccounts,
    source: misEntry ? "TWSE MIS ETF 淨值 + TWSE ETFReport" : "TWSE ETFReport",
  };
}

// ---------- E2: Taiwan Governance, Pledge Alert, Insider Sale, Penalties, Ex-Rights ----------

export interface TwGovernanceAndEvents {
  pledge_alert_ratio_pct: number | null;
  has_high_pledge_alert: boolean | null;
  has_director_shortfall: boolean | null;
  has_regulatory_penalty: boolean | null;
  penalty_summary: string | null;
  has_insider_sale_filing: boolean | null;
  insider_sale_summary: string | null;
  upcoming_ex_dividend: {
    date: string;
    type: string;
    cash_dividend: number | null;
    stock_dividend_ratio: number | null;
  } | null;
  recent_material_news: Array<{ date: string; subject: string }>;
  sources: string[];
}

/**
 * Pure parser for TWSE `t187ap09_L` bucketed pledge-alert strings.
 * Example line: "3040      遠見  99.36\r\n2530      華建  92.69\r\n"
 */
export function parseTwsePledgeAlertMap(rows: GenericRecord[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) {
    const rawList = getTrimmedField(row, "公司名稱");
    if (!rawList) continue;
    for (const line of rawList.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d{4,6}[A-Z]?)\s+\S+\s+(\d+(?:\.\d+)?)/);
      if (m?.[1] && m[2]) {
        const pct = Number(m[2]);
        if (Number.isFinite(pct)) {
          const prev = map.get(m[1]);
          if (prev === undefined || pct > prev) {
            map.set(m[1], round2(pct));
          }
        }
      }
    }
  }
  return map;
}

export interface TwGovernanceSharedTables {
  pledgeMap: Map<string, number> | null;
  shortfallCodes: Set<string> | null;
  insiderMap: Map<string, string> | null;
  penaltyMap: Map<string, string> | null;
  exRightsMap: Map<
    string,
    { date: string; type: string; cash_dividend: number | null; stock_dividend_ratio: number | null }
  > | null;
  materialNewsMap: Map<string, Array<{ date: string; subject: string }>> | null;
  sources: string[];
}

export async function fetchTwGovernanceSharedTables(options?: {
  includeShortfallAndNews?: boolean;
}): Promise<TwGovernanceSharedTables> {
  const includeExtra = options?.includeShortfallAndNews ?? true;
  const [pledgeRes, insiderRes, penaltyRes, exRes, shortfallRes, newsRes] =
    await Promise.allSettled([
      fetchTwOpenJson<GenericRecord[]>("https://openapi.twse.com.tw/v1/opendata/t187ap09_L", 21600),
      fetchTwOpenJson<GenericRecord[]>("https://openapi.twse.com.tw/v1/opendata/t187ap12_L", 1800),
      fetchTwOpenJson<GenericRecord[]>("https://openapi.twse.com.tw/v1/opendata/t187ap22_L", 21600),
      fetchTwOpenJson<GenericRecord[]>(
        "https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL",
        3600,
      ),
      includeExtra
        ? fetchTwOpenJson<GenericRecord[]>(
            "https://openapi.twse.com.tw/v1/opendata/t187ap08_L",
            21600,
          )
        : Promise.resolve(null),
      includeExtra
        ? fetchTwOpenJson<GenericRecord[]>(
            "https://openapi.twse.com.tw/v1/opendata/t187ap04_L",
            1800,
          )
        : Promise.resolve(null),
    ]);

  const sources: string[] = [];

  let pledgeMap: Map<string, number> | null = null;
  if (pledgeRes.status === "fulfilled" && Array.isArray(pledgeRes.value)) {
    pledgeMap = parseTwsePledgeAlertMap(pledgeRes.value);
    sources.push("TWSE t187ap09_L 董監高質押預警");
  }

  let insiderMap: Map<string, string> | null = null;
  if (insiderRes.status === "fulfilled" && Array.isArray(insiderRes.value)) {
    insiderMap = new Map();
    for (const r of insiderRes.value) {
      const code = getTrimmedField(r, "公司代號");
      if (!code) continue;
      const role = getTrimmedField(r, "申報人身分");
      const name = getTrimmedField(r, "姓名");
      const method = getTrimmedField(r, "預定轉讓方式及股數-轉讓方式");
      const shares = getTrimmedField(r, "預定轉讓總股數-自有持股");
      const summary = `${role} ${name} 申報${method || "轉讓"} ${shares || ""}股`.trim();
      insiderMap.set(code, summary);
    }
    sources.push("TWSE t187ap12_L 內部人申報轉讓");
  }

  let penaltyMap: Map<string, string> | null = null;
  if (penaltyRes.status === "fulfilled" && Array.isArray(penaltyRes.value)) {
    penaltyMap = new Map();
    for (const r of penaltyRes.value) {
      const code = getTrimmedField(r, "股票代號", "公司代號");
      if (!code) continue;
      const dt = rocToIsoDate(getTrimmedField(r, "發函日期")) ?? "";
      const reason = getTrimmedField(r, "違規事由").slice(0, 90);
      penaltyMap.set(code, `${dt} ${reason}`.trim());
    }
    sources.push("TWSE t187ap22_L 金管會裁罰");
  }

  let exRightsMap: TwGovernanceSharedTables["exRightsMap"] = null;
  if (exRes.status === "fulfilled" && Array.isArray(exRes.value)) {
    exRightsMap = new Map();
    for (const r of exRes.value) {
      const code = getTrimmedField(r, "Code");
      const isoDate = rocToIsoDate(getTrimmedField(r, "Date"));
      if (!code || !isoDate) continue;
      exRightsMap.set(code, {
        date: isoDate,
        type: getTrimmedField(r, "Exdividend") || "除權息",
        cash_dividend: parseNum(r.CashDividend),
        stock_dividend_ratio: parseNum(r.StockDividendRatio),
      });
    }
    sources.push("TWSE TWT48U_ALL 除權除息預告");
  }

  let shortfallCodes: Set<string> | null = null;
  if (shortfallRes.status === "fulfilled" && Array.isArray(shortfallRes.value)) {
    shortfallCodes = new Set();
    for (const r of shortfallRes.value) {
      const code = getTrimmedField(r, "公司代號");
      if (code) shortfallCodes.add(code);
    }
    sources.push("TWSE t187ap08_L 董監持股不足");
  }

  let materialNewsMap: TwGovernanceSharedTables["materialNewsMap"] = null;
  if (newsRes.status === "fulfilled" && Array.isArray(newsRes.value)) {
    materialNewsMap = new Map();
    for (const r of newsRes.value) {
      const code = getTrimmedField(r, "公司代號");
      if (!code) continue;
      const dt = rocToIsoDate(getTrimmedField(r, "發言日期")) ?? "";
      const subject = getTrimmedField(r, "主旨");
      if (!subject) continue;
      const list = materialNewsMap.get(code) ?? [];
      if (list.length < 3) {
        list.push({ date: dt, subject });
        materialNewsMap.set(code, list);
      }
    }
    sources.push("TWSE t187ap04_L 重大訊息");
  }

  return {
    pledgeMap,
    shortfallCodes,
    insiderMap,
    penaltyMap,
    exRightsMap,
    materialNewsMap,
    sources,
  };
}

export function extractTwGovernanceForCode(
  tables: TwGovernanceSharedTables,
  code: string,
): TwGovernanceAndEvents {
  const clean = code.replace(/\.(TW|TWO)$/i, "").trim();
  const pledgePct = tables.pledgeMap ? (tables.pledgeMap.get(clean) ?? null) : null;
  const hasHighPledge = tables.pledgeMap ? tables.pledgeMap.has(clean) : null;
  const hasShortfall = tables.shortfallCodes ? tables.shortfallCodes.has(clean) : null;
  const penaltySummary = tables.penaltyMap ? (tables.penaltyMap.get(clean) ?? null) : null;
  const hasPenalty = tables.penaltyMap ? tables.penaltyMap.has(clean) : null;
  const insiderSummary = tables.insiderMap ? (tables.insiderMap.get(clean) ?? null) : null;
  const hasInsider = tables.insiderMap ? tables.insiderMap.has(clean) : null;
  const upcomingEx = tables.exRightsMap ? (tables.exRightsMap.get(clean) ?? null) : null;
  const news = tables.materialNewsMap ? (tables.materialNewsMap.get(clean) ?? []) : [];

  return {
    pledge_alert_ratio_pct: pledgePct,
    has_high_pledge_alert: hasHighPledge,
    has_director_shortfall: hasShortfall,
    has_regulatory_penalty: hasPenalty,
    penalty_summary: penaltySummary,
    has_insider_sale_filing: hasInsider,
    insider_sale_summary: insiderSummary,
    upcoming_ex_dividend: upcomingEx,
    recent_material_news: news,
    sources: tables.sources,
  };
}

// ---------- E3: TPEx Native Compliance/Valuation + Free TWSE Margin + FH Quarterly Financials ----------

export interface TpexSharedTables {
  disposal: Map<string, string> | null;
  warning: Map<string, string> | null;
  peratio: Map<string, { pe: number | null; pb: number | null; dividend_yield_pct: number | null }> | null;
  sources: string[];
}

export async function fetchTpexSharedTables(): Promise<TpexSharedTables> {
  const [dispRes, warnRes, perRes] = await Promise.allSettled([
    fetchTwOpenJson<GenericRecord[]>(
      "https://www.tpex.org.tw/openapi/v1/tpex_disposal_information",
      1800,
    ),
    fetchTwOpenJson<GenericRecord[]>(
      "https://www.tpex.org.tw/openapi/v1/tpex_trading_warning_information",
      1800,
    ),
    fetchTwOpenJson<GenericRecord[]>(
      "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis",
      3600,
    ),
  ]);

  const sources: string[] = [];

  let disposal: Map<string, string> | null = null;
  if (dispRes.status === "fulfilled" && Array.isArray(dispRes.value)) {
    disposal = new Map();
    for (const r of dispRes.value) {
      const code = getTrimmedField(r, "SecuritiesCompanyCode");
      if (code) {
        disposal.set(
          code,
          `${getTrimmedField(r, "DispositionPeriod")} ${getTrimmedField(r, "DispositionReasons")}`.trim(),
        );
      }
    }
    sources.push("TPEx OpenAPI 上櫃處置股");
  }

  let warning: Map<string, string> | null = null;
  if (warnRes.status === "fulfilled" && Array.isArray(warnRes.value)) {
    warning = new Map();
    for (const r of warnRes.value) {
      const code = getTrimmedField(r, "SecuritiesCompanyCode");
      if (code) warning.set(code, getTrimmedField(r, "TradingInformation").slice(0, 80));
    }
    sources.push("TPEx OpenAPI 上櫃注意股");
  }

  let peratio: TpexSharedTables["peratio"] = null;
  if (perRes.status === "fulfilled" && Array.isArray(perRes.value)) {
    peratio = new Map();
    for (const r of perRes.value) {
      const code = getTrimmedField(r, "SecuritiesCompanyCode");
      if (!code) continue;
      peratio.set(code, {
        pe: parseNum(r.PriceEarningRatio),
        pb: parseNum(r.PriceBookRatio),
        dividend_yield_pct: parseNum(r.YieldRatio),
      });
    }
    sources.push("TPEx OpenAPI 上櫃估值");
  }

  return { disposal, warning, peratio, sources };
}

export interface TwseMarginSnapshot {
  margin_balance_lots: number | null;
  margin_1d_change_lots: number | null;
  margin_utilization_pct: number | null;
  short_balance_lots: number | null;
  short_1d_change_lots: number | null;
  short_to_margin_ratio_pct: number | null;
  margin_note: string | null;
  source: string;
}

export function parseTwseMarginMap(rows: GenericRecord[]): Map<string, TwseMarginSnapshot> {
  const map = new Map<string, TwseMarginSnapshot>();
  for (const r of rows) {
    const code = getTrimmedField(r, "股票代號");
    if (!code) continue;
    const mToday = parseNum(r["融資今日餘額"]);
    const mPrev = parseNum(r["融資前日餘額"]);
    const mLimit = parseNum(r["融資限額"]);
    const sToday = parseNum(r["融券今日餘額"]);
    const sPrev = parseNum(r["融券前日餘額"]);
    const note = getTrimmedField(r, "註記") || null;

    const utilPct =
      mToday != null && mLimit != null && mLimit > 0 ? round2((mToday / mLimit) * 100) : null;
    const shortRatioPct =
      sToday != null && mToday != null && mToday > 0 ? round2((sToday / mToday) * 100) : null;

    map.set(code, {
      margin_balance_lots: mToday != null ? Math.round(mToday) : null,
      margin_1d_change_lots:
        mToday != null && mPrev != null ? Math.round(mToday - mPrev) : null,
      margin_utilization_pct: utilPct,
      short_balance_lots: sToday != null ? Math.round(sToday) : null,
      short_1d_change_lots:
        sToday != null && sPrev != null ? Math.round(sToday - sPrev) : null,
      short_to_margin_ratio_pct: shortRatioPct,
      margin_note: note,
      source: "TWSE OpenAPI MI_MARGN",
    });
  }
  return map;
}

export async function fetchTwseMarginMap(): Promise<Map<string, TwseMarginSnapshot> | null> {
  try {
    const rows = await fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/exchangeReport/MI_MARGN",
      3600,
    );
    return Array.isArray(rows) ? parseTwseMarginMap(rows) : null;
  } catch {
    return null;
  }
}

export interface TwseFhQuarterlyFinancials {
  period: string; // e.g. "2026Q3"
  net_revenue_thousand_twd: number | null;
  net_income_thousand_twd: number | null;
  eps_twd: number | null;
  total_assets_thousand_twd: number | null;
  total_liabilities_thousand_twd: number | null;
  total_equity_thousand_twd: number | null;
  debt_to_asset_ratio_pct: number | null;
  bvps_twd: number | null;
  source: string;
}

export function parseTwseFhFinancialsMap(
  incomeRows: GenericRecord[],
  bsRows: GenericRecord[],
): Map<string, TwseFhQuarterlyFinancials> {
  const bsByCode = new Map<string, GenericRecord>();
  for (const r of bsRows) {
    const code = getTrimmedField(r, "公司代號");
    if (code) bsByCode.set(code, r);
  }

  const map = new Map<string, TwseFhQuarterlyFinancials>();
  for (const r of incomeRows) {
    const code = getTrimmedField(r, "公司代號");
    if (!code) continue;
    const rocYear = parseNum(r["年度"]);
    const q = getTrimmedField(r, "季別");
    const period = rocYear != null ? `${Math.round(rocYear) + 1911}Q${q}` : `Q${q}`;
    const bs = bsByCode.get(code);

    const assets = bs ? parseNum(bs["資產總額"]) : null;
    const liabilities = bs ? parseNum(bs["負債總額"]) : null;
    const equity = bs ? parseNum(bs["權益總額"]) : null;
    const debtRatio =
      assets != null && liabilities != null && assets > 0
        ? round2((liabilities / assets) * 100)
        : null;

    map.set(code, {
      period,
      net_revenue_thousand_twd: parseNum(r["淨收益"]),
      net_income_thousand_twd: parseNum(r["本期稅後淨利（淨損）"]),
      eps_twd: parseNum(r["基本每股盈餘（元）"]),
      total_assets_thousand_twd: assets,
      total_liabilities_thousand_twd: liabilities,
      total_equity_thousand_twd: equity,
      debt_to_asset_ratio_pct: debtRatio,
      bvps_twd: bs ? parseNum(bs["每股參考淨值"]) : null,
      source: "TWSE OpenAPI 金控業季報 (t187ap06/07_L_fh)",
    });
  }
  return map;
}

export async function fetchTwseFhFinancialsMap(): Promise<Map<string, TwseFhQuarterlyFinancials> | null> {
  try {
    const [inc, bs] = await Promise.all([
      fetchTwOpenJson<GenericRecord[]>(
        "https://openapi.twse.com.tw/v1/opendata/t187ap06_L_fh",
        21600,
      ),
      fetchTwOpenJson<GenericRecord[]>(
        "https://openapi.twse.com.tw/v1/opendata/t187ap07_L_fh",
        21600,
      ),
    ]);
    if (!Array.isArray(inc) || !Array.isArray(bs)) return null;
    return parseTwseFhFinancialsMap(inc, bs);
  } catch {
    return null;
  }
}

export const TW_FINANCIAL_HOLDING_CODES = new Set([
  "2880", "2881", "2882", "2883", "2884", "2885", "2886",
  "2887", "2888", "2889", "2890", "2891", "2892", "5880",
]);

// ---------- E4: Taiwan Market Context (TAIFEX + Holiday Schedule + TAIEX + USD/TWD) ----------

export interface TwMarketContextResult {
  as_of_taipei_date: string;
  market_calendar: {
    is_weekend_or_holiday_today: boolean;
    today_note: string;
    upcoming_holidays_14d: Array<{ date: string; name: string; weekday: string }>;
  };
  taiex: {
    date: string | null;
    close: number | null;
    change_pct: number | null;
    fifty_two_week_high: number | null;
    fifty_two_week_low: number | null;
  };
  usd_twd_fx: {
    date: string | null;
    rate: number | null;
    change_pct_1d: number | null;
    change_pct_5d: number | null;
    note: string;
  };
  taifex_derivatives: {
    date: string | null;
    tx_foreign_net_oi_contracts: number | null;
    tx_foreign_daily_change_contracts: number | null;
    tx_trust_net_oi_contracts: number | null;
    tx_dealer_net_oi_contracts: number | null;
    options_put_call_oi_ratio_pct: number | null;
    options_put_call_volume_ratio_pct: number | null;
    derivatives_sentiment: string;
  };
  regime_summary: string;
  data_sources: string[];
  disclaimer: string;
  fetch_time_utc: string;
}

export function evaluateHolidayCalendar(
  holidays: GenericRecord[],
  todayIso: string,
): TwMarketContextResult["market_calendar"] {
  const todayMs = Date.parse(`${todayIso}T00:00:00Z`);
  const dayOfWeek = new Date(todayMs).getUTCDay(); // 0=Sun, 6=Sat

  const upcoming: Array<{ date: string; name: string; weekday: string }> = [];
  let todayHolidayName: string | null = null;

  for (const h of holidays) {
    const iso = rocToIsoDate(getTrimmedField(h, "Date"));
    const name = getTrimmedField(h, "Name");
    const weekday = getTrimmedField(h, "Weekday");
    const desc = getTrimmedField(h, "Description");
    if (!iso || !name) continue;
    // Skip "開始交易日" / non-holiday informational rows
    if (name.includes("開始交易") || desc.includes("正常交易")) continue;

    if (iso === todayIso) {
      todayHolidayName = name;
    }
    const hMs = Date.parse(`${iso}T00:00:00Z`);
    const diffDays = Math.round((hMs - todayMs) / 86_400_000);
    if (diffDays >= 0 && diffDays <= 14) {
      upcoming.push({ date: iso, name, weekday });
    }
  }

  upcoming.sort((a, b) => a.date.localeCompare(b.date));

  if (todayHolidayName) {
    return {
      is_weekend_or_holiday_today: true,
      today_note: `今日（${todayIso}）為台股休市日：${todayHolidayName}，行情停在前一交易日屬正常現象。`,
      upcoming_holidays_14d: upcoming,
    };
  }
  if (dayOfWeek === 0 || dayOfWeek === 6) {
    return {
      is_weekend_or_holiday_today: true,
      today_note: `今日（${todayIso}）為週末休市，最新收盤資料為前一交易日。`,
      upcoming_holidays_14d: upcoming,
    };
  }
  return {
    is_weekend_or_holiday_today: false,
    today_note: `今日（${todayIso}）為台股正常營業日。`,
    upcoming_holidays_14d: upcoming,
  };
}

export async function fetchTwMarketContext(now: Date = new Date()): Promise<TwMarketContextResult> {
  const todayIso = getTaipeiIsoDate(now);
  const sources: string[] = [];

  const [pcrRes, futRes, holRes, taiexRes, fxRes, taiexMisRes] = await Promise.allSettled([
    fetchTwOpenJson<GenericRecord[]>("https://openapi.taifex.com.tw/v1/PutCallRatio", 1800),
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.taifex.com.tw/v1/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate",
      1800,
    ),
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/holidaySchedule/holidaySchedule",
      86400,
    ),
    fetchYahooChartResilient(["^TWII"], "3mo"),
    fetchYahooChartResilient(["TWD=X"], "3mo"),
    fetchTwMisRealtimeQuotes([{ code: "t00", marketKind: "tse" }]),
  ]);

  // 1. Holiday calendar
  const holidays =
    holRes.status === "fulfilled" && Array.isArray(holRes.value) ? holRes.value : [];
  if (holidays.length > 0) sources.push("TWSE OpenAPI 休市日表");
  const calendar = evaluateHolidayCalendar(holidays, todayIso);

  // 2. TAIEX (prefer zero-delay TWSE MIS tse_t00.tw when fresh, fallback to Yahoo ^TWII)
  const taiexData = taiexRes.status === "fulfilled" ? taiexRes.value.data : null;
  if (taiexData) sources.push(taiexData.data_source);
  const taiexMis =
    taiexMisRes.status === "fulfilled" ? (taiexMisRes.value.get("t00") ?? null) : null;
  const useMisTaiex =
    taiexMis != null &&
    taiexMis.price != null &&
    (taiexMis.date ?? "") >= (taiexData?.latest_date ?? "");
  if (useMisTaiex) sources.push("TWSE MIS 即時加權指數");

  const taiexDate = useMisTaiex ? (taiexMis.date ?? taiexData?.latest_date ?? null) : (taiexData?.latest_date ?? null);
  const taiexClose = useMisTaiex ? taiexMis.price : (taiexData?.current_price ?? null);
  const taiexChangePct = useMisTaiex
    ? (taiexMis.change_pct ?? taiexData?.change_pct ?? null)
    : (taiexData?.change_pct ?? null);

  // 3. USD/TWD FX
  const fxData = fxRes.status === "fulfilled" ? fxRes.value.data : null;
  let fx5dPct: number | null = null;
  if (fxData) {
    sources.push(fxData.data_source);
    const bars = fxData.historical;
    if (bars.length >= 6) {
      const latest = bars[bars.length - 1]!.close;
      const prev5 = bars[bars.length - 6]!.close;
      if (prev5 > 0) fx5dPct = round2(((latest - prev5) / prev5) * 100);
    }
  }
  const fxNote =
    fxData?.current_price != null
      ? `1 USD ≈ ${fxData.current_price} TWD${fx5dPct != null ? `（近5日 ${fx5dPct >= 0 ? "+" : ""}${fx5dPct}%，${fx5dPct > 0.4 ? "台幣趨貶" : fx5dPct < -0.4 ? "台幣趨升" : "匯率平穩"}）` : ""}`
      : "USD/TWD 匯率暫未取得";

  // 4. TAIFEX Put/Call Ratio & Institutional TX Futures
  let derivDate: string | null = null;
  let pcrOi: number | null = null;
  let pcrVol: number | null = null;
  if (pcrRes.status === "fulfilled" && Array.isArray(pcrRes.value) && pcrRes.value.length > 0) {
    const latestPcr = pcrRes.value[0]!;
    derivDate = rocToIsoDate(getTrimmedField(latestPcr, "Date"));
    pcrOi = parseNum(latestPcr["PutCallOIRatio%"]);
    pcrVol = parseNum(latestPcr["PutCallVolumeRatio%"]);
    sources.push("TAIFEX OpenAPI PutCallRatio");
  }

  let foreignOi: number | null = null;
  let foreignDelta: number | null = null;
  let trustOi: number | null = null;
  let dealerOi: number | null = null;
  if (futRes.status === "fulfilled" && Array.isArray(futRes.value)) {
    const txRows = futRes.value.filter((r) => getTrimmedField(r, "ContractCode") === "臺股期貨");
    if (txRows.length > 0) {
      sources.push("TAIFEX OpenAPI 三大法人台指期未平倉");
      if (!derivDate) derivDate = rocToIsoDate(getTrimmedField(txRows[0]!, "Date"));
      for (const r of txRows) {
        const item = getTrimmedField(r, "Item");
        const oi = parseNum(r["OpenInterest(Net)"]);
        const delta = parseNum(r["TradingVolume(Net)"]);
        if (item.includes("外資")) {
          foreignOi = oi != null ? Math.round(oi) : null;
          foreignDelta = delta != null ? Math.round(delta) : null;
        } else if (item.includes("投信")) {
          trustOi = oi != null ? Math.round(oi) : null;
        } else if (item.includes("自營")) {
          dealerOi = oi != null ? Math.round(oi) : null;
        }
      }
    }
  }

  // Sentiment synthesis
  const signals: string[] = [];
  if (foreignOi != null) {
    if (foreignOi <= -40000) signals.push(`外資台指期淨空單偏高 (${foreignOi.toLocaleString("en-US")} 口)`);
    else if (foreignOi <= -15000) signals.push(`外資台指期偏空避險 (${foreignOi.toLocaleString("en-US")} 口)`);
    else if (foreignOi >= 15000) signals.push(`外資台指期偏多 (${foreignOi.toLocaleString("en-US")} 口)`);
    else signals.push(`外資台指期部位中性 (${foreignOi.toLocaleString("en-US")} 口)`);
  }
  if (pcrOi != null) {
    if (pcrOi >= 115) signals.push(`選擇權 P/C OI 比 ${pcrOi}%（下檔支撐偏多）`);
    else if (pcrOi <= 85) signals.push(`選擇權 P/C OI 比 ${pcrOi}%（上檔壓力偏空）`);
    else signals.push(`選擇權 P/C OI 比 ${pcrOi}%（多空均衡）`);
  }
  const derivSentiment = signals.length > 0 ? signals.join("；") : "期權籌碼暫未取得";

  const regimeParts: string[] = [];
  if (taiexClose != null) {
    regimeParts.push(
      `加權指數 ${taiexClose}（${taiexChangePct != null ? `${taiexChangePct >= 0 ? "+" : ""}${taiexChangePct}%` : "—"}）`,
    );
  }
  regimeParts.push(derivSentiment);
  regimeParts.push(fxNote);

  return {
    as_of_taipei_date: todayIso,
    market_calendar: calendar,
    taiex: {
      date: taiexDate,
      close: taiexClose,
      change_pct: taiexChangePct,
      fifty_two_week_high: taiexData?.fifty_two_week_high ?? null,
      fifty_two_week_low: taiexData?.fifty_two_week_low ?? null,
    },
    usd_twd_fx: {
      date: fxData?.latest_date ?? null,
      rate: fxData?.current_price ?? null,
      change_pct_1d: fxData?.change_pct ?? null,
      change_pct_5d: fx5dPct,
      note: fxNote,
    },
    taifex_derivatives: {
      date: derivDate,
      tx_foreign_net_oi_contracts: foreignOi,
      tx_foreign_daily_change_contracts: foreignDelta,
      tx_trust_net_oi_contracts: trustOi,
      tx_dealer_net_oi_contracts: dealerOi,
      options_put_call_oi_ratio_pct: pcrOi,
      options_put_call_volume_ratio_pct: pcrVol,
      derivatives_sentiment: derivSentiment,
    },
    regime_summary: regimeParts.join("｜"),
    data_sources: [...new Set(sources)],
    disclaimer: MANDATORY_DISCLAIMER,
    fetch_time_utc: now.toISOString(),
  };
}

// ---------- L3: Taiwan Full-Market Chinese Name Resolver (TWSE + TPEx + ETFs) ----------

export interface TwNameCandidate {
  code: string;
  yahoo_symbol: string;
  name: string;
  exchange: "TWSE" | "TPEx";
  quote_type: "EQUITY" | "ETF";
  exact: boolean;
}

export function matchTwDirectoryEntries(
  query: string,
  entries: Array<{ code: string; name: string; exchange: "TWSE" | "TPEx"; quote_type: "EQUITY" | "ETF" }>,
  limit = 5,
): TwNameCandidate[] {
  const q = query.trim().replace(/\s+/g, "");
  if (!q) return [];
  const qUpper = q.toUpperCase();

  const seen = new Set<string>();
  const exactMatches: TwNameCandidate[] = [];
  const partialMatches: TwNameCandidate[] = [];

  for (const e of entries) {
    const cleanName = e.name.trim().replace(/\s+/g, "");
    if (!cleanName || seen.has(e.code)) continue;
    const nUpper = cleanName.toUpperCase();
    const isExact = nUpper === qUpper || e.code.toUpperCase() === qUpper;
    const isPartial = !isExact && (nUpper.includes(qUpper) || qUpper.includes(nUpper));
    if (!isExact && !isPartial) continue;

    seen.add(e.code);
    const candidate: TwNameCandidate = {
      code: e.code,
      yahoo_symbol: `${e.code}.${e.exchange === "TWSE" ? "TW" : "TWO"}`,
      name: cleanName,
      exchange: e.exchange,
      quote_type: e.quote_type,
      exact: isExact,
    };
    if (isExact) exactMatches.push(candidate);
    else partialMatches.push(candidate);
  }

  return [...exactMatches, ...partialMatches].slice(0, limit);
}

export async function searchTwChineseCandidates(
  query: string,
  limit = 5,
): Promise<TwNameCandidate[]> {
  const q = query.trim();
  // Only hit Taiwan official name directories when input contains CJK characters
  if (!/[\u4e00-\u9fff]/.test(q)) return [];

  const [twseRes, etfRes, tpexRes] = await Promise.allSettled([
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL",
      3600,
    ),
    fetchTwOpenJson<GenericRecord[]>(
      "https://openapi.twse.com.tw/v1/opendata/t187ap47_L",
      21600,
    ),
    fetchTwOpenJson<GenericRecord[]>(
      "https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis",
      3600,
    ),
  ]);

  const entries: Array<{
    code: string;
    name: string;
    exchange: "TWSE" | "TPEx";
    quote_type: "EQUITY" | "ETF";
  }> = [];

  if (twseRes.status === "fulfilled" && Array.isArray(twseRes.value)) {
    for (const r of twseRes.value) {
      const code = getTrimmedField(r, "Code");
      const name = getTrimmedField(r, "Name");
      if (code && name) {
        entries.push({
          code,
          name,
          exchange: "TWSE",
          quote_type: /^00\d/.test(code) ? "ETF" : "EQUITY",
        });
      }
    }
  }

  if (etfRes.status === "fulfilled" && Array.isArray(etfRes.value)) {
    for (const r of etfRes.value) {
      const code = getTrimmedField(r, "基金代號");
      const shortName = getTrimmedField(r, "基金簡稱");
      if (code && shortName) {
        entries.push({ code, name: shortName, exchange: "TWSE", quote_type: "ETF" });
      }
    }
  }

  if (tpexRes.status === "fulfilled" && Array.isArray(tpexRes.value)) {
    for (const r of tpexRes.value) {
      const code = getTrimmedField(r, "SecuritiesCompanyCode");
      const name = getTrimmedField(r, "CompanyName");
      if (code && name) {
        entries.push({
          code,
          name,
          exchange: "TPEx",
          quote_type: /^00\d/.test(code) ? "ETF" : "EQUITY",
        });
      }
    }
  }

  return matchTwDirectoryEntries(q, entries, limit);
}
