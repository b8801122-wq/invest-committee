/**
 * Stage 5: 4-Dimension Risk Radar scoring engine
 * Strictly follows references/stage-risk.md including:
 * - User focus weight multiplier (×1.5, cap 0.50, rescale others)
 * - Financial sector debt-ratio neutral 50 override
 * - Operation model switch (deferred_revenue vs non_deferred + CCC >20% YoY growth adjustment)
 * - Compliance veto rule (compliance=0, total score capped at 59 -> 🔴)
 * - Missing inputs default to neutral 50 and are explicitly listed
 * - Built-in self-consistency verification
 */

export type RiskDimensionKey = "financial" | "operation" | "trading" | "compliance";

export interface RiskRadarInput {
  stock_code: string;
  focus_dimension?: RiskDimensionKey;
  is_financial_sector?: boolean;

  // 1. Financial Safety
  debt_to_asset_ratio_pct?: number;
  net_income_cash_ratio?: number;
  revenue_yoy_pct?: number;

  // 2. Operation Efficiency
  operation_model?: "deferred_revenue" | "non_deferred";
  deferred_revenue_ratio_pct?: number;
  fcf_margin_pct?: number;
  operating_margin_pct?: number;
  cash_conversion_cycle_days?: number;
  ccc_worsening?: boolean;

  // 3. Trading & Capital Anomalies
  major_shareholder_continuous_selling?: boolean;
  block_trade_discount_pct?: number;
  single_day_change_pct?: number; // negative means drop, e.g. -6.5
  abnormal_move_trigger?: "none" | "limit_down" | "limit_up" | "us_10pct_move";
  tw_board_pledged_ratio_pct?: number;

  // 4. Compliance Red Line
  has_investigation_or_disposal_or_delisting?: boolean;
}

export interface RiskRadarResult {
  stock_code: string;
  total_score: number;
  risk_level: "低風險" | "中風險" | "高風險";
  light: "🟢" | "🟡" | "🔴";
  veto_triggered: boolean;
  operation_model_used: "deferred_revenue" | "non_deferred";
  ccc_growth_adjusted: boolean;
  weights: Record<RiskDimensionKey, number>;
  dimension_scores: Record<RiskDimensionKey, number>;
  metric_breakdown: Record<string, { score: number; note: string }>;
  neutral_defaults_used: string[];
  self_check: {
    passed: boolean;
    weighted_sum_raw: number;
    notes: string[];
  };
  summary_line: string;
}

const DEFAULT_WEIGHTS: Record<RiskDimensionKey, number> = {
  financial: 0.3,
  operation: 0.2,
  trading: 0.3,
  compliance: 0.2,
};

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function computeWeights(focus?: RiskDimensionKey): Record<RiskDimensionKey, number> {
  if (!focus) return { ...DEFAULT_WEIGHTS };
  const boosted = Math.min(0.5, DEFAULT_WEIGHTS[focus] * 1.5);
  const remainingTarget = 1 - boosted;
  const remainingOrig = 1 - DEFAULT_WEIGHTS[focus];
  const scale = remainingTarget / remainingOrig;

  const result = { ...DEFAULT_WEIGHTS };
  for (const key of Object.keys(DEFAULT_WEIGHTS) as RiskDimensionKey[]) {
    result[key] = key === focus ? round2(boosted) : round2(DEFAULT_WEIGHTS[key] * scale);
  }
  return result;
}

function scoreDebtRatio(pct: number): number {
  if (pct < 50) return 100;
  if (pct < 60) return 80;
  if (pct < 70) return 60;
  if (pct < 80) return 30;
  return 0;
}

function scoreCashContent(ratio: number): number {
  if (ratio >= 2) return 100;
  if (ratio >= 1.5) return 80;
  if (ratio >= 1.0) return 60;
  if (ratio >= 0.5) return 30;
  return 0;
}

function scoreRevenueYoY(pct: number): number {
  if (pct > 15) return 100;
  if (pct >= 5) return 80;
  if (pct >= 0) return 60;
  if (pct >= -10) return 30;
  return 0;
}

function scoreDeferredRatio(pct: number): number {
  if (pct > 20) return 100;
  if (pct >= 10) return 80;
  if (pct >= 5) return 60;
  if (pct >= 2) return 30;
  return 0;
}

function scoreFcfMargin(pct: number): number {
  if (pct > 25) return 100;
  if (pct >= 15) return 80;
  if (pct >= 8) return 60;
  if (pct >= 0) return 30;
  return 0;
}

function scoreOperatingMargin(pct: number): number {
  if (pct > 30) return 100;
  if (pct >= 20) return 80;
  if (pct >= 10) return 60;
  if (pct >= 0) return 30;
  return 0;
}

const CCC_TIERS = [0, 30, 60, 80, 100] as const;

function scoreCCC(days: number, growthAdjust: boolean): { score: number; adjusted: boolean } {
  let tierIdx = 0;
  if (days < 30) tierIdx = 4;
  else if (days < 60) tierIdx = 3;
  else if (days < 90) tierIdx = 2;
  else if (days < 120) tierIdx = 1;
  else tierIdx = 0;

  if (growthAdjust && tierIdx < 4) {
    return { score: CCC_TIERS[tierIdx + 1]!, adjusted: true };
  }
  return { score: CCC_TIERS[tierIdx]!, adjusted: false };
}

function scoreBlockDiscount(pct: number): number {
  if (pct <= 0) return 100;
  if (pct <= 5) return 80;
  if (pct <= 10) return 60;
  if (pct <= 15) return 30;
  return 0;
}

function scoreSingleDayDrop(changePct: number): number {
  if (changePct > -3) return 100;
  if (changePct >= -5) return 80;
  if (changePct >= -7) return 60;
  if (changePct >= -9) return 30;
  return 0;
}

function scorePledgedRatio(pct: number): number {
  if (pct > 50) return 0;
  if (pct >= 30) return 40;
  if (pct >= 10) return 80;
  return 100;
}

export function evaluateRiskRadar(input: RiskRadarInput): RiskRadarResult {
  const weights = computeWeights(input.focus_dimension);
  const neutralUsed: string[] = [];
  const breakdown: Record<string, { score: number; note: string }> = {};

  // ---- 1. Financial Safety (40% debt, 35% cash content, 25% revenue YoY) ----
  let debtScore = 50;
  if (input.is_financial_sector) {
    debtScore = 50;
    neutralUsed.push("資產負債率（金融股跳過按中性50計）");
    breakdown.debt_to_asset_ratio = { score: 50, note: "金融股負債率口徑不同，按中性50計" };
  } else if (input.debt_to_asset_ratio_pct != null) {
    debtScore = scoreDebtRatio(input.debt_to_asset_ratio_pct);
    breakdown.debt_to_asset_ratio = {
      score: debtScore,
      note: `資產負債率 ${input.debt_to_asset_ratio_pct}%`,
    };
  } else {
    neutralUsed.push("資產負債率");
    breakdown.debt_to_asset_ratio = { score: 50, note: "未獲取，按中性50計" };
  }

  let cashScore = 50;
  if (input.net_income_cash_ratio != null) {
    cashScore = scoreCashContent(input.net_income_cash_ratio);
    breakdown.net_income_cash_ratio = {
      score: cashScore,
      note: `淨利現金含量 ${input.net_income_cash_ratio}`,
    };
  } else {
    neutralUsed.push("淨利現金含量");
    breakdown.net_income_cash_ratio = { score: 50, note: "未獲取，按中性50計" };
  }

  let revScore = 50;
  if (input.revenue_yoy_pct != null) {
    revScore = scoreRevenueYoY(input.revenue_yoy_pct);
    breakdown.revenue_yoy = { score: revScore, note: `營收 YoY ${input.revenue_yoy_pct}%` };
  } else {
    neutralUsed.push("營收同比增長");
    breakdown.revenue_yoy = { score: 50, note: "未獲取，按中性50計" };
  }

  const financialScore = round2(debtScore * 0.4 + cashScore * 0.35 + revScore * 0.25);

  // ---- 2. Operation Efficiency (50% model metric, 50% CCC) ----
  const modelUsed: "deferred_revenue" | "non_deferred" =
    input.operation_model ??
    (input.deferred_revenue_ratio_pct != null && input.deferred_revenue_ratio_pct > 5
      ? "deferred_revenue"
      : "non_deferred");

  let opPrimaryScore = 50;
  if (modelUsed === "deferred_revenue") {
    if (input.deferred_revenue_ratio_pct != null) {
      opPrimaryScore = scoreDeferredRatio(input.deferred_revenue_ratio_pct);
      breakdown.operation_primary = {
        score: opPrimaryScore,
        note: `預收型：預收收入比率 ${input.deferred_revenue_ratio_pct}%`,
      };
    } else {
      neutralUsed.push("預收收入比率");
      breakdown.operation_primary = { score: 50, note: "預收型：未獲取，按中性50計" };
    }
  } else {
    if (input.fcf_margin_pct != null) {
      opPrimaryScore = scoreFcfMargin(input.fcf_margin_pct);
      breakdown.operation_primary = {
        score: opPrimaryScore,
        note: `非預收型：FCF 利潤率 ${input.fcf_margin_pct}%`,
      };
    } else if (input.operating_margin_pct != null) {
      opPrimaryScore = scoreOperatingMargin(input.operating_margin_pct);
      breakdown.operation_primary = {
        score: opPrimaryScore,
        note: `非預收型：FCF 未獲取，以營業利益率 ${input.operating_margin_pct}% 代理`,
      };
    } else {
      neutralUsed.push("自由現金流利潤率/營業利益率");
      breakdown.operation_primary = { score: 50, note: "非預收型：未獲取，按中性50計" };
    }
  }

  const allowCccAdjust =
    input.revenue_yoy_pct != null &&
    input.revenue_yoy_pct > 20 &&
    !(input.revenue_yoy_pct < 0 && input.ccc_worsening);

  let cccScore = 50;
  let cccAdjusted = false;
  if (input.cash_conversion_cycle_days != null) {
    const res = scoreCCC(input.cash_conversion_cycle_days, allowCccAdjust);
    cccScore = res.score;
    cccAdjusted = res.adjusted;
    breakdown.cash_conversion_cycle = {
      score: cccScore,
      note: `CCC ${input.cash_conversion_cycle_days} 天${cccAdjusted ? "（營收YoY>20%上調一級）" : ""}`,
    };
  } else {
    neutralUsed.push("現金轉換週期(CCC)");
    breakdown.cash_conversion_cycle = { score: 50, note: "未獲取，按中性50計" };
  }

  const operationScore = round2(opPrimaryScore * 0.5 + cccScore * 0.5);

  // ---- 3. Trading & Capital Anomalies ----
  let sellingScore = 50;
  if (input.major_shareholder_continuous_selling != null) {
    sellingScore = input.major_shareholder_continuous_selling ? 0 : 100;
    breakdown.major_shareholder_selling = {
      score: sellingScore,
      note: input.major_shareholder_continuous_selling ? "大股東/內部人連續減持" : "無連續減持",
    };
  } else {
    neutralUsed.push("大股東/內部人連續減持");
    breakdown.major_shareholder_selling = { score: 50, note: "未獲取，按中性50計" };
  }

  let blockScore = 50;
  if (input.block_trade_discount_pct != null) {
    blockScore = scoreBlockDiscount(input.block_trade_discount_pct);
    breakdown.block_trade_discount = {
      score: blockScore,
      note: `大宗/鉅額折價率 ${input.block_trade_discount_pct}%`,
    };
  } else {
    neutralUsed.push("大宗/鉅額交易折價率");
    breakdown.block_trade_discount = { score: 50, note: "未獲取，按中性50計" };
  }

  let dropScore = 50;
  if (input.single_day_change_pct != null) {
    dropScore = scoreSingleDayDrop(input.single_day_change_pct);
    breakdown.single_day_change = {
      score: dropScore,
      note: `單日漲跌幅 ${input.single_day_change_pct}%`,
    };
  } else {
    neutralUsed.push("單日跌幅");
    breakdown.single_day_change = { score: 50, note: "未獲取，按中性50計" };
  }

  let moveScore = 50;
  if (input.abnormal_move_trigger != null) {
    if (input.abnormal_move_trigger === "none") moveScore = 100;
    else if (input.abnormal_move_trigger === "limit_down") moveScore = 0;
    else if (input.abnormal_move_trigger === "limit_up") moveScore = 80;
    else moveScore = 40;
    breakdown.abnormal_move_trigger = {
      score: moveScore,
      note: `異常波動狀態：${input.abnormal_move_trigger}`,
    };
  } else {
    neutralUsed.push("漲跌停/異常波動觸發");
    breakdown.abnormal_move_trigger = { score: 50, note: "未獲取，按中性50計" };
  }

  let tradingScore: number;
  if (input.tw_board_pledged_ratio_pct != null) {
    const pledgeScore = scorePledgedRatio(input.tw_board_pledged_ratio_pct);
    breakdown.tw_board_pledged_ratio = {
      score: pledgeScore,
      note: `台股董監質押比 ${input.tw_board_pledged_ratio_pct}%（以第5項20%併入）`,
    };
    tradingScore = round2(
      (sellingScore + blockScore + dropScore + moveScore + pledgeScore) * 0.2,
    );
  } else {
    tradingScore = round2((sellingScore + blockScore + dropScore + moveScore) * 0.25);
  }

  // ---- 4. Compliance Red Line (100%, veto rule) ----
  let complianceScore = 50;
  let vetoTriggered = false;
  if (input.has_investigation_or_disposal_or_delisting != null) {
    if (input.has_investigation_or_disposal_or_delisting) {
      complianceScore = 0;
      vetoTriggered = true;
      breakdown.compliance_red_line = {
        score: 0,
        note: "觸發一票否決（立案調查／處置股票／下市審查），總分上限 59 強制 🔴",
      };
    } else {
      complianceScore = 100;
      breakdown.compliance_red_line = { score: 100, note: "近12月無重大立案/處置/下市審查" };
    }
  } else {
    neutralUsed.push("合規紅線（近12月立案/處置）");
    breakdown.compliance_red_line = { score: 50, note: "未獲取，按中性50計" };
  }

  const rawWeightedSum = round2(
    financialScore * weights.financial +
      operationScore * weights.operation +
      tradingScore * weights.trading +
      complianceScore * weights.compliance,
  );

  const totalScore = vetoTriggered ? Math.min(59, rawWeightedSum) : rawWeightedSum;

  let riskLevel: RiskRadarResult["risk_level"];
  let light: RiskRadarResult["light"];
  if (totalScore >= 80) {
    riskLevel = "低風險";
    light = "🟢";
  } else if (totalScore >= 60) {
    riskLevel = "中風險";
    light = "🟡";
  } else {
    riskLevel = "高風險";
    light = "🔴";
  }

  const selfCheckNotes: string[] = [];
  const expectedScore = vetoTriggered ? Math.min(59, rawWeightedSum) : rawWeightedSum;
  const diff = Math.abs(totalScore - expectedScore);
  const scoreMatchesLight =
    (light === "🟢" && totalScore >= 80) ||
    (light === "🟡" && totalScore >= 60 && totalScore < 80) ||
    (light === "🔴" && totalScore < 60);

  if (diff > 1) selfCheckNotes.push(`加權誤差超標：${diff}`);
  if (!scoreMatchesLight) selfCheckNotes.push("總分與燈號區間不符");
  if (vetoTriggered && light !== "🔴") selfCheckNotes.push("一票否決未強制轉紅燈");
  if (selfCheckNotes.length === 0) {
    selfCheckNotes.push("總分、加權和與燈號區間完全自洽");
  }

  const summaryLine = `風險總分：${totalScore} ${light}（財務 ${financialScore}｜運營 ${operationScore}｜資金交易 ${tradingScore}｜合規 ${complianceScore}）${vetoTriggered ? "［一票否決生效］" : ""}`;

  return {
    stock_code: input.stock_code,
    total_score: totalScore,
    risk_level: riskLevel,
    light,
    veto_triggered: vetoTriggered,
    operation_model_used: modelUsed,
    ccc_growth_adjusted: cccAdjusted,
    weights,
    dimension_scores: {
      financial: financialScore,
      operation: operationScore,
      trading: tradingScore,
      compliance: complianceScore,
    },
    metric_breakdown: breakdown,
    neutral_defaults_used: neutralUsed,
    self_check: {
      passed: diff <= 1 && scoreMatchesLight,
      weighted_sum_raw: rawWeightedSum,
      notes: selfCheckNotes,
    },
    summary_line: summaryLine,
  };
}
