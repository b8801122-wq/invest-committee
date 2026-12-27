/**
 * US SEC EDGAR 13F-HR Superinvestor Holdings & QoQ Activity Tracker (100% free & keyless).
 * Inspired by livermore.club/mcp, implemented statelessly for Cloudflare Workers:
 * - Curated directory of 10 iconic superinvestors (supports EN/ZH names or any 10-digit SEC CIK).
 * - Fetches the latest 2 13F-HR filings directly from data.sec.gov & www.sec.gov/Archives.
 * - Aggregates multi-manager XML rows by (cusip, putCall) and computes exact QoQ actions:
 *   新進 (NEW), 加碼 (ADD), 減碼 (TRIM), 維持 (HOLD), and 清倉 (EXITED).
 */

const SEC_TIMEOUT_MS = 8500;
const SEC_USER_AGENT = "invest-committee-mcp/1.4 (contact@invest-committee.dev)";
const MANDATORY_DISCLAIMER = "僅供研究參考，非投資建議，下單與盈虧自負。";

export interface SuperinvestorProfile {
  key: string;
  cik: string;
  fund_name: string;
  manager: string;
  style: string;
  aliases: string[];
}

export const CURATED_SUPERINVESTORS: SuperinvestorProfile[] = [
  {
    key: "berkshire",
    cik: "0001067983",
    fund_name: "Berkshire Hathaway Inc",
    manager: "Warren Buffett (巴菲特)",
    style: "長期價值護城河 / 集中持股",
    aliases: ["berkshire", "buffett", "brk", "巴菲特", "波克夏", "伯克希爾"],
  },
  {
    key: "pershing",
    cik: "0001336528",
    fund_name: "Pershing Square Capital Management",
    manager: "Bill Ackman (比爾·阿克曼)",
    style: "高度集中 / 激進價值",
    aliases: ["pershing", "ackman", "阿克曼", "潘興廣場"],
  },
  {
    key: "himalaya",
    cik: "0001709323",
    fund_name: "Himalaya Capital Management",
    manager: "Li Lu (李錄)",
    style: "深度價值 / 查理蒙格體系",
    aliases: ["himalaya", "lilu", "li lu", "李錄", "喜馬拉雅"],
  },
  {
    key: "oaktree",
    cik: "0000949509",
    fund_name: "Oaktree Capital Management",
    manager: "Howard Marks (霍華·馬克斯)",
    style: "週期逆向 / 困境信用與價值",
    aliases: ["oaktree", "marks", "howard marks", "馬克斯", "橡樹資本"],
  },
  {
    key: "duquesne",
    cik: "0001536411",
    fund_name: "Duquesne Family Office",
    manager: "Stanley Druckenmiller (德魯肯米勒)",
    style: "宏觀趨勢與高彈性成長",
    aliases: ["duquesne", "druckenmiller", "德魯肯米勒"],
  },
  {
    key: "scion",
    cik: "0001649339",
    fund_name: "Scion Asset Management",
    manager: "Michael Burry (麥可·貝瑞)",
    style: "深度逆向 / 深度折價",
    aliases: ["scion", "burry", "michael burry", "貝瑞", "大賣空"],
  },
  {
    key: "baupost",
    cik: "0001061768",
    fund_name: "Baupost Group",
    manager: "Seth Klarman (賽斯·克拉曼)",
    style: "安全邊際 / 特殊事件價值",
    aliases: ["baupost", "klarman", "克拉曼"],
  },
  {
    key: "bridgewater",
    cik: "0001350694",
    fund_name: "Bridgewater Associates",
    manager: "Ray Dalio (瑞·達利歐)",
    style: "全天候風險平價 / 宏觀配置",
    aliases: ["bridgewater", "dalio", "橋水", "達利歐"],
  },
  {
    key: "appaloosa",
    cik: "0001656456",
    fund_name: "Appaloosa LP",
    manager: "David Tepper (大衛·泰珀)",
    style: "逆向集中 / 科技與中概波動",
    aliases: ["appaloosa", "tepper", "泰珀"],
  },
  {
    key: "ark",
    cik: "0001697748",
    fund_name: "ARK Investment Management",
    manager: "Cathie Wood (凱茜·伍德 / 木頭姐)",
    style: "顛覆式創新成長股",
    aliases: ["ark", "arkk", "wood", "cathie wood", "木頭姐", "方舟"],
  },
];

export interface Raw13fHolding {
  issuer: string;
  title_of_class: string;
  cusip: string;
  put_call: "PUT" | "CALL" | null;
  value_usd: number;
  shares: number;
}

export interface Diffed13fHolding {
  issuer: string;
  cusip: string;
  put_call: "PUT" | "CALL" | null;
  value_usd: number;
  shares: number;
  weight_pct: number;
  qoq_action: "新進" | "加碼" | "減碼" | "維持" | "未比較";
  qoq_shares_change_pct: number | null;
  prev_shares: number | null;
}

export interface Exited13fHolding {
  issuer: string;
  cusip: string;
  put_call: "PUT" | "CALL" | null;
  prev_value_usd: number;
  prev_shares: number;
}

export interface Superinvestor13fResult {
  status: "ok" | "directory" | "not_found" | "error";
  investor: {
    cik: string;
    fund_name: string;
    manager: string | null;
    style: string | null;
  } | null;
  latest_report_date: string | null;
  latest_filing_date: string | null;
  previous_report_date: string | null;
  total_value_usd: number | null;
  total_positions_count: number;
  top_holdings: Diffed13fHolding[];
  notable_new_or_added: Diffed13fHolding[];
  notable_trimmed: Diffed13fHolding[];
  exited_positions: Exited13fHolding[];
  curated_directory: Array<{
    key: string;
    cik: string;
    fund_name: string;
    manager: string;
    style: string;
  }>;
  edgar_filing_url: string | null;
  note: string | null;
  data_sources: string[];
  disclaimer: string;
  fetch_time_utc: string;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

function extractXmlTag(block: string, tagName: string): string | null {
  const re = new RegExp(`<(?:[\\w-]+:)?${tagName}[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tagName}>`, "i");
  const m = block.match(re);
  return m?.[1] ? decodeXmlEntities(m[1]) : null;
}

export function resolveSuperinvestorQuery(
  query?: string | null,
): { mode: "directory" } | { mode: "resolved"; cik: string; profile: SuperinvestorProfile | null } | { mode: "not_found" } {
  const q = (query ?? "").trim();
  if (!q || q.toLowerCase() === "list" || q.toLowerCase() === "all") {
    return { mode: "directory" };
  }

  // Raw CIK input (e.g. "1067983" or "0001067983" or "CIK0001067983")
  const cikMatch = q.match(/^(?:CIK)?(\d{4,10})$/i);
  if (cikMatch?.[1]) {
    const padded = cikMatch[1].padStart(10, "0");
    const profile = CURATED_SUPERINVESTORS.find((p) => p.cik === padded) ?? null;
    return { mode: "resolved", cik: padded, profile };
  }

  const lower = q.toLowerCase();
  const hit = CURATED_SUPERINVESTORS.find(
    (p) =>
      p.key === lower ||
      p.fund_name.toLowerCase().includes(lower) ||
      p.manager.toLowerCase().includes(lower) ||
      p.aliases.some((a) => lower.includes(a.toLowerCase()) || a.toLowerCase().includes(lower)),
  );
  if (hit) {
    return { mode: "resolved", cik: hit.cik, profile: hit };
  }

  return { mode: "not_found" };
}

/**
 * Pure parser for SEC 13F-HR Information Table XML.
 * Aggregates multi-manager rows by (cusip, put_call) and returns holdings sorted by value_usd descending.
 */
export function parse13fInfoTableXml(xml: string): Raw13fHolding[] {
  const blocks = xml.match(/<(?:[\w-]+:)?infoTable\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?infoTable>/gi) ?? [];
  const agg = new Map<string, Raw13fHolding>();

  for (const block of blocks) {
    const issuer = extractXmlTag(block, "nameOfIssuer");
    const cusip = extractXmlTag(block, "cusip")?.toUpperCase();
    const rawValue = extractXmlTag(block, "value");
    const rawShares = extractXmlTag(block, "sshPrnamt");
    if (!issuer || !cusip || !rawValue || !rawShares) continue;

    const valueUsd = Number(rawValue.replace(/,/g, ""));
    const shares = Number(rawShares.replace(/,/g, ""));
    if (!Number.isFinite(valueUsd) || !Number.isFinite(shares) || valueUsd <= 0 || shares <= 0) {
      continue;
    }

    const titleOfClass = extractXmlTag(block, "titleOfClass") ?? "COM";
    const rawPutCall = extractXmlTag(block, "putCall")?.toUpperCase();
    const putCall: "PUT" | "CALL" | null =
      rawPutCall === "PUT" ? "PUT" : rawPutCall === "CALL" ? "CALL" : null;

    const key = `${cusip}|${putCall ?? "EQ"}`;
    const existing = agg.get(key);
    if (existing) {
      existing.value_usd += valueUsd;
      existing.shares += shares;
    } else {
      agg.set(key, {
        issuer,
        title_of_class: titleOfClass,
        cusip,
        put_call: putCall,
        value_usd: valueUsd,
        shares,
      });
    }
  }

  return [...agg.values()].sort((a, b) => b.value_usd - a.value_usd);
}

/**
 * Computes portfolio weights and QoQ position changes (NEW / ADD / TRIM / HOLD / EXITED).
 */
export function diff13fQuarters(
  latest: Raw13fHolding[],
  previous: Raw13fHolding[] | null,
  options?: { topN?: number; issuerFilter?: string | null },
): {
  total_value_usd: number;
  total_positions_count: number;
  top_holdings: Diffed13fHolding[];
  notable_new_or_added: Diffed13fHolding[];
  notable_trimmed: Diffed13fHolding[];
  exited_positions: Exited13fHolding[];
} {
  const totalValue = latest.reduce((sum, h) => sum + h.value_usd, 0);
  const prevMap = new Map<string, Raw13fHolding>();
  if (previous) {
    for (const p of previous) {
      prevMap.set(`${p.cusip}|${p.put_call ?? "EQ"}`, p);
    }
  }

  const latestKeys = new Set<string>();
  const allDiffed: Diffed13fHolding[] = latest.map((h) => {
    const key = `${h.cusip}|${h.put_call ?? "EQ"}`;
    latestKeys.add(key);
    const weightPct = totalValue > 0 ? round2((h.value_usd / totalValue) * 100) : 0;

    if (!previous) {
      return {
        issuer: h.issuer,
        cusip: h.cusip,
        put_call: h.put_call,
        value_usd: Math.round(h.value_usd),
        shares: Math.round(h.shares),
        weight_pct: weightPct,
        qoq_action: "未比較",
        qoq_shares_change_pct: null,
        prev_shares: null,
      };
    }

    const prev = prevMap.get(key);
    if (!prev) {
      return {
        issuer: h.issuer,
        cusip: h.cusip,
        put_call: h.put_call,
        value_usd: Math.round(h.value_usd),
        shares: Math.round(h.shares),
        weight_pct: weightPct,
        qoq_action: "新進",
        qoq_shares_change_pct: null,
        prev_shares: 0,
      };
    }

    const changePct = prev.shares > 0 ? round2(((h.shares - prev.shares) / prev.shares) * 100) : 0;
    let action: Diffed13fHolding["qoq_action"] = "維持";
    if (changePct >= 1) action = "加碼";
    else if (changePct <= -1) action = "減碼";

    return {
      issuer: h.issuer,
      cusip: h.cusip,
      put_call: h.put_call,
      value_usd: Math.round(h.value_usd),
      shares: Math.round(h.shares),
      weight_pct: weightPct,
      qoq_action: action,
      qoq_shares_change_pct: changePct,
      prev_shares: Math.round(prev.shares),
    };
  });

  const exited: Exited13fHolding[] = [];
  if (previous) {
    for (const p of previous) {
      const key = `${p.cusip}|${p.put_call ?? "EQ"}`;
      if (!latestKeys.has(key)) {
        exited.push({
          issuer: p.issuer,
          cusip: p.cusip,
          put_call: p.put_call,
          prev_value_usd: Math.round(p.value_usd),
          prev_shares: Math.round(p.shares),
        });
      }
    }
    exited.sort((a, b) => b.prev_value_usd - a.prev_value_usd);
  }

  const filter = options?.issuerFilter?.trim().toUpperCase();
  const topN = Math.min(Math.max(options?.topN ?? 15, 1), 30);

  const filteredHoldings = filter
    ? allDiffed.filter((h) => h.issuer.toUpperCase().includes(filter) || h.cusip === filter)
    : allDiffed;

  const notableNewOrAdded = allDiffed
    .filter((h) => h.qoq_action === "新進" || h.qoq_action === "加碼")
    .slice(0, 8);
  const notableTrimmed = allDiffed
    .filter((h) => h.qoq_action === "減碼")
    .slice(0, 8);

  return {
    total_value_usd: Math.round(totalValue),
    total_positions_count: latest.length,
    top_holdings: filteredHoldings.slice(0, topN),
    notable_new_or_added: notableNewOrAdded,
    notable_trimmed: notableTrimmed,
    exited_positions: exited.slice(0, 10),
  };
}

type WorkersRequestInit = RequestInit & {
  cf?: { cacheTtl?: number; cacheEverything?: boolean };
};

async function fetchSecTextCached(url: string, ttlSec = 21600): Promise<string> {
  const init: WorkersRequestInit = {
    headers: {
      "User-Agent": SEC_USER_AGENT,
      Accept: "application/json, application/xml, text/xml, */*",
    },
    signal: AbortSignal.timeout(SEC_TIMEOUT_MS),
    cf: { cacheTtl: ttlSec, cacheEverything: true },
  };
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(`SEC HTTP ${res.status} for ${url}`);
  }
  return res.text();
}

interface Sec13fSubmissions {
  name?: string;
  filings?: {
    recent?: {
      form?: string[];
      filingDate?: string[];
      reportDate?: string[];
      accessionNumber?: string[];
    };
  };
}

async function fetchSingle13fInfoTable(
  cikInt: string,
  accessionNumber: string,
): Promise<{ holdings: Raw13fHolding[]; filingUrl: string }> {
  const accNoDash = accessionNumber.replace(/-/g, "");
  const dirUrl = `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accNoDash}/index.json`;
  const idxJson = JSON.parse(await fetchSecTextCached(dirUrl, 86400)) as {
    directory?: { item?: Array<{ name?: string; size?: string | number }> };
  };

  const items = idxJson.directory?.item ?? [];
  const xmlFiles = items.filter(
    (x) =>
      typeof x.name === "string" &&
      x.name.toLowerCase().endsWith(".xml") &&
      !x.name.toLowerCase().includes("primary"),
  );
  // Pick the largest non-primary XML file (the 13F Information Table)
  xmlFiles.sort((a, b) => Number(b.size ?? 0) - Number(a.size ?? 0));
  const infoFile = xmlFiles[0];
  if (!infoFile?.name) {
    throw new Error("找不到 13F-HR Information Table XML 檔案");
  }

  const xmlUrl = `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accNoDash}/${infoFile.name}`;
  const xmlText = await fetchSecTextCached(xmlUrl, 86400);
  return {
    holdings: parse13fInfoTableXml(xmlText),
    filingUrl: `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accNoDash}/${accessionNumber}-index.htm`,
  };
}

export async function fetchSuperinvestor13f(params: {
  investor?: string;
  top_n?: number;
  issuer_filter?: string;
}): Promise<Superinvestor13fResult> {
  const nowIso = new Date().toISOString();
  const directory = CURATED_SUPERINVESTORS.map(({ key, cik, fund_name, manager, style }) => ({
    key,
    cik,
    fund_name,
    manager,
    style,
  }));

  const resolved = resolveSuperinvestorQuery(params.investor);
  if (resolved.mode === "directory") {
    return {
      status: "directory",
      investor: null,
      latest_report_date: null,
      latest_filing_date: null,
      previous_report_date: null,
      total_value_usd: null,
      total_positions_count: 0,
      top_holdings: [],
      notable_new_or_added: [],
      notable_trimmed: [],
      exited_positions: [],
      curated_directory: directory,
      edgar_filing_url: null,
      note: "請帶入 investor（如 berkshire / 巴菲特 / ackman / 李錄 / 10 位數 SEC CIK）查詢最新 13F-HR 重倉與季變動。",
      data_sources: ["Curated Superinvestor Directory (SEC CIK)"],
      disclaimer: MANDATORY_DISCLAIMER,
      fetch_time_utc: nowIso,
    };
  }

  if (resolved.mode === "not_found") {
    return {
      status: "not_found",
      investor: null,
      latest_report_date: null,
      latest_filing_date: null,
      previous_report_date: null,
      total_value_usd: null,
      total_positions_count: 0,
      top_holdings: [],
      notable_new_or_added: [],
      notable_trimmed: [],
      exited_positions: [],
      curated_directory: directory,
      edgar_filing_url: null,
      note: `找不到機構「${params.investor}」。請從 curated_directory 選用別名，或直接提供該機構的 10 位數 SEC CIK。`,
      data_sources: [],
      disclaimer: MANDATORY_DISCLAIMER,
      fetch_time_utc: nowIso,
    };
  }

  const cikPadded = resolved.cik;
  const cikInt = String(Number(cikPadded));

  try {
    const subText = await fetchSecTextCached(
      `https://data.sec.gov/submissions/CIK${cikPadded}.json`,
      21600,
    );
    const sub = JSON.parse(subText) as Sec13fSubmissions;
    const recent = sub.filings?.recent;
    const forms = recent?.form ?? [];
    const filingDates = recent?.filingDate ?? [];
    const reportDates = recent?.reportDate ?? [];
    const accessions = recent?.accessionNumber ?? [];

    // Find the latest 2 distinct quarterly 13F-HR filings (preferring distinct reportDates)
    const picked: Array<{ acc: string; filingDate: string; reportDate: string }> = [];
    const seenReportDates = new Set<string>();
    for (let i = 0; i < forms.length && picked.length < 2; i++) {
      if ((forms[i] ?? "").trim().toUpperCase() !== "13F-HR") continue;
      const acc = accessions[i];
      const fDate = filingDates[i] ?? "";
      const rDate = reportDates[i] || fDate;
      if (!acc || seenReportDates.has(rDate)) continue;
      seenReportDates.add(rDate);
      picked.push({ acc, filingDate: fDate, reportDate: rDate });
    }

    if (picked.length === 0) {
      return {
        status: "not_found",
        investor: {
          cik: cikPadded,
          fund_name: resolved.profile?.fund_name ?? sub.name ?? `CIK ${cikPadded}`,
          manager: resolved.profile?.manager ?? null,
          style: resolved.profile?.style ?? null,
        },
        latest_report_date: null,
        latest_filing_date: null,
        previous_report_date: null,
        total_value_usd: null,
        total_positions_count: 0,
        top_holdings: [],
        notable_new_or_added: [],
        notable_trimmed: [],
        exited_positions: [],
        curated_directory: directory,
        edgar_filing_url: `https://www.sec.gov/edgar/browse/?CIK=${cikPadded}`,
        note: "該 CIK 近期無 13F-HR 申報紀錄。",
        data_sources: [`SEC EDGAR submissions CIK${cikPadded}`],
        disclaimer: MANDATORY_DISCLAIMER,
        fetch_time_utc: nowIso,
      };
    }

    const latestFiling = picked[0]!;
    const prevFiling = picked[1];

    const [latestTable, prevTable] = await Promise.all([
      fetchSingle13fInfoTable(cikInt, latestFiling.acc),
      prevFiling ? fetchSingle13fInfoTable(cikInt, prevFiling.acc).catch(() => null) : Promise.resolve(null),
    ]);

    const diff = diff13fQuarters(latestTable.holdings, prevTable?.holdings ?? null, {
      topN: params.top_n,
      issuerFilter: params.issuer_filter,
    });

    return {
      status: "ok",
      investor: {
        cik: cikPadded,
        fund_name: resolved.profile?.fund_name ?? sub.name ?? `CIK ${cikPadded}`,
        manager: resolved.profile?.manager ?? null,
        style: resolved.profile?.style ?? null,
      },
      latest_report_date: latestFiling.reportDate,
      latest_filing_date: latestFiling.filingDate,
      previous_report_date: prevFiling?.reportDate ?? null,
      total_value_usd: diff.total_value_usd,
      total_positions_count: diff.total_positions_count,
      top_holdings: diff.top_holdings,
      notable_new_or_added: diff.notable_new_or_added,
      notable_trimmed: diff.notable_trimmed,
      exited_positions: diff.exited_positions,
      curated_directory: [],
      edgar_filing_url: latestTable.filingUrl,
      note: "13F-HR 僅涵蓋美股多頭持倉與選擇權（不含空單、現金與海外非美上市持股），季末後最多延遲 45 天揭露。",
      data_sources: [`SEC EDGAR 13F-HR (CIK${cikPadded})`],
      disclaimer: MANDATORY_DISCLAIMER,
      fetch_time_utc: nowIso,
    };
  } catch (err) {
    return {
      status: "error",
      investor: {
        cik: cikPadded,
        fund_name: resolved.profile?.fund_name ?? `CIK ${cikPadded}`,
        manager: resolved.profile?.manager ?? null,
        style: resolved.profile?.style ?? null,
      },
      latest_report_date: null,
      latest_filing_date: null,
      previous_report_date: null,
      total_value_usd: null,
      total_positions_count: 0,
      top_holdings: [],
      notable_new_or_added: [],
      notable_trimmed: [],
      exited_positions: [],
      curated_directory: directory,
      edgar_filing_url: `https://www.sec.gov/edgar/browse/?CIK=${cikPadded}`,
      note: err instanceof Error ? err.message : String(err),
      data_sources: [],
      disclaimer: MANDATORY_DISCLAIMER,
      fetch_time_utc: nowIso,
    };
  }
}
