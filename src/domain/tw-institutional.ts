/**
 * Taiwan Stock Exchange (TWSE) T86 Three Major Institutional Investors fetcher.
 * Uses free public endpoint:
 *   https://www.twse.com.tw/rwd/zh/fund/T86?date=YYYYMMDD&selectType=ALLBUT0999&response=json
 *
 * Uses Cloudflare Edge Cache (`caches.default`) when available to avoid redundant fetches
 * across multiple tickers queried on the same trading date.
 */

const T86_TIMEOUT_MS = 6000;
const USER_AGENT =
  "invest-committee-mcp/1.0 (+https://github.com/b8801122-wq/invest-committee)";

export interface TwInstitutionalDayRecord {
  date: string; // YYYY-MM-DD
  foreign_net_shares: number;
  trust_net_shares: number;
  dealer_net_shares: number;
  total_net_shares: number;
}

export interface TwInstitutionalFlowResult {
  latest_date: string | null;
  days_available: number;
  daily_records: TwInstitutionalDayRecord[];
  sum_5d_foreign_shares: number | null;
  sum_5d_trust_shares: number | null;
  sum_5d_dealer_shares: number | null;
  sum_5d_total_shares: number | null;
  foreign_streak_days: number; // +N = consecutive buy days, -N = consecutive sell days
  trust_streak_days: number;
  total_streak_days: number;
  flow_signal: string;
  source: string;
}

export interface RawT86Response {
  stat?: string;
  date?: string;
  fields?: string[];
  data?: string[][];
}

function parseIntSafe(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/,/g, "").trim();
  const n = Number.parseInt(cleaned, 10);
  return Number.isFinite(n) ? n : 0;
}

function computeStreak(valuesOldToNew: number[]): number {
  if (valuesOldToNew.length === 0) return 0;
  const latest = valuesOldToNew[valuesOldToNew.length - 1]!;
  if (latest === 0) return 0;
  const sign = latest > 0 ? 1 : -1;
  let streak = 0;
  for (let i = valuesOldToNew.length - 1; i >= 0; i--) {
    const v = valuesOldToNew[i]!;
    if ((sign > 0 && v > 0) || (sign < 0 && v < 0)) {
      streak++;
    } else {
      break;
    }
  }
  return streak * sign;
}

function formatYyyymmddToIso(yyyymmdd: string): string {
  if (yyyymmdd.length === 8) {
    return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
  }
  return yyyymmdd;
}

export function extractT86RowForCode(
  payload: RawT86Response,
  stockCode: string,
  fallbackDateIso: string,
): TwInstitutionalDayRecord | null {
  if (payload.stat !== "OK" || !Array.isArray(payload.fields) || !Array.isArray(payload.data)) {
    return null;
  }

  const code = stockCode.replace(/\.(TW|TWO)$/i, "").trim();
  const fields = payload.fields;

  const idxCode = fields.findIndex((f) => f.includes("證券代號"));
  const idxForeignMain = fields.findIndex(
    (f) => f.includes("外陸資買賣超股數") && !f.includes("外資自營商買賣超"),
  );
  const idxForeignDealer = fields.findIndex((f) => f.includes("外資自營商買賣超股數"));
  const idxTrust = fields.findIndex((f) => f.includes("投信買賣超股數"));
  const idxDealer = fields.findIndex((f) => f === "自營商買賣超股數");
  const idxTotal = fields.findIndex((f) => f.includes("三大法人買賣超股數"));

  const codeCol = idxCode >= 0 ? idxCode : 0;
  const row = payload.data.find((r) => typeof r[codeCol] === "string" && r[codeCol]!.trim() === code);
  if (!row) return null;

  const foreignMain = parseIntSafe(row[idxForeignMain >= 0 ? idxForeignMain : 4]);
  const foreignDealer = idxForeignDealer >= 0 ? parseIntSafe(row[idxForeignDealer]) : 0;
  const foreignNet = foreignMain + foreignDealer;
  const trustNet = parseIntSafe(row[idxTrust >= 0 ? idxTrust : 10]);
  const dealerNet = parseIntSafe(row[idxDealer >= 0 ? idxDealer : 11]);
  const totalNet =
    idxTotal >= 0 ? parseIntSafe(row[idxTotal]) : foreignNet + trustNet + dealerNet;

  return {
    date: payload.date ? formatYyyymmddToIso(payload.date) : fallbackDateIso,
    foreign_net_shares: foreignNet,
    trust_net_shares: trustNet,
    dealer_net_shares: dealerNet,
    total_net_shares: totalNet,
  };
}

export function summarizeInstitutionalFlow(
  records: TwInstitutionalDayRecord[],
): TwInstitutionalFlowResult {
  const sorted = [...records].sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length === 0) {
    return {
      latest_date: null,
      days_available: 0,
      daily_records: [],
      sum_5d_foreign_shares: null,
      sum_5d_trust_shares: null,
      sum_5d_dealer_shares: null,
      sum_5d_total_shares: null,
      foreign_streak_days: 0,
      trust_streak_days: 0,
      total_streak_days: 0,
      flow_signal: "未獲取（可能為上櫃股、非交易日或 TWSE T86 暫無資料）",
      source: "TWSE T86 三大法人買賣超日報（未獲取）",
    };
  }

  const sumForeign = sorted.reduce((acc, r) => acc + r.foreign_net_shares, 0);
  const sumTrust = sorted.reduce((acc, r) => acc + r.trust_net_shares, 0);
  const sumDealer = sorted.reduce((acc, r) => acc + r.dealer_net_shares, 0);
  const sumTotal = sorted.reduce((acc, r) => acc + r.total_net_shares, 0);

  const foreignStreak = computeStreak(sorted.map((r) => r.foreign_net_shares));
  const trustStreak = computeStreak(sorted.map((r) => r.trust_net_shares));
  const totalStreak = computeStreak(sorted.map((r) => r.total_net_shares));

  let signal = "三大法人籌碼中性整理";
  if (totalStreak <= -5) {
    signal = `三大法人連續 ${Math.abs(totalStreak)} 日賣超（觸發階段6重評警訊）`;
  } else if (foreignStreak >= 3 && trustStreak >= 3) {
    signal = `外資連 ${foreignStreak} 買＋投信連 ${trustStreak} 買（外資投信同向看多最強代理）`;
  } else if (foreignStreak <= -3 && trustStreak <= -3) {
    signal = `外資連 ${Math.abs(foreignStreak)} 賣＋投信連 ${Math.abs(trustStreak)} 賣（機構同向撤出警訊）`;
  } else if (totalStreak >= 3) {
    signal = `三大法人連續 ${totalStreak} 日買超（籌碼偏多）`;
  } else if (totalStreak <= -3) {
    signal = `三大法人連續 ${Math.abs(totalStreak)} 日賣超（籌碼偏空）`;
  } else if ((foreignStreak >= 2 && trustStreak <= -2) || (foreignStreak <= -2 && trustStreak >= 2)) {
    signal = "土洋對作（外資與投信方向分歧）";
  }

  return {
    latest_date: sorted[sorted.length - 1]!.date,
    days_available: sorted.length,
    daily_records: sorted,
    sum_5d_foreign_shares: sumForeign,
    sum_5d_trust_shares: sumTrust,
    sum_5d_dealer_shares: sumDealer,
    sum_5d_total_shares: sumTotal,
    foreign_streak_days: foreignStreak,
    trust_streak_days: trustStreak,
    total_streak_days: totalStreak,
    flow_signal: signal,
    source: "TWSE T86 三大法人買賣超日報",
  };
}

async function fetchJsonCached<T>(url: string, cacheTtlSec: number): Promise<T> {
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
      "User-Agent": USER_AGENT,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(T86_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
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
      // Ignore cache write errors in non-standard environments
    }
  }

  return parsed;
}

export async function fetchTwseInstitutionalFlow(
  stockCode: string,
  tradingDatesIso: string[],
): Promise<TwInstitutionalFlowResult> {
  const targetDates = tradingDatesIso.slice(-5);
  if (targetDates.length === 0) {
    return summarizeInstitutionalFlow([]);
  }

  const settled = await Promise.allSettled(
    targetDates.map(async (isoDate) => {
      const yyyymmdd = isoDate.replace(/-/g, "");
      const url = `https://www.twse.com.tw/rwd/zh/fund/T86?date=${yyyymmdd}&selectType=ALLBUT0999&response=json`;
      const payload = await fetchJsonCached<RawT86Response>(url, 3600);
      return extractT86RowForCode(payload, stockCode, isoDate);
    }),
  );

  const records: TwInstitutionalDayRecord[] = [];
  for (const res of settled) {
    if (res.status === "fulfilled" && res.value) {
      records.push(res.value);
    }
  }

  return summarizeInstitutionalFlow(records);
}
