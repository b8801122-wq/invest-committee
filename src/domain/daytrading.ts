/**
 * §8 Taiwan Stock Day-Trading Pipeline (Daily-K based)
 * Strictly follows references/stage-daytrading.md.
 */

import type { IndicatorsResult } from "./indicators.js";
import type { TwRealtimeQuote } from "./tw-realtime.js";

export interface DayTradingGateStatus {
  is_eligible_day_trading: boolean | null; // null = 未獲取
  is_suspended_day_trading: boolean | null;
  is_disposal_stock: boolean | null;
  is_notice_stock: boolean | null;
  source_note: string;
}

export interface DayTradingInput {
  stock_code: string;
  indicators: IndicatorsResult;
  gate: DayTradingGateStatus;
  realtime_quote?: TwRealtimeQuote | null;
  daily_turnover_twd?: number | null;
  total_capital_twd?: number;
  max_single_position_pct?: number;
  existing_holding_value_twd?: number;
}

export interface DayTradingPlaybook {
  bull_scenario: {
    trigger: string;
    target: string;
    intraday_stop_loss: string;
  };
  bear_scenario: {
    trigger: string;
    target: string;
    intraday_stop_loss: string;
  };
}

export interface DayTradingResult {
  stock_code: string;
  market: "TW";
  gate_status: "passed" | "blocked" | "unknown";
  gate_warning: string | null;
  suitability: "可做" | "觀望" | "不可當沖";
  suitability_reasons: string[];
  volatility_liquidity: {
    current_price: number;
    atr: number | null;
    atr_pct: number | null;
    amplitude_5_pct: number | null;
    volume_ratio: number | null;
    daily_turnover_twd: number | null;
  };
  intraday_realtime: {
    price: number | null;
    time_taipei: string | null;
    open: number | null;
    high: number | null;
    low: number | null;
    best_bid: number | null;
    best_ask: number | null;
    bid_ask_spread_pct: number | null;
    spread_warning: string | null;
    limit_up: number | null;
    limit_down: number | null;
  } | null;
  battlefield_zone: {
    low: number | null;
    high: number | null;
    basis: string;
  };
  intraday_risk: {
    max_stop_distance_twd: number | null;
    max_stop_distance_pct: number | null;
    recommended_daily_loss_cap_twd: number | null;
    concentration_warning: string | null;
  };
  playbook: DayTradingPlaybook | null;
  summary_lines: [string, string, string];
  capability_boundary: string;
  disclaimer: string;
}

const CAPABILITY_BOUNDARY =
  "本報告決戰帶與停損係基於日K＋公開日報推導，盤中即時成交價與最佳買賣一檔取自 TWSE MIS 快照（不含逐筆成交、內外盤比與券商分點等 tick 級資訊）。技術指標由程式實算。";
const DAYTRADING_DISCLAIMER =
  "市場有風險，當沖尤甚。做劇本、不做信仰；僅供研究參考，非投資建議，下單與盈虧自負。";

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function analyzeTwDayTrading(input: DayTradingInput): DayTradingResult {
  const { indicators, gate, realtime_quote: rt } = input;
  const currentPrice = indicators.current_price;
  const atr = indicators.technical_indicators.atr.atr;
  const atrPct = indicators.technical_indicators.atr.atr_pct;
  const amp5 = indicators.volume_analysis.amplitude_5_pct ?? null;
  const volRatio = indicators.volume_analysis.volume_ratio ?? null;

  const intradayRealtime: DayTradingResult["intraday_realtime"] =
    rt && (rt.price != null || rt.best_bid != null || rt.best_ask != null)
      ? {
          price: rt.price,
          time_taipei: rt.time_taipei,
          open: rt.open,
          high: rt.high,
          low: rt.low,
          best_bid: rt.best_bid,
          best_ask: rt.best_ask,
          bid_ask_spread_pct: rt.bid_ask_spread_pct,
          spread_warning: rt.spread_warning,
          limit_up: rt.limit_up,
          limit_down: rt.limit_down,
        }
      : null;

  // §1 Gate evaluation
  const blocked =
    gate.is_disposal_stock === true ||
    gate.is_suspended_day_trading === true ||
    gate.is_eligible_day_trading === false;

  const unknown =
    !blocked &&
    gate.is_eligible_day_trading === null &&
    gate.is_disposal_stock === null &&
    gate.is_suspended_day_trading === null;

  const gateStatus: DayTradingResult["gate_status"] = blocked
    ? "blocked"
    : unknown
      ? "unknown"
      : "passed";

  let gateWarning: string | null = null;
  if (gateStatus === "blocked") {
    const reasons: string[] = [];
    if (gate.is_disposal_stock) reasons.push("目前為處置股");
    if (gate.is_suspended_day_trading) reasons.push("有暫停現股當沖預告");
    if (gate.is_eligible_day_trading === false) reasons.push("不在可現股當沖名單");
    gateWarning = `🔴 本標的目前不可（或受限）當沖（${reasons.join("、")}）；僅提供技術觀察，不生成進出場劇本。`;
  } else if (gateStatus === "unknown") {
    gateWarning = "⚠️ 當沖適性名單未獲取，下單前請務必向券商確認是否可現股當沖與非處置狀態。";
  } else if (gate.is_notice_stock) {
    gateWarning = "⚠️ 本標的目前列為注意股，波動與處置風險升高，嚴控日內停損。";
  }

  // §2 Battlefield Zone (決戰帶)
  const strongSupport =
    indicators.support_resistance.support_levels.find((s) => s.strength === "強") ??
    indicators.support_resistance.support_levels[0];
  const strongResistance =
    indicators.support_resistance.resistance_levels.find((r) => r.strength === "強") ??
    indicators.support_resistance.resistance_levels[0];

  const nearestGap =
    indicators.gap_analysis.up_gaps[indicators.gap_analysis.up_gaps.length - 1] ??
    indicators.gap_analysis.down_gaps[0];

  let bfLow: number | null = null;
  let bfHigh: number | null = null;
  let bfBasis = "依最近強支撐／強壓力與缺口邊界界定決戰帶";

  if (nearestGap && strongResistance && strongSupport) {
    const gapLow = nearestGap.price_range[0];
    const gapHigh = nearestGap.price_range[1];
    bfLow = round2(Math.min(strongSupport.price, gapLow));
    bfHigh = round2(Math.max(strongResistance.price, gapHigh));
    bfBasis = `結合未回補缺口 [${gapLow}–${gapHigh}] 與最近關鍵支撐/壓力`;
  } else if (strongSupport && strongResistance) {
    bfLow = round2(strongSupport.price);
    bfHigh = round2(strongResistance.price);
    bfBasis = `最近支撐 ${bfLow}（${strongSupport.strength}）至最近壓力 ${bfHigh}（${strongResistance.strength}）`;
  } else if (atr != null && atr > 0) {
    bfLow = round2(currentPrice - 0.5 * atr);
    bfHigh = round2(currentPrice + 0.5 * atr);
    bfBasis = "缺明顯前高前低，暫以現價 ±0.5×ATR 界定短線多空分界帶";
  }

  // §3 Intraday stop-loss ≤ 0.5 × ATR
  const maxStopDist = atr != null && atr > 0 ? round2(0.5 * atr) : null;
  const maxStopPct =
    maxStopDist != null && currentPrice > 0
      ? round2((maxStopDist / currentPrice) * 100)
      : null;

  const dailyLossCap =
    input.total_capital_twd != null && input.total_capital_twd > 0
      ? round2(input.total_capital_twd * 0.01)
      : null;

  // Position concentration warning
  let concentrationWarning: string | null = null;
  if (
    input.total_capital_twd != null &&
    input.total_capital_twd > 0 &&
    input.existing_holding_value_twd != null &&
    input.existing_holding_value_twd > 0
  ) {
    const capPct = input.max_single_position_pct ?? 10;
    const capAmount = (input.total_capital_twd * capPct) / 100;
    if (input.existing_holding_value_twd > capAmount) {
      const multiple = round2(input.existing_holding_value_twd / capAmount);
      const dailySwing =
        atrPct != null ? round2((input.existing_holding_value_twd * atrPct) / 100) : null;
      concentrationWarning = `⚠️ 部位集中度警示：現有留倉市值超過單一部位上限（${capPct}%）達 ${multiple} 倍${dailySwing != null ? `，依 ATR% 估算單日資金晃動約 NT$ ${dailySwing.toLocaleString()}` : ""}。`;
    }
  }

  // §4 Volatility & Liquidity suitability
  const reasons: string[] = [];
  let suitability: DayTradingResult["suitability"] = "可做";

  if (gateStatus === "blocked") {
    suitability = "不可當沖";
    reasons.push("未通過當沖適性 Gate");
  } else {
    if (volRatio == null) {
      reasons.push("量比未獲取，請確認開盤後量能");
    } else if (volRatio < 0.5) {
      suitability = "觀望";
      reasons.push(`量比 ${volRatio} < 0.5（量縮非好獵場，等放量）`);
    } else if (volRatio > 3) {
      reasons.push(`量比 ${volRatio} > 3（過熱警戒，防追高殺低）`);
    } else {
      reasons.push(`量比 ${volRatio} 屬溫和健康區間`);
    }

    if (amp5 != null && amp5 < 1.5) {
      suitability = "觀望";
      reasons.push(`5 日均振幅 ${amp5}% 偏小，日內價差空間有限`);
    } else if (amp5 != null) {
      reasons.push(`5 日均振幅 ${amp5}%，具日內波動空間`);
    }

    if (atrPct != null && atrPct < 1.2) {
      suitability = "觀望";
      reasons.push(`ATR% ${atrPct}% 偏低，波動不足`);
    }

    if (rt?.spread_warning) {
      reasons.push(rt.spread_warning);
    }
  }

  // §7 Playbook (suppressed when gate is blocked!)
  let playbook: DayTradingPlaybook | null = null;
  if (gateStatus !== "blocked") {
    const stopDesc =
      maxStopDist != null
        ? `跌破／站回觸發點 ${maxStopDist} 元（約 ${maxStopPct}%，≤0.5×ATR）立即停損`
        : "缺 ATR，請依開盤後前 15 分鐘低/高點嚴設緊停損";
    const bullTrigger =
      bfHigh != null
        ? `帶量站穩決戰帶上緣 ${bfHigh}（不追無量假突破）`
        : `開盤帶量站穩現價 ${currentPrice} 上方`;
    const bullTarget =
      strongResistance && bfHigh != null && strongResistance.price > bfHigh
        ? `${strongResistance.price}（次一壓力位）`
        : atr != null
          ? `${round2((bfHigh ?? currentPrice) + atr)}（約 +1×ATR 區間）`
          : "前高壓力區分批減碼";

    const bearTrigger =
      bfLow != null
        ? `帶量跌破決戰帶下緣 ${bfLow} 且反彈不過`
        : `帶量跌破現價 ${currentPrice} 下方支撐`;
    const bearTarget =
      strongSupport && bfLow != null && strongSupport.price < bfLow
        ? `${strongSupport.price}（次一支撐位）`
        : atr != null
          ? `${round2((bfLow ?? currentPrice) - atr)}（約 −1×ATR 區間）`
          : "前低支撐區回補";

    playbook = {
      bull_scenario: {
        trigger: bullTrigger,
        target: bullTarget,
        intraday_stop_loss: stopDesc,
      },
      bear_scenario: {
        trigger: bearTrigger,
        target: bearTarget,
        intraday_stop_loss: stopDesc,
      },
    };
  }

  const line1 = `波動流動性：${suitability}（ATR% ${atrPct ?? "未獲取"}／5日均振幅 ${amp5 ?? "未獲取"}%／量比 ${volRatio ?? "未獲取"}／成交值 ${input.daily_turnover_twd != null ? `NT$ ${Math.round(input.daily_turnover_twd).toLocaleString()}` : "未獲取"}${rt?.bid_ask_spread_pct != null ? `／即時價差 ${rt.bid_ask_spread_pct}%` : ""}）`;
  const line2 = `技術決戰帶：${bfLow != null && bfHigh != null ? `${bfLow}–${bfHigh}` : "未獲取"}（站上/跌破帶量確認方向）；日內停損 ≤0.5×ATR＝${maxStopDist != null ? `${maxStopDist} 元（${maxStopPct}%）` : "未獲取"}`;
  const line3 =
    playbook != null
      ? `當沖劇本：多方〔${playbook.bull_scenario.trigger} → ${playbook.bull_scenario.target}〕｜空方〔${playbook.bear_scenario.trigger} → ${playbook.bear_scenario.target}〕｜${reasons[0] ?? suitability}`
      : `當沖劇本：因 Gate 未通過已封鎖劇本輸出｜${gateWarning}`;

  return {
    stock_code: input.stock_code,
    market: "TW",
    gate_status: gateStatus,
    gate_warning: gateWarning,
    suitability,
    suitability_reasons: reasons,
    volatility_liquidity: {
      current_price: currentPrice,
      atr,
      atr_pct: atrPct,
      amplitude_5_pct: amp5,
      volume_ratio: volRatio,
      daily_turnover_twd: input.daily_turnover_twd ?? null,
    },
    intraday_realtime: intradayRealtime,
    battlefield_zone: {
      low: bfLow,
      high: bfHigh,
      basis: bfBasis,
    },
    intraday_risk: {
      max_stop_distance_twd: maxStopDist,
      max_stop_distance_pct: maxStopPct,
      recommended_daily_loss_cap_twd: dailyLossCap,
      concentration_warning: concentrationWarning,
    },
    playbook,
    summary_lines: [line1, line2, line3],
    capability_boundary: CAPABILITY_BOUNDARY,
    disclaimer: DAYTRADING_DISCLAIMER,
  };
}
