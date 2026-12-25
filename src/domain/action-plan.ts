/**
 * Stage 6: Investment Committee Action Plan deterministic calculator
 * Strictly follows references/stage-action.md & SKILL.md CHECKPOINT rules.
 */

import type { MarketCode } from "./routing.js";

export type RiskTolerance = "low" | "medium" | "high";
export type InvestmentHorizon = "short" | "swing" | "long";

export interface ActionPlanInput {
  stock_code: string;
  market: MarketCode;
  current_price: number;
  risk_score: number;
  compliance_veto?: boolean;
  max_single_position_pct?: number; // Default 10%
  risk_tolerance?: RiskTolerance; // Default "medium"
  total_capital?: number; // Optional, in stock's local currency
  horizon?: InvestmentHorizon; // Default "swing"
  nearest_strong_support?: number;
  nearest_strong_resistance?: number;
  atr?: number;
  consensus_target_median?: number;
}

export interface ActionPlanResult {
  stock_code: string;
  market: MarketCode;
  conclusion: "建倉" | "等回檔" | "觀望" | "不建倉";
  conclusion_reason: string;
  position_sizing: {
    profile_cap_pct: number;
    risk_factor: number;
    tolerance_factor: number;
    suggested_position_pct: number;
    capped_to_profile_limit: boolean;
    estimated_amount: number | null;
    estimated_shares: number | null;
    estimated_tw_lots: number | null;
    sizing_note: string;
  };
  entry_plan: {
    entry_low: number | null;
    entry_high: number | null;
    wait_for_pullback: boolean;
    trigger_price: number | null;
    tranche_rule: string;
  };
  stop_loss: {
    stop_price: number | null;
    loss_pct_from_entry: number | null;
    basis: string;
  };
  targets: {
    first_target_technical: number | null;
    second_target_consensus: number | null;
    note: string;
  };
  horizon_guidance: {
    horizon: InvestmentHorizon;
    bias_reference: string;
    valuation_weight: string;
  };
  reevaluation_triggers: string[];
  disclaimer: string;
}

const MANDATORY_DISCLAIMER = "僅供研究參考，非投資建議，下單與盈虧自負。";

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function getRiskFactor(score: number, veto: boolean): number {
  if (veto || score < 40) return 0;
  if (score >= 80) return 1.0;
  if (score >= 70) return 0.8;
  if (score >= 60) return 0.6;
  return 0.4;
}

function getToleranceFactor(tolerance: RiskTolerance): number {
  if (tolerance === "low") return 0.7;
  if (tolerance === "high") return 1.2;
  return 1.0;
}

export function generateActionPlan(input: ActionPlanInput): ActionPlanResult {
  const profileCap = input.max_single_position_pct ?? 10;
  const tolerance = input.risk_tolerance ?? "medium";
  const horizon = input.horizon ?? "swing";
  const veto = Boolean(input.compliance_veto);

  const riskFactor = getRiskFactor(input.risk_score, veto);
  const toleranceFactor = getToleranceFactor(tolerance);
  const rawPct = round2(profileCap * riskFactor * toleranceFactor);
  const capped = rawPct > profileCap;
  const suggestedPct = capped ? profileCap : rawPct;

  let estimatedAmount: number | null = null;
  let estimatedShares: number | null = null;
  let estimatedTwLots: number | null = null;
  let sizingNote = "未設定總投資資金，僅提供建議部位比例 %。";

  if (input.total_capital != null && input.total_capital > 0 && suggestedPct > 0) {
    estimatedAmount = round2((input.total_capital * suggestedPct) / 100);
    if (input.market === "TW") {
      const lots = Math.floor(estimatedAmount / (input.current_price * 1000));
      estimatedTwLots = lots;
      estimatedShares = Math.floor(estimatedAmount / input.current_price);
      sizingNote =
        lots >= 1
          ? `依總資金換算約 ${estimatedAmount.toLocaleString()}，約 ${lots} 張（1張=1000股）`
          : `依總資金換算約 ${estimatedAmount.toLocaleString()}，不足 1 張，可改用盤中零股（約 ${estimatedShares} 股）`;
    } else {
      estimatedShares = Math.floor(estimatedAmount / input.current_price);
      sizingNote = `依總資金換算約 ${estimatedAmount.toLocaleString()}，約 ${estimatedShares} 股`;
    }
  } else if (suggestedPct === 0) {
    sizingNote = veto
      ? "合規一票否決，建議部位 0%（不建倉，僅追蹤）。"
      : "風險總分 < 40，建議部位 0%（不建倉，僅追蹤）。";
  }

  // Entry zone calculation
  let entryLow: number | null = null;
  let entryHigh: number | null = null;
  let waitForPullback = false;
  let triggerPrice: number | null = null;

  if (input.nearest_strong_support != null && input.nearest_strong_support > 0) {
    const cap5Pct = round2(input.nearest_strong_support * 1.05);
    entryLow = round2(input.nearest_strong_support);
    entryHigh = round2(Math.min(input.current_price, cap5Pct));
    if (input.current_price > cap5Pct) {
      waitForPullback = true;
      triggerPrice = cap5Pct;
    }
  }

  // Stop-loss calculation: max(support * 0.97, entry - 2 * ATR)
  const referenceEntry = entryHigh ?? input.current_price;
  let stopPrice: number | null = null;
  let lossPct: number | null = null;
  let stopBasis = "缺支撐位與 ATR 數據，停損位未計算";

  const supportStop =
    input.nearest_strong_support != null
      ? round2(input.nearest_strong_support * 0.97)
      : null;
  const atrStop =
    input.atr != null && input.atr > 0
      ? round2(referenceEntry - 2 * input.atr)
      : null;

  if (supportStop != null && atrStop != null) {
    stopPrice = Math.max(supportStop, atrStop);
    stopBasis = `max(支撐×0.97=${supportStop}, 進場−2×ATR=${atrStop}) 取較高者先到先停`;
  } else if (supportStop != null) {
    stopPrice = supportStop;
    stopBasis = `缺 ATR，採支撐×0.97=${supportStop}`;
  } else if (atrStop != null) {
    stopPrice = atrStop;
    stopBasis = `缺支撐位，採進場−2×ATR=${atrStop}`;
  }

  if (stopPrice != null && referenceEntry > 0) {
    lossPct = round2(((referenceEntry - stopPrice) / referenceEntry) * 100);
  }

  // Conclusion
  let conclusion: ActionPlanResult["conclusion"];
  let conclusionReason: string;
  if (suggestedPct === 0) {
    conclusion = "不建倉";
    conclusionReason = veto
      ? "觸發合規紅線一票否決，強制不建倉僅追蹤。"
      : `風險總分 ${input.risk_score} < 40，風險過高不建倉。`;
  } else if (input.nearest_strong_support == null) {
    conclusion = "觀望";
    conclusionReason = "缺乏關鍵支撐價位數據，建議先觀望待技術面明朗。";
  } else if (waitForPullback) {
    conclusion = "等回檔";
    conclusionReason = `現價 ${input.current_price} 高於最近強支撐 ${entryLow} 逾 5%，等回測 ${triggerPrice} 附近再分批布局。`;
  } else if (input.risk_score < 60) {
    conclusion = "觀望";
    conclusionReason = `風險總分 ${input.risk_score} 屬高風險區間，僅宜嚴控小部位觀察。`;
  } else {
    conclusion = "建倉";
    conclusionReason = `現價位於支撐上方 5% 合理區間內，可於 ${entryLow}～${entryHigh} 分 2-3 批建立部位（首批 ≤ 建議部位 50%）。`;
  }

  const horizonMap: Record<
    InvestmentHorizon,
    { bias_reference: string; valuation_weight: string }
  > = {
    short: { bias_reference: "bias_5 / bias_10、5-10 日支撐", valuation_weight: "低" },
    swing: { bias_reference: "bias_20 / bias_60、20-60 日支撐", valuation_weight: "中" },
    long: {
      bias_reference: "bias_120 / bias_250、120-250 日支撐",
      valuation_weight: "高（估值位階為主要進場依據）",
    },
  };

  const reevaluationTriggers = [
    stopPrice != null ? `收盤跌破停損位 ${stopPrice}` : "收盤跌破設定停損位",
    input.market === "TW"
      ? "台股三大法人連續 5 日賣超"
      : "機構持股連兩季下降或量能顯著轉弱",
    "月營收或季度財報低於市場共識（miss）",
    "風險雷達燈號轉為 🔴（總分 < 60 或觸發合規否決）",
    "消息面出現重大利空（訴訟、主管機關處分、產業黑天鵝）",
  ];

  const targetNote =
    input.consensus_target_median != null
      ? "並列技術壓力位（第一目標）與機構目標價中位數（第二目標）"
      : "無機構目標價共識輸入，僅提供技術壓力位作為第一目標";

  return {
    stock_code: input.stock_code,
    market: input.market,
    conclusion,
    conclusion_reason: conclusionReason,
    position_sizing: {
      profile_cap_pct: profileCap,
      risk_factor: riskFactor,
      tolerance_factor: toleranceFactor,
      suggested_position_pct: suggestedPct,
      capped_to_profile_limit: capped,
      estimated_amount: estimatedAmount,
      estimated_shares: estimatedShares,
      estimated_tw_lots: estimatedTwLots,
      sizing_note: capped
        ? `${sizingNote}（已依 CHECKPOINT 下修至 profile 單一部位上限 ${profileCap}%）`
        : sizingNote,
    },
    entry_plan: {
      entry_low: entryLow,
      entry_high: entryHigh,
      wait_for_pullback: waitForPullback,
      trigger_price: triggerPrice,
      tranche_rule: "區間內分 2-3 批進場，首批不超過建議部位的 50%。",
    },
    stop_loss: {
      stop_price: stopPrice,
      loss_pct_from_entry: lossPct,
      basis: stopBasis,
    },
    targets: {
      first_target_technical:
        input.nearest_strong_resistance != null
          ? round2(input.nearest_strong_resistance)
          : null,
      second_target_consensus:
        input.consensus_target_median != null
          ? round2(input.consensus_target_median)
          : null,
      note: targetNote,
    },
    horizon_guidance: {
      horizon,
      ...horizonMap[horizon],
    },
    reevaluation_triggers: reevaluationTriggers,
    disclaimer: MANDATORY_DISCLAIMER,
  };
}
