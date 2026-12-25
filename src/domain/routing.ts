export type MarketCode = "TW" | "US" | "HK" | "CN";

export interface MarketRouteResult {
  status: "resolved" | "ambiguous";
  input: string;
  normalizedCode: string;
  market: MarketCode | null;
  yahooCandidates: string[];
  reason: string;
}

const KNOWN_TW_ALIASES: Record<string, string> = {
  台積電: "2330",
  鴻海: "2317",
  聯發科: "2454",
  聯電: "2303",
  台達電: "2308",
  廣達: "2382",
  力成: "6239",
  南亞科: "2408",
  長榮: "2603",
  富邦金: "2881",
  國泰金: "2882",
  玉山金: "2884",
  中華電: "2412",
  環球晶: "6488.TWO",
  元大台灣50: "0050",
  元大高股息: "0056",
};

const KNOWN_HK_ALIASES: Record<string, string> = {
  騰訊: "0700.HK",
  騰訊控股: "0700.HK",
  阿里巴巴: "9988.HK",
  美團: "3690.HK",
  小米: "1810.HK",
  比亞迪: "1211.HK",
};

const KNOWN_CN_ALIASES: Record<string, string> = {
  貴州茅台: "600519",
  寧德時代: "300750",
};

/**
 * Resolve ticker/symbol into market and Yahoo Finance lookup candidates
 * strictly following references/data-sources.md §1.
 */
export function routeSymbol(
  rawSymbol: string,
  marketHint?: MarketCode,
): MarketRouteResult {
  const trimmed = rawSymbol.trim();
  if (!trimmed) {
    return {
      status: "ambiguous",
      input: rawSymbol,
      normalizedCode: "",
      market: null,
      yahooCandidates: [],
      reason: "代碼為空，請提供明確股票代碼與市場（台股/美股/港股/A股）。",
    };
  }

  // Known Chinese company aliases (explicitly mapped, never guessed)
  if (!marketHint || marketHint === "TW") {
    const twAlias = KNOWN_TW_ALIASES[trimmed];
    if (twAlias) {
      return routeSymbol(twAlias, "TW");
    }
  }
  if (!marketHint || marketHint === "HK") {
    const hkAlias = KNOWN_HK_ALIASES[trimmed];
    if (hkAlias) {
      return routeSymbol(hkAlias, "HK");
    }
  }
  if (!marketHint || marketHint === "CN") {
    const cnAlias = KNOWN_CN_ALIASES[trimmed];
    if (cnAlias) {
      return routeSymbol(cnAlias, "CN");
    }
  }

  const upper = trimmed.toUpperCase();

  // Explicit suffix rules
  if (upper.endsWith(".TW") || upper.endsWith(".TWO")) {
    const base = upper.replace(/\.(TW|TWO)$/, "");
    return {
      status: "resolved",
      input: rawSymbol,
      normalizedCode: base,
      market: "TW",
      yahooCandidates: [upper],
      reason: "依 .TW/.TWO 後綴路由至台股",
    };
  }

  if (upper.endsWith(".HK")) {
    const digits = upper.replace(/\.HK$/, "").padStart(4, "0");
    return {
      status: "resolved",
      input: rawSymbol,
      normalizedCode: `${digits}.HK`,
      market: "HK",
      yahooCandidates: [`${digits}.HK`],
      reason: "依 .HK 後綴路由至港股",
    };
  }

  if (upper.endsWith(".SH") || upper.endsWith(".SS") || upper.endsWith(".SZ")) {
    const base = upper.replace(/\.(SH|SS|SZ)$/, "");
    const yahooSuffix = upper.endsWith(".SZ") ? ".SZ" : ".SS";
    return {
      status: "resolved",
      input: rawSymbol,
      normalizedCode: base,
      market: "CN",
      yahooCandidates: [`${base}${yahooSuffix}`],
      reason: "依 .SH/.SS/.SZ 後綴路由至 A 股",
    };
  }

  // Explicit market hint overrides numeric ambiguity
  if (marketHint === "TW") {
    if (/^\d{4,6}[A-Z]?$/.test(upper)) {
      return {
        status: "resolved",
        input: rawSymbol,
        normalizedCode: upper,
        market: "TW",
        yahooCandidates: [`${upper}.TW`, `${upper}.TWO`],
        reason: "依指定市場路由至台股",
      };
    }
  }

  if (marketHint === "HK") {
    if (/^\d{1,5}$/.test(upper)) {
      const padded = upper.padStart(4, "0");
      return {
        status: "resolved",
        input: rawSymbol,
        normalizedCode: `${padded}.HK`,
        market: "HK",
        yahooCandidates: [`${padded}.HK`],
        reason: "依指定市場路由至港股",
      };
    }
  }

  if (marketHint === "CN") {
    if (/^\d{6}$/.test(upper)) {
      const suffix = upper.startsWith("6") ? ".SS" : ".SZ";
      return {
        status: "resolved",
        input: rawSymbol,
        normalizedCode: upper,
        market: "CN",
        yahooCandidates: [`${upper}${suffix}`],
        reason: "依指定市場路由至 A 股",
      };
    }
  }

  if (marketHint === "US") {
    if (/^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(upper)) {
      return {
        status: "resolved",
        input: rawSymbol,
        normalizedCode: upper,
        market: "US",
        yahooCandidates: [upper.replace(".", "-")],
        reason: "依指定市場路由至美股",
      };
    }
  }

  // Auto-routing without hint
  // 1. 6-digit A-share prefix (60/68/00/30)
  if (/^(60|68|00|30)\d{4}$/.test(upper)) {
    const suffix = upper.startsWith("60") || upper.startsWith("68") ? ".SS" : ".SZ";
    return {
      status: "resolved",
      input: rawSymbol,
      normalizedCode: upper,
      market: "CN",
      yahooCandidates: [`${upper}${suffix}`],
      reason: "6 位數字且為 60/68/00/30 開頭，路由至 A 股",
    };
  }

  // 2. 4-6 digit Taiwan stock/ETF code (e.g. 2330, 0050, 00878, 00919)
  // Per data-sources.md §1: without .HK suffix or HK context, 4-digit defaults to TW.
  if (/^\d{4,6}[A-Z]?$/.test(upper)) {
    return {
      status: "resolved",
      input: rawSymbol,
      normalizedCode: upper,
      market: "TW",
      yahooCandidates: [`${upper}.TW`, `${upper}.TWO`],
      reason: "4-6 位數字代碼且無 .HK 後綴，依規範預設路由至台股",
    };
  }

  // 3. 1-5 English letters (optional dot/hyphen class like BRK.B) -> US
  if (/^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(upper)) {
    return {
      status: "resolved",
      input: rawSymbol,
      normalizedCode: upper,
      market: "US",
      yahooCandidates: [upper.replace(".", "-")],
      reason: "1-5 位英文字母代碼，路由至美股",
    };
  }

  return {
    status: "ambiguous",
    input: rawSymbol,
    normalizedCode: trimmed,
    market: null,
    yahooCandidates: [],
    reason:
      "無法由代碼自動判定市場（依紅線規則不猜測代碼），請確認正確股票代碼與市場（TW/US/HK/CN）。",
  };
}
