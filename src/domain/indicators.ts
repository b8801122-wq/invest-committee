/**
 * TypeScript port of scripts/indicators.py (100% deterministic calculation, zero external deps).
 * Preserves identical formulas, population standard deviation (pstdev), rounding, and ascending date sorting.
 */

export interface OhlcvBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface IndicatorsInput {
  stock_code: string;
  market?: string;
  current_price?: number;
  data_source?: string;
  fetch_time?: string;
  historical: OhlcvBar[];
}

export interface PriceLevel {
  price: number;
  method: "前高前低" | "fibonacci";
  date?: string;
  ratio?: number;
  strength: "強" | "中" | "弱";
}

export interface GapInfo {
  date: string;
  yesterday_date: string;
  yesterday_high?: number;
  today_low?: number;
  yesterday_low?: number;
  today_high?: number;
  gap_size: number;
  gap_pct: number;
  price_range: [number, number];
  role: "支撐位" | "壓力位";
  gap_type: "普通缺口" | "突破缺口" | "持續缺口" | "竭盡缺口";
}

export interface IndicatorsResult {
  stock_code: string;
  market: string;
  current_price: number;
  analysis_time: string;
  data_source: string;
  data_days: number;
  technical_indicators: {
    ma: {
      ma5: number | null;
      ma10: number | null;
      ma20: number | null;
      ma60: number | null;
    };
    bias: Record<string, number | null>;
    macd: {
      signal: string | string[];
      description?: string;
      dif?: number;
      dea?: number;
      macd?: number;
    };
    rsi: {
      value: number | null;
      signal: string;
      description: string;
    };
    boll: {
      signal: string | string[];
      description?: string;
      upper?: number;
      middle?: number;
      lower?: number;
      bandwidth?: number | null;
      percent_b?: number | null;
    };
    kdj: {
      signal: string | string[];
      description?: string;
      k?: number;
      d?: number;
      j?: number;
    };
    atr: {
      atr: number | null;
      atr_pct: number | null;
    };
  };
  support_resistance: {
    support_levels: PriceLevel[];
    resistance_levels: PriceLevel[];
    recent_high?: number;
    recent_low?: number;
  };
  gap_analysis: {
    up_gaps: GapInfo[];
    down_gaps: GapInfo[];
    filled_up_gaps: GapInfo[];
    filled_down_gaps: GapInfo[];
    has_gaps: boolean;
    has_filled_gaps?: boolean;
    total_gaps_count?: number;
  };
  trend_analysis: {
    daily: {
      trend: string;
      description: string;
      strength?: string;
    };
    weekly: {
      trend: string;
      description: string;
      strength?: string;
    };
    resonance: {
      resonance: string;
      confidence: string;
      description: string;
    };
  };
  volume_analysis: {
    description: string;
    volume_ratio?: number;
    signal?: string;
    latest_volume?: number;
    amplitude_5_pct?: number | null;
  };
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function sum(values: number[]): number {
  let acc = 0;
  for (const v of values) acc += v;
  return acc;
}

function pstdev(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = sum(values) / values.length;
  let variance = 0;
  for (const v of values) {
    const diff = v - mean;
    variance += diff * diff;
  }
  return Math.sqrt(variance / values.length);
}

export function calculateMA(data: number[], period: number): Array<number | null> {
  if (data.length < period) {
    return Array(data.length).fill(null);
  }
  const ma: Array<number | null> = [];
  for (let i = 0; i < data.length; i++) {
    if (i < period - 1) {
      ma.push(null);
    } else {
      ma.push(sum(data.slice(i - period + 1, i + 1)) / period);
    }
  }
  return ma;
}

export function calculateEMA(data: number[], period: number): Array<number | null> {
  if (data.length < period) {
    return Array(data.length).fill(null);
  }
  const multiplier = 2 / (period + 1);
  const emaData: number[] = [];
  const sma = sum(data.slice(0, period)) / period;
  emaData.push(sma);
  for (let i = 1; i < data.length; i++) {
    if (i < period) {
      emaData.push(sum(data.slice(0, i + 1)) / (i + 1));
    } else {
      const prev = emaData[emaData.length - 1]!;
      emaData.push((data[i]! - prev) * multiplier + prev);
    }
  }
  return emaData;
}

export function calculateMACD(
  closePrices: number[],
  fast = 12,
  slow = 26,
  signal = 9,
): {
  dif: Array<number | null>;
  dea: Array<number | null>;
  macd: Array<number | null>;
} {
  if (closePrices.length < slow) {
    return {
      dif: Array(closePrices.length).fill(null),
      dea: Array(closePrices.length).fill(null),
      macd: Array(closePrices.length).fill(null),
    };
  }
  const emaFast = calculateEMA(closePrices, fast);
  const emaSlow = calculateEMA(closePrices, slow);
  const dif: Array<number | null> = [];
  for (let i = 0; i < closePrices.length; i++) {
    const f = emaFast[i];
    const s = emaSlow[i];
    dif.push(f != null && s != null ? f - s : null);
  }
  const difValid = dif.map((d) => (d != null ? d : 0));
  const dea = calculateEMA(difValid, signal);
  const macd: Array<number | null> = [];
  for (let i = 0; i < closePrices.length; i++) {
    const d = dif[i];
    const e = dea[i];
    macd.push(d != null && e != null ? (d - e) * 2 : null);
  }
  return { dif, dea, macd };
}

export function calculateRSI(closePrices: number[], period = 14): Array<number | null> {
  if (closePrices.length < period + 1) {
    return Array(closePrices.length).fill(null);
  }
  const deltas: number[] = [];
  for (let i = 1; i < closePrices.length; i++) {
    deltas.push(closePrices[i]! - closePrices[i - 1]!);
  }
  const rsi: Array<number | null> = Array(closePrices.length).fill(null);
  for (let i = period; i < deltas.length; i++) {
    const slice = deltas.slice(i - period + 1, i + 1);
    const avgGain = sum(slice.map((d) => (d > 0 ? d : 0))) / period;
    const avgLoss = sum(slice.map((d) => (d < 0 ? -d : 0))) / period;
    if (avgLoss === 0) {
      rsi[i + 1] = 100;
    } else {
      const rs = avgGain / avgLoss;
      rsi[i + 1] = 100 - 100 / (1 + rs);
    }
  }
  return rsi;
}

export function calculateBOLL(
  closePrices: number[],
  period = 20,
  numStd = 2,
): {
  upper: Array<number | null>;
  middle: Array<number | null>;
  lower: Array<number | null>;
  bandwidth: Array<number | null>;
  percent_b: Array<number | null>;
} {
  if (closePrices.length < period) {
    return {
      upper: Array(closePrices.length).fill(null),
      middle: Array(closePrices.length).fill(null),
      lower: Array(closePrices.length).fill(null),
      bandwidth: Array(closePrices.length).fill(null),
      percent_b: Array(closePrices.length).fill(null),
    };
  }
  const upper: Array<number | null> = [];
  const middle: Array<number | null> = [];
  const lower: Array<number | null> = [];
  const bandwidth: Array<number | null> = [];
  const percent_b: Array<number | null> = [];

  for (let i = 0; i < closePrices.length; i++) {
    if (i < period - 1) {
      upper.push(null);
      middle.push(null);
      lower.push(null);
      bandwidth.push(null);
      percent_b.push(null);
    } else {
      const window = closePrices.slice(i - period + 1, i + 1);
      const sma = sum(window) / period;
      const std = pstdev(window);
      const u = sma + numStd * std;
      const l = sma - numStd * std;
      upper.push(roundTo(u, 4));
      middle.push(roundTo(sma, 4));
      lower.push(roundTo(l, 4));
      const bw = sma > 0 ? ((u - l) / sma) * 100 : 0;
      bandwidth.push(roundTo(bw, 2));
      const pb = u - l > 0 ? (closePrices[i]! - l) / (u - l) : 0.5;
      percent_b.push(roundTo(pb, 4));
    }
  }
  return { upper, middle, lower, bandwidth, percent_b };
}

export function calculateKDJ(
  highPrices: number[],
  lowPrices: number[],
  closePrices: number[],
  n = 9,
  m1 = 3,
  m2 = 3,
): {
  k: Array<number | null>;
  d: Array<number | null>;
  j: Array<number | null>;
} {
  const length = closePrices.length;
  if (length < n) {
    return {
      k: Array(length).fill(null),
      d: Array(length).fill(null),
      j: Array(length).fill(null),
    };
  }
  const rsv: Array<number | null> = [];
  for (let i = 0; i < length; i++) {
    if (i < n - 1) {
      rsv.push(null);
    } else {
      const windowHigh = Math.max(...highPrices.slice(i - n + 1, i + 1));
      const windowLow = Math.min(...lowPrices.slice(i - n + 1, i + 1));
      if (windowHigh === windowLow) {
        rsv.push(50.0);
      } else {
        rsv.push(((closePrices[i]! - windowLow) / (windowHigh - windowLow)) * 100);
      }
    }
  }

  let kVal = 50.0;
  let dVal = 50.0;
  const kVals: Array<number | null> = [];
  const dVals: Array<number | null> = [];
  const jVals: Array<number | null> = [];

  for (let i = 0; i < length; i++) {
    const r = rsv[i];
    if (r == null) {
      kVals.push(null);
      dVals.push(null);
      jVals.push(null);
    } else {
      kVal = ((m1 - 1) / m1) * kVal + (1 / m1) * r;
      dVal = ((m2 - 1) / m2) * dVal + (1 / m2) * kVal;
      const jVal = 3 * kVal - 2 * dVal;
      kVals.push(roundTo(kVal, 2));
      dVals.push(roundTo(dVal, 2));
      jVals.push(roundTo(jVal, 2));
    }
  }
  return { k: kVals, d: dVals, j: jVals };
}

export function calculateATR(
  highPrices: number[],
  lowPrices: number[],
  closePrices: number[],
  period = 14,
): {
  atr: Array<number | null>;
  atr_pct: Array<number | null>;
} {
  if (closePrices.length < period + 1) {
    return {
      atr: Array(closePrices.length).fill(null),
      atr_pct: Array(closePrices.length).fill(null),
    };
  }
  const trueRanges: number[] = [highPrices[0]! - lowPrices[0]!];
  for (let i = 1; i < closePrices.length; i++) {
    const tr = Math.max(
      highPrices[i]! - lowPrices[i]!,
      Math.abs(highPrices[i]! - closePrices[i - 1]!),
      Math.abs(lowPrices[i]! - closePrices[i - 1]!),
    );
    trueRanges.push(tr);
  }

  const atrVals: Array<number | null> = Array(closePrices.length).fill(null);
  const atrPct: Array<number | null> = Array(closePrices.length).fill(null);
  for (let i = period; i < closePrices.length; i++) {
    const atrVal = sum(trueRanges.slice(i - period + 1, i + 1)) / period;
    atrVals[i] = roundTo(atrVal, 4);
    if (closePrices[i]! > 0) {
      atrPct[i] = roundTo((atrVal / closePrices[i]!) * 100, 2);
    }
  }
  return { atr: atrVals, atr_pct: atrPct };
}

export function calculateBias(
  closePrices: number[],
  periods: number[] = [5, 10, 20, 60, 120, 250],
): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  if (closePrices.length === 0) {
    for (const n of periods) out[`bias_${n}`] = null;
    return out;
  }
  const close = closePrices[closePrices.length - 1]!;
  for (const n of periods) {
    if (closePrices.length < n) {
      out[`bias_${n}`] = null;
      continue;
    }
    const maN = sum(closePrices.slice(-n)) / n;
    out[`bias_${n}`] = maN ? roundTo(((close - maN) / maN) * 100, 2) : null;
  }
  return out;
}

function calculateFibonacciSupportResistance(
  highPrice: number,
  lowPrice: number,
  currentPrice: number,
): [Array<Omit<PriceLevel, "strength">>, Array<Omit<PriceLevel, "strength">>] {
  const diff = highPrice - lowPrice;
  const levels = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1.0];
  const supports: Array<Omit<PriceLevel, "strength">> = [];
  const resistances: Array<Omit<PriceLevel, "strength">> = [];

  for (const ratio of levels) {
    const price = roundTo(highPrice - diff * ratio, 2);
    if (price < currentPrice) {
      supports.push({ price, method: "fibonacci", ratio });
    } else if (price > currentPrice) {
      resistances.push({ price, method: "fibonacci", ratio });
    }
  }
  supports.sort((a, b) => b.price - a.price);
  resistances.sort((a, b) => a.price - b.price);
  return [supports.slice(0, 3), resistances.slice(0, 3)];
}

export function calculateSupportResistance(
  historicalData: OhlcvBar[],
  currentPrice: number,
): {
  support_levels: PriceLevel[];
  resistance_levels: PriceLevel[];
  recent_high?: number;
  recent_low?: number;
} {
  if (historicalData.length === 0) {
    return { support_levels: [], resistance_levels: [] };
  }

  const lows = historicalData.map((d) => d.low);
  const highs = historicalData.map((d) => d.high);
  const recentHigh = Math.max(...(highs.length >= 20 ? highs.slice(-20) : highs));
  const recentLow = Math.min(...(lows.length >= 20 ? lows.slice(-20) : lows));

  const pivotSupports: Array<Omit<PriceLevel, "strength">> = [];
  for (let i = 2; i < lows.length - 2; i++) {
    const v = lows[i]!;
    if (v < lows[i - 1]! && v < lows[i - 2]! && v < lows[i + 1]! && v < lows[i + 2]!) {
      if (v < currentPrice) {
        pivotSupports.push({
          price: roundTo(v, 2),
          date: historicalData[i]!.date,
          method: "前高前低",
        });
      }
    }
  }

  const pivotResistances: Array<Omit<PriceLevel, "strength">> = [];
  for (let i = 2; i < highs.length - 2; i++) {
    const v = highs[i]!;
    if (v > highs[i - 1]! && v > highs[i - 2]! && v > highs[i + 1]! && v > highs[i + 2]!) {
      if (v > currentPrice) {
        pivotResistances.push({
          price: roundTo(v, 2),
          date: historicalData[i]!.date,
          method: "前高前低",
        });
      }
    }
  }

  pivotSupports.sort((a, b) => Math.abs(a.price - currentPrice) - Math.abs(b.price - currentPrice));
  pivotResistances.sort(
    (a, b) => Math.abs(a.price - currentPrice) - Math.abs(b.price - currentPrice),
  );

  const [fibSupports, fibResistances] = calculateFibonacciSupportResistance(
    recentHigh,
    recentLow,
    currentPrice,
  );

  const annotateStrength = (
    items: Array<Omit<PriceLevel, "strength">>,
    isSupport: boolean,
  ): PriceLevel[] =>
    items.map((item) => {
      const distPct = isSupport
        ? ((currentPrice - item.price) / currentPrice) * 100
        : ((item.price - currentPrice) / currentPrice) * 100;
      const strength: "強" | "中" | "弱" = distPct < 2 ? "強" : distPct < 5 ? "中" : "弱";
      return { ...item, strength };
    });

  const allSupports = annotateStrength([...pivotSupports.slice(0, 2), ...fibSupports.slice(0, 2)], true);
  const allResistances = annotateStrength(
    [...pivotResistances.slice(0, 2), ...fibResistances.slice(0, 2)],
    false,
  );

  return {
    support_levels: allSupports.slice(0, 4),
    resistance_levels: allResistances.slice(0, 4),
    recent_high: roundTo(recentHigh, 2),
    recent_low: roundTo(recentLow, 2),
  };
}

function classifyGap(
  gapInfo: Pick<GapInfo, "gap_pct" | "role">,
  historicalData: OhlcvBar[],
  gapIndex: number,
): GapInfo["gap_type"] {
  const gapPct = gapInfo.gap_pct;
  const isUp = gapInfo.role === "支撐位";
  const beforeGap = historicalData.slice(Math.max(0, gapIndex - 10), gapIndex);
  const afterGap = historicalData.slice(gapIndex, Math.min(gapIndex + 6, historicalData.length));

  if (beforeGap.length === 0 || afterGap.length === 0) {
    return "普通缺口";
  }

  const beforeHigh = Math.max(...beforeGap.map((d) => d.high));
  const beforeLow = Math.min(...beforeGap.map((d) => d.low));
  const beforeRange = beforeLow > 0 ? ((beforeHigh - beforeLow) / beforeLow) * 100 : 0;

  if (beforeRange < 10 && gapPct > 2) {
    return "突破缺口";
  }

  if (beforeGap.length >= 5) {
    const firstClose = beforeGap[0]!.close;
    const lastClose = beforeGap[beforeGap.length - 1]!.close;
    const trendUp = lastClose > firstClose;
    const trendDown = lastClose < firstClose;
    if (((isUp && trendUp) || (!isUp && trendDown)) && gapPct > 1) {
      return "持續缺口";
    }
  }

  if (afterGap.length >= 3) {
    const firstAfter = afterGap[0]!.close;
    const lastAfter = afterGap[afterGap.length - 1]!.close;
    if (isUp && lastAfter < firstAfter) return "竭盡缺口";
    if (!isUp && lastAfter > firstAfter) return "竭盡缺口";
  }

  return "普通缺口";
}

export function detectGaps(
  historicalData: OhlcvBar[],
  currentPrice: number,
): IndicatorsResult["gap_analysis"] {
  if (historicalData.length < 2) {
    return {
      up_gaps: [],
      down_gaps: [],
      filled_up_gaps: [],
      filled_down_gaps: [],
      has_gaps: false,
    };
  }

  const upGaps: GapInfo[] = [];
  const downGaps: GapInfo[] = [];
  const filledUpGaps: GapInfo[] = [];
  const filledDownGaps: GapInfo[] = [];

  for (let i = 1; i < historicalData.length; i++) {
    const today = historicalData[i]!;
    const yesterday = historicalData[i - 1]!;

    if (today.low > yesterday.high) {
      const gapSize = today.low - yesterday.high;
      const gapPct = (gapSize / yesterday.high) * 100;
      const base = {
        date: today.date,
        yesterday_date: yesterday.date,
        yesterday_high: roundTo(yesterday.high, 2),
        today_low: roundTo(today.low, 2),
        gap_size: roundTo(gapSize, 2),
        gap_pct: roundTo(gapPct, 2),
        price_range: [roundTo(yesterday.high, 2), roundTo(today.low, 2)] as [number, number],
        role: "支撐位" as const,
      };
      const gapInfo: GapInfo = {
        ...base,
        gap_type: classifyGap(base, historicalData, i),
      };
      if (today.low < currentPrice) {
        upGaps.push(gapInfo);
      } else {
        filledUpGaps.push(gapInfo);
      }
    } else if (today.high < yesterday.low) {
      const gapSize = yesterday.low - today.high;
      const gapPct = (gapSize / yesterday.low) * 100;
      const base = {
        date: today.date,
        yesterday_date: yesterday.date,
        yesterday_low: roundTo(yesterday.low, 2),
        today_high: roundTo(today.high, 2),
        gap_size: roundTo(gapSize, 2),
        gap_pct: roundTo(gapPct, 2),
        price_range: [roundTo(today.high, 2), roundTo(yesterday.low, 2)] as [number, number],
        role: "壓力位" as const,
      };
      const gapInfo: GapInfo = {
        ...base,
        gap_type: classifyGap(base, historicalData, i),
      };
      if (today.high > currentPrice) {
        downGaps.push(gapInfo);
      } else {
        filledDownGaps.push(gapInfo);
      }
    }
  }

  return {
    up_gaps: upGaps,
    down_gaps: downGaps,
    filled_up_gaps: filledUpGaps,
    filled_down_gaps: filledDownGaps,
    has_gaps: upGaps.length > 0 || downGaps.length > 0,
    has_filled_gaps: filledUpGaps.length > 0 || filledDownGaps.length > 0,
    total_gaps_count: upGaps.length + downGaps.length + filledUpGaps.length + filledDownGaps.length,
  };
}

export function analyzeWeeklyTrend(
  historicalData: OhlcvBar[],
): IndicatorsResult["trend_analysis"]["weekly"] {
  if (historicalData.length < 20) {
    return { trend: "資料不足", description: "日線資料不足20天，無法合成週線" };
  }

  const weeklyCloses: number[] = [];
  for (let i = 0; i < historicalData.length - 4; i += 5) {
    const week = historicalData.slice(i, i + 5);
    weeklyCloses.push(week[week.length - 1]!.close);
  }

  if (weeklyCloses.length < 5) {
    return { trend: "資料不足", description: "週線資料不足，無法判斷週線趨勢" };
  }

  const wMa5 = calculateMA(weeklyCloses, 5);
  const ma5Val = wMa5[wMa5.length - 1];
  if (ma5Val == null) {
    return { trend: "震盪", description: "週線趨勢不明確" };
  }

  const current = weeklyCloses[weeklyCloses.length - 1]!;
  const prev3 = weeklyCloses[weeklyCloses.length - 3]!;
  if (current > ma5Val && current > prev3) {
    return {
      trend: "週線向上",
      description: `週線收盤價(${current.toFixed(2)})在週線MA5(${ma5Val.toFixed(2)})上方，週線趨勢向上`,
      strength: "強",
    };
  }
  if (current < ma5Val && current < prev3) {
    return {
      trend: "週線向下",
      description: `週線收盤價(${current.toFixed(2)})在週線MA5(${ma5Val.toFixed(2)})下方，週線趨勢向下`,
      strength: "強",
    };
  }
  return {
    trend: "週線震盪",
    description: "週線趨勢不明，處於整理狀態",
    strength: "中",
  };
}

function analyzeMATrend(
  ma5: Array<number | null>,
  ma10: Array<number | null>,
  ma20: Array<number | null>,
  ma60: Array<number | null>,
): IndicatorsResult["trend_analysis"]["daily"] {
  const v5 = ma5[ma5.length - 1];
  const v10 = ma10[ma10.length - 1];
  const v20 = ma20[ma20.length - 1];
  const v60 = ma60[ma60.length - 1];

  if (v5 == null || v10 == null || v20 == null || v60 == null) {
    return { trend: "資料不足", description: "資料不足，無法判斷趨勢" };
  }
  if (v5 > v10 && v10 > v20 && v20 > v60) {
    return { trend: "多頭排列", description: "MA5 > MA10 > MA20 > MA60，趨勢向上", strength: "強" };
  }
  if (v5 < v10 && v10 < v20 && v20 < v60) {
    return { trend: "空頭排列", description: "MA5 < MA10 < MA20 < MA60，趨勢向下", strength: "強" };
  }
  if (v5 > v10 && v10 > v20) {
    return { trend: "短期向上", description: "短期均線向上，中長期趨勢待確認", strength: "中" };
  }
  if (v5 < v10 && v10 < v20) {
    return { trend: "短期向下", description: "短期均線向下，中長期趨勢待確認", strength: "中" };
  }
  return { trend: "震盪", description: "均線排列不明確，市場處於震盪狀態", strength: "弱" };
}

function analyzeMACDSignal(macdData: ReturnType<typeof calculateMACD>) {
  const { dif, dea, macd } = macdData;
  const last = dif.length - 1;
  if (last < 0 || dif[last] == null || dea[last] == null || macd[last] == null) {
    return { signal: "資料不足", description: "資料不足" };
  }
  const signals: string[] = [];
  if (last >= 1 && dif[last - 1] != null && dea[last - 1] != null) {
    if (dif[last - 1]! <= dea[last - 1]! && dif[last]! > dea[last]!) signals.push("金叉");
    if (dif[last - 1]! >= dea[last - 1]! && dif[last]! < dea[last]!) signals.push("死叉");
  }
  const mCurr = macd[last]!;
  const mPrev = last >= 1 ? macd[last - 1] : null;
  if (mCurr > 0 && mPrev != null && mPrev > 0) {
    if (mCurr > mPrev) signals.push("紅柱放大");
    else if (mCurr < mPrev) signals.push("紅柱縮小");
  } else if (mCurr < 0 && mPrev != null && mPrev < 0) {
    if (mCurr < mPrev) signals.push("綠柱放大");
    else if (mCurr > mPrev) signals.push("綠柱縮小");
  }
  if (signals.length === 0) signals.push("無明顯訊號");
  return {
    signal: signals,
    dif: roundTo(dif[last]!, 4),
    dea: roundTo(dea[last]!, 4),
    macd: roundTo(mCurr, 4),
  };
}

function analyzeRSISignal(rsiData: Array<number | null>) {
  const latest = rsiData[rsiData.length - 1];
  if (latest == null) {
    return { signal: "資料不足", value: null, description: "資料不足" };
  }
  const val = roundTo(latest, 2);
  if (latest >= 80) return { value: val, signal: "嚴重超買", description: `RSI=${latest.toFixed(2)}，嚴重超買區域` };
  if (latest >= 70) return { value: val, signal: "超買", description: `RSI=${latest.toFixed(2)}，超買區域` };
  if (latest <= 20) return { value: val, signal: "嚴重超賣", description: `RSI=${latest.toFixed(2)}，嚴重超賣區域` };
  if (latest <= 30) return { value: val, signal: "超賣", description: `RSI=${latest.toFixed(2)}，超賣區域` };
  return { value: val, signal: "正常", description: `RSI=${latest.toFixed(2)}，正常區間` };
}

function analyzeBOLLSignal(bollData: ReturnType<typeof calculateBOLL>, currentPrice: number) {
  const last = bollData.upper.length - 1;
  if (last < 0 || bollData.upper[last] == null || bollData.middle[last] == null || bollData.lower[last] == null) {
    return { signal: "資料不足", description: "資料不足" };
  }
  const upper = bollData.upper[last]!;
  const middle = bollData.middle[last]!;
  const lower = bollData.lower[last]!;
  const bw = bollData.bandwidth[last] ?? null;
  const pb = bollData.percent_b[last] ?? null;

  const signals: string[] = [];
  if (currentPrice >= upper) signals.push("觸及上軌，短期偏強但注意回調");
  else if (currentPrice <= lower) signals.push("觸及下軌，短期偏弱但注意反彈");
  else if (currentPrice > middle) signals.push("運行在中軌上方，偏強");
  else signals.push("運行在中軌下方，偏弱");

  if (bw != null) {
    if (bw > 20) signals.push("帶寬較大，波動劇烈");
    else if (bw < 5) signals.push("帶寬收窄，可能變盤");
  }

  return {
    signal: signals,
    upper: roundTo(upper, 2),
    middle: roundTo(middle, 2),
    lower: roundTo(lower, 2),
    bandwidth: bw,
    percent_b: pb != null ? roundTo(pb, 4) : null,
  };
}

function analyzeKDJSignal(kdjData: ReturnType<typeof calculateKDJ>) {
  const { k, d, j } = kdjData;
  const last = k.length - 1;
  if (last < 0 || k[last] == null || d[last] == null || j[last] == null) {
    return { signal: "資料不足", description: "資料不足" };
  }
  const signals: string[] = [];
  if (last >= 1 && k[last - 1] != null && d[last - 1] != null) {
    if (k[last - 1]! <= d[last - 1]! && k[last]! > d[last]!) signals.push("金叉");
    if (k[last - 1]! >= d[last - 1]! && k[last]! < d[last]!) signals.push("死叉");
  }
  if (j[last]! > 100) signals.push("J值超買（>100）");
  else if (j[last]! < 0) signals.push("J值超賣（<0）");
  else if (k[last]! > 80 && d[last]! > 80) signals.push("KD超買區域");
  else if (k[last]! < 20 && d[last]! < 20) signals.push("KD超賣區域");
  if (signals.length === 0) signals.push("無明顯訊號");
  return { signal: signals, k: k[last]!, d: d[last]!, j: j[last]! };
}

export function calculateAmplitude(
  historicalData: OhlcvBar[],
  period = 5,
): { amplitude_pct: number | null } {
  if (historicalData.length < period + 1) {
    return { amplitude_pct: null };
  }
  const amps: number[] = [];
  for (let i = historicalData.length - period; i < historicalData.length; i++) {
    const prevClose = historicalData[i - 1]!.close;
    if (prevClose) {
      const hi = historicalData[i]!.high;
      const lo = historicalData[i]!.low;
      amps.push(((hi - lo) / prevClose) * 100);
    }
  }
  if (amps.length === 0) return { amplitude_pct: null };
  return { amplitude_pct: roundTo(sum(amps) / amps.length, 2) };
}

function analyzeVolume(historicalData: OhlcvBar[]): IndicatorsResult["volume_analysis"] {
  if (historicalData.length < 5) {
    return { description: "資料不足" };
  }
  const volumes = historicalData.map((d) => d.volume);
  const recent = volumes.slice(-5);
  const avgVolume = sum(recent) / recent.length;
  const latestVolume = volumes[volumes.length - 1]!;
  const volumeRatio = avgVolume > 0 ? latestVolume / avgVolume : 0;

  let signal = "正常";
  let desc = "成交量正常";
  if (volumeRatio >= 2) {
    signal = "放量";
    desc = "成交量顯著放大";
  } else if (volumeRatio >= 1.5) {
    signal = "溫和放量";
    desc = "成交量適度放大";
  } else if (volumeRatio <= 0.5) {
    signal = "縮量";
    desc = "成交量顯著萎縮";
  }

  return {
    description: desc,
    volume_ratio: roundTo(volumeRatio, 2),
    signal,
    latest_volume: latestVolume,
    amplitude_5_pct: calculateAmplitude(historicalData, 5).amplitude_pct,
  };
}

function multiPeriodResonance(
  dailyTrend: IndicatorsResult["trend_analysis"]["daily"],
  weeklyTrend: IndicatorsResult["trend_analysis"]["weekly"],
): IndicatorsResult["trend_analysis"]["resonance"] {
  const dailyBull = dailyTrend.trend === "多頭排列" || dailyTrend.trend === "短期向上";
  const dailyBear = dailyTrend.trend === "空頭排列" || dailyTrend.trend === "短期向下";
  const weeklyBull = weeklyTrend.trend === "週線向上";
  const weeklyBear = weeklyTrend.trend === "週線向下";

  if (dailyBull && weeklyBull) {
    return {
      resonance: "多週期共振看多",
      confidence: "高",
      description: "日線和週線趨勢同時向上，多頭訊號可信度較高",
    };
  }
  if (dailyBear && weeklyBear) {
    return {
      resonance: "多週期共振看空",
      confidence: "高",
      description: "日線和週線趨勢同時向下，空頭訊號可信度較高",
    };
  }
  if (dailyBull && weeklyBear) {
    return {
      resonance: "週期矛盾（日多週空）",
      confidence: "中",
      description: "日線向上但週線向下，短期反彈可能在週線壓力位受阻",
    };
  }
  if (dailyBear && weeklyBull) {
    return {
      resonance: "週期矛盾（日空週多）",
      confidence: "中",
      description: "日線向下但週線向上，回調可能在週線支撐位獲得支撐",
    };
  }
  return {
    resonance: "無明顯共振",
    confidence: "低",
    description: "多週期訊號不一致，趨勢不明確",
  };
}

export function performTechnicalAnalysis(input: IndicatorsInput): IndicatorsResult {
  if (!input.historical || input.historical.length === 0) {
    throw new Error("沒有歷史 K 線資料，無法計算技術指標");
  }

  // Sort ascending by date (does not mutate caller array)
  const historicalData = [...input.historical].sort((a, b) => a.date.localeCompare(b.date));
  const closePrices = historicalData.map((d) => d.close);
  const highPrices = historicalData.map((d) => d.high);
  const lowPrices = historicalData.map((d) => d.low);
  const currentPrice = input.current_price ?? closePrices[closePrices.length - 1]!;

  const ma5 = calculateMA(closePrices, 5);
  const ma10 = calculateMA(closePrices, 10);
  const ma20 = calculateMA(closePrices, 20);
  const ma60 = calculateMA(closePrices, 60);
  const macdData = calculateMACD(closePrices);
  const rsiData = calculateRSI(closePrices);
  const bollData = calculateBOLL(closePrices);
  const kdjData = calculateKDJ(highPrices, lowPrices, closePrices);
  const atrData = calculateATR(highPrices, lowPrices, closePrices);
  const bias = calculateBias(closePrices);

  const supportResistance = calculateSupportResistance(historicalData, currentPrice);
  const gapAnalysis = detectGaps(historicalData, currentPrice);
  const maTrend = analyzeMATrend(ma5, ma10, ma20, ma60);
  const weeklyTrend = analyzeWeeklyTrend(historicalData);
  const resonance = multiPeriodResonance(maTrend, weeklyTrend);
  const macdSignal = analyzeMACDSignal(macdData);
  const rsiSignal = analyzeRSISignal(rsiData);
  const bollSignal = analyzeBOLLSignal(bollData, currentPrice);
  const kdjSignal = analyzeKDJSignal(kdjData);
  const volumeAnalysis = analyzeVolume(historicalData);

  const lastIdx = closePrices.length - 1;

  return {
    stock_code: input.stock_code,
    market: input.market ?? "",
    current_price: roundTo(currentPrice, 4),
    analysis_time: input.fetch_time ?? historicalData[lastIdx]!.date,
    data_source: input.data_source ?? "",
    data_days: historicalData.length,
    technical_indicators: {
      ma: {
        ma5: ma5[lastIdx] != null ? roundTo(ma5[lastIdx]!, 2) : null,
        ma10: ma10[lastIdx] != null ? roundTo(ma10[lastIdx]!, 2) : null,
        ma20: ma20[lastIdx] != null ? roundTo(ma20[lastIdx]!, 2) : null,
        ma60: ma60[lastIdx] != null ? roundTo(ma60[lastIdx]!, 2) : null,
      },
      bias,
      macd: macdSignal,
      rsi: rsiSignal,
      boll: bollSignal,
      kdj: kdjSignal,
      atr: {
        atr: atrData.atr[lastIdx] ?? null,
        atr_pct: atrData.atr_pct[lastIdx] ?? null,
      },
    },
    support_resistance: supportResistance,
    gap_analysis: gapAnalysis,
    trend_analysis: {
      daily: maTrend,
      weekly: weeklyTrend,
      resonance,
    },
    volume_analysis: volumeAnalysis,
  };
}
