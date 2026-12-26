/**
 * Stage 5: 4-Dimension Risk Radar scoring engine
 * Follows references/stage-risk.md with production safeguards:
 * - asset_type ("equity" | "etf"): ETFs skip corporate financial/operation/insider penalties
 * - data_coverage_pct & score_confidence: distinguishes "insufficient data (⚪)" from genuine "high risk (🔴)"
 * - User focus weight multiplier (×1.5, cap 0.50, rescale others)
 * - Financial sector debt-ratio neutral override (not counted against coverage)
 * - Operation model switch (deferred_revenue vs non_deferred + CCC >20% YoY growth adjustment)
 * - Compliance veto rule (compliance=0, total score capped at 59 -> 🔴 regardless of coverage)
 * - Built-in self-consistency verification
 */

export type RiskDimensionKey = "financial" | "operation" | "trading" | "compliance";
export type AssetType = "equity" | "etf";
export type ScoreConfidence = "高" | "中" | "低（資料不足）";

export interface RiskRadarInput {
  stock_code: string;
  asset_type?: AssetType;
  focus_dimension?: RiskDimensionKey;
  is_financial_sector?: boolean;

  // 1. Financial Safety (equity only)
  debt_to_asset_ratio_pct?: number;
  net_income_cash_ratio?: number;
  revenue_yoy_pct?: number;

  // 2. Operation Efficiency (equity only)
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
  asset_type_used: AssetType;
  total_score: number;
  neutral_filled_score: number;
  observed_score: number | null;
  risk_level: "低風險" | "中風險" | "高風險" | "資料不足";
  light: "🟢" | "🟡" | "🔴" | "⚪";
  data_coverage_pct: number;
  provided_metrics_count: number;
  applicable_metrics_count: number;
  score_confidence: ScoreConfidence;
  veto_triggered: boolean;
  operation_model_used: "deferred_revenue" | "non_deferred" | "not_applicable";
  ccc_growth_adjusted: boolean;
  weights: Record<RiskDimensionKey, number>;
  dimension_scores: {
    financial: number | null;
    operation: number | null;
    trading: number;
    compliance: number;
  };
  metric_breakdown: Record<string, { score: number; note: string }>;
  neutral_defaults_used: string[];
  self_check: {
    passed: boolean;
    weighted_sum_raw: number;
    notes: string[];
  };
  summary_line: string;
}

const DEFAULT_EQUITY_WEIGHTS: Record<RiskDimensionKey, number> = {
  financial: 0.3,
  operation: 0.2,
  trading: 0.3,
  compliance: 0.2,
};

const DEFAULT_ETF_WEIGHTS: Record<RiskDimensionKey, number> = {
  financial: 0,
  operation: 0,
  trading: 0.7,
  compliance: 0.3,
};

const LOW_COVERAGE_THRESHOLD_PCT = 40;

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round1(n: number): number {
  return Math.round((n + Number.EPSILON) * 10) / 10;
}

function computeWeights(
  assetType: AssetType,
  focus?: RiskDimensionKey,
): Record<RiskDimensionKey, number> {
  const base = assetType === "etf" ? DEFAULT_ETF_WEIGHTS : DEFAULT_EQUITY_WEIGHTS;
  if (!focus || base[focus] === 0) return { ...base };

  const cap = assetType === "etf" ? 0.85 : 0.5;
  const boosted = Math.min(cap, base[focus] * 1.5);
  const remainingTarget = 1 - boosted;
  const remainingOrig = 1 - base[focus];
  const scale = remainingOrig > 0 ? remainingTarget / remainingOrig : 0;

  const result = { ...base };
  for (const key of Object.keys(base) as RiskDimensionKey[]) {
    if (base[key] === 0) {
      result[key] = 0;
    } else {
      result[key] = key === focus ? round2(boosted) : round2(base[key] * scale);
    }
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

interface WeightedMetric {
  weight: number;
  score: number;
  provided: boolean;
}

function observedDimensionAverage(metrics: WeightedMetric[]): number | null {
  let weightSum = 0;
  let scoreSum = 0;
  for (const m of metrics) {
    if (m.provided) {
      weightSum += m.weight;
      scoreSum += m.score * m.weight;
    }
  }
  return weightSum > 0 ? round2(scoreSum / weightSum) : null;
}

export function evaluateRiskRadar(input: RiskRadarInput): RiskRadarResult {
  const assetType: AssetType = input.asset_type ?? "equity";
  const weights = computeWeights(assetType, input.focus_dimension);
  const neutralUsed: string[] = [];
  const breakdown: Record<string, { score: number; note: string }> = {};

  let applicableCount = 0;
  let providedCount = 0;

  // ---- 1. Financial Safety (equity only) ----
  let financialScore: number | null = null;
  let financialObserved: number | null = null;

  if (assetType === "equity") {
    const finMetrics: WeightedMetric[] = [];

    let debtScore = 50;
    if (input.is_financial_sector) {
      const actualDebtScore =
        input.debt_to_asset_ratio_pct != null
          ? scoreDebtRatio(input.debt_to_asset_ratio_pct)
          : null;
      if (actualDebtScore != null && actualDebtScore > 50) {
        applicableCount++;
        providedCount++;
        debtScore = actualDebtScore;
        breakdown.debt_to_asset_ratio = {
          score: debtScore,
          note: `金融/控股但資產負債率僅 ${input.debt_to_asset_ratio_pct}%，保留實算得分 ${debtScore}（不以中性50拉低）`,
        };
        finMetrics.push({ weight: 0.4, score: debtScore, provided: true });
      } else {
        debtScore = 50;
        neutralUsed.push("資產負債率（金融股跳過按中性50計）");
        breakdown.debt_to_asset_ratio = {
          score: 50,
          note:
            input.debt_to_asset_ratio_pct != null
              ? `金融股負債率口徑不同（實值 ${input.debt_to_asset_ratio_pct}%），保底按中性50計`
              : "金融股負債率口徑不同，按中性50計",
        };
        // Financial sector high-liability debt ratio is intentionally N/A, do not penalize coverage
        finMetrics.push({ weight: 0.4, score: 50, provided: false });
      }
    } else {
      applicableCount++;
      if (input.debt_to_asset_ratio_pct != null) {
        providedCount++;
        debtScore = scoreDebtRatio(input.debt_to_asset_ratio_pct);
        breakdown.debt_to_asset_ratio = {
          score: debtScore,
          note: `資產負債率 ${input.debt_to_asset_ratio_pct}%`,
        };
        finMetrics.push({ weight: 0.4, score: debtScore, provided: true });
      } else {
        neutralUsed.push("資產負債率");
        breakdown.debt_to_asset_ratio = { score: 50, note: "未獲取，按中性50計" };
        finMetrics.push({ weight: 0.4, score: 50, provided: false });
      }
    }

    applicableCount++;
    let cashScore = 50;
    if (input.net_income_cash_ratio != null) {
      providedCount++;
      cashScore = scoreCashContent(input.net_income_cash_ratio);
      breakdown.net_income_cash_ratio = {
        score: cashScore,
        note: `淨利現金含量 ${input.net_income_cash_ratio}`,
      };
      finMetrics.push({ weight: 0.35, score: cashScore, provided: true });
    } else {
      neutralUsed.push("淨利現金含量");
      breakdown.net_income_cash_ratio = { score: 50, note: "未獲取，按中性50計" };
      finMetrics.push({ weight: 0.35, score: 50, provided: false });
    }

    applicableCount++;
    let revScore = 50;
    if (input.revenue_yoy_pct != null) {
      providedCount++;
      revScore = scoreRevenueYoY(input.revenue_yoy_pct);
      breakdown.revenue_yoy = { score: revScore, note: `營收 YoY ${input.revenue_yoy_pct}%` };
      finMetrics.push({ weight: 0.25, score: revScore, provided: true });
    } else {
      neutralUsed.push("營收同比增長");
      breakdown.revenue_yoy = { score: 50, note: "未獲取，按中性50計" };
      finMetrics.push({ weight: 0.25, score: 50, provided: false });
    }

    financialScore = round2(debtScore * 0.4 + cashScore * 0.35 + revScore * 0.25);
    financialObserved = observedDimensionAverage(finMetrics);
  }

  // ---- 2. Operation Efficiency (equity only) ----
  let operationScore: number | null = null;
  let operationObserved: number | null = null;
  let modelUsed: RiskRadarResult["operation_model_used"] = "not_applicable";
  let cccAdjusted = false;

  if (assetType === "equity") {
    const opMetrics: WeightedMetric[] = [];
    modelUsed =
      input.operation_model ??
      (input.deferred_revenue_ratio_pct != null && input.deferred_revenue_ratio_pct > 5
        ? "deferred_revenue"
        : "non_deferred");

    applicableCount++;
    let opPrimaryScore = 50;
    let opPrimaryProvided = false;
    if (modelUsed === "deferred_revenue") {
      if (input.deferred_revenue_ratio_pct != null) {
        opPrimaryProvided = true;
        providedCount++;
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
        opPrimaryProvided = true;
        providedCount++;
        opPrimaryScore = scoreFcfMargin(input.fcf_margin_pct);
        breakdown.operation_primary = {
          score: opPrimaryScore,
          note: `非預收型：FCF 利潤率 ${input.fcf_margin_pct}%`,
        };
      } else if (input.operating_margin_pct != null) {
        opPrimaryProvided = true;
        providedCount++;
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
    opMetrics.push({ weight: 0.5, score: opPrimaryScore, provided: opPrimaryProvided });

    const allowCccAdjust =
      input.revenue_yoy_pct != null &&
      input.revenue_yoy_pct > 20 &&
      !(input.revenue_yoy_pct < 0 && input.ccc_worsening);

    applicableCount++;
    let cccScore = 50;
    let cccProvided = false;
    if (input.cash_conversion_cycle_days != null) {
      cccProvided = true;
      providedCount++;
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
    opMetrics.push({ weight: 0.5, score: cccScore, provided: cccProvided });

    operationScore = round2(opPrimaryScore * 0.5 + cccScore * 0.5);
    operationObserved = observedDimensionAverage(opMetrics);
  }

  // ---- 3. Trading & Capital Anomalies ----
  const tradingMetrics: WeightedMetric[] = [];
  let tradingScore: number;

  applicableCount++;
  let dropScore = 50;
  let dropProvided = false;
  if (input.single_day_change_pct != null) {
    dropProvided = true;
    providedCount++;
    dropScore = scoreSingleDayDrop(input.single_day_change_pct);
    breakdown.single_day_change = {
      score: dropScore,
      note: `單日漲跌幅 ${input.single_day_change_pct}%`,
    };
  } else {
    neutralUsed.push("單日跌幅");
    breakdown.single_day_change = { score: 50, note: "未獲取，按中性50計" };
  }

  applicableCount++;
  let moveScore = 50;
  let moveProvided = false;
  if (input.abnormal_move_trigger != null) {
    moveProvided = true;
    providedCount++;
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

  if (assetType === "etf") {
    tradingMetrics.push(
      { weight: 0.5, score: dropScore, provided: dropProvided },
      { weight: 0.5, score: moveScore, provided: moveProvided },
    );
    tradingScore = round2((dropScore + moveScore) * 0.5);
  } else {
    applicableCount++;
    let sellingScore = 50;
    let sellingProvided = false;
    if (input.major_shareholder_continuous_selling != null) {
      sellingProvided = true;
      providedCount++;
      sellingScore = input.major_shareholder_continuous_selling ? 0 : 100;
      breakdown.major_shareholder_selling = {
        score: sellingScore,
        note: input.major_shareholder_continuous_selling ? "大股東/內部人連續減持" : "無連續減持",
      };
    } else {
      neutralUsed.push("大股東/內部人連續減持");
      breakdown.major_shareholder_selling = { score: 50, note: "未獲取，按中性50計" };
    }

    applicableCount++;
    let blockScore = 50;
    let blockProvided = false;
    if (input.block_trade_discount_pct != null) {
      blockProvided = true;
      providedCount++;
      blockScore = scoreBlockDiscount(input.block_trade_discount_pct);
      breakdown.block_trade_discount = {
        score: blockScore,
        note: `大宗/鉅額折價率 ${input.block_trade_discount_pct}%`,
      };
    } else {
      neutralUsed.push("大宗/鉅額交易折價率");
      breakdown.block_trade_discount = { score: 50, note: "未獲取，按中性50計" };
    }

    if (input.tw_board_pledged_ratio_pct != null) {
      applicableCount++;
      providedCount++;
      const pledgeScore = scorePledgedRatio(input.tw_board_pledged_ratio_pct);
      breakdown.tw_board_pledged_ratio = {
        score: pledgeScore,
        note: `台股董監質押比 ${input.tw_board_pledged_ratio_pct}%（以第5項20%併入）`,
      };
      tradingMetrics.push(
        { weight: 0.2, score: sellingScore, provided: sellingProvided },
        { weight: 0.2, score: blockScore, provided: blockProvided },
        { weight: 0.2, score: dropScore, provided: dropProvided },
        { weight: 0.2, score: moveScore, provided: moveProvided },
        { weight: 0.2, score: pledgeScore, provided: true },
      );
      tradingScore = round2(
        (sellingScore + blockScore + dropScore + moveScore + pledgeScore) * 0.2,
      );
    } else {
      tradingMetrics.push(
        { weight: 0.25, score: sellingScore, provided: sellingProvided },
        { weight: 0.25, score: blockScore, provided: blockProvided },
        { weight: 0.25, score: dropScore, provided: dropProvided },
        { weight: 0.25, score: moveScore, provided: moveProvided },
      );
      tradingScore = round2((sellingScore + blockScore + dropScore + moveScore) * 0.25);
    }
  }
  const tradingObserved = observedDimensionAverage(tradingMetrics);

  // ---- 4. Compliance Red Line (100%, veto rule) ----
  applicableCount++;
  let complianceScore = 50;
  let complianceObserved: number | null = null;
  let vetoTriggered = false;
  if (input.has_investigation_or_disposal_or_delisting != null) {
    providedCount++;
    if (input.has_investigation_or_disposal_or_delisting) {
      complianceScore = 0;
      complianceObserved = 0;
      vetoTriggered = true;
      breakdown.compliance_red_line = {
        score: 0,
        note: "觸發一票否決（立案調查／處置股票／下市審查），總分上限 59 強制 🔴",
      };
    } else {
      complianceScore = 100;
      complianceObserved = 100;
      breakdown.compliance_red_line = { score: 100, note: "近12月無重大立案/處置/下市審查" };
    }
  } else {
    neutralUsed.push("合規紅線（近12月立案/處置）");
    breakdown.compliance_red_line = { score: 50, note: "未獲取，按中性50計" };
  }

  // ---- Coverage & Observed-Only Score ----
  const dataCoveragePct =
    applicableCount > 0 ? round1((providedCount / applicableCount) * 100) : 0;
  const scoreConfidence: ScoreConfidence =
    dataCoveragePct >= 70 ? "高" : dataCoveragePct >= LOW_COVERAGE_THRESHOLD_PCT ? "中" : "低（資料不足）";

  const observedDims: Array<{ weight: number; score: number }> = [];
  if (financialObserved != null && weights.financial > 0) {
    observedDims.push({ weight: weights.financial, score: financialObserved });
  }
  if (operationObserved != null && weights.operation > 0) {
    observedDims.push({ weight: weights.operation, score: operationObserved });
  }
  if (tradingObserved != null && weights.trading > 0) {
    observedDims.push({ weight: weights.trading, score: tradingObserved });
  }
  if (complianceObserved != null && weights.compliance > 0) {
    observedDims.push({ weight: weights.compliance, score: complianceObserved });
  }

  let observedScore: number | null = null;
  if (observedDims.length > 0) {
    const wSum = observedDims.reduce((acc, d) => acc + d.weight, 0);
    const sSum = observedDims.reduce((acc, d) => acc + d.score * d.weight, 0);
    observedScore = round2(sSum / wSum);
  }

  const neutralFilledScore = round2(
    (financialScore ?? 0) * weights.financial +
      (operationScore ?? 0) * weights.operation +
      tradingScore * weights.trading +
      complianceScore * weights.compliance,
  );

  // ---- Final Score, Risk Level & Light (with low-coverage anti-false-red guard) ----
  let totalScore: number;
  let riskLevel: RiskRadarResult["risk_level"];
  let light: RiskRadarResult["light"];
  const selfCheckNotes: string[] = [];

  if (vetoTriggered) {
    totalScore = Math.min(59, neutralFilledScore);
    riskLevel = "高風險";
    light = "🔴";
    selfCheckNotes.push("觸發合規一票否決，總分封頂 59 並強制 🔴 高風險");
  } else if (dataCoveragePct < LOW_COVERAGE_THRESHOLD_PCT) {
    if (observedScore != null && observedScore < 60) {
      totalScore = observedScore;
      riskLevel = "高風險";
      light = "🔴";
      selfCheckNotes.push(
        `資料覆蓋率僅 ${dataCoveragePct}%，但已觀測指標得分 ${observedScore} < 60，維持 🔴 高風險警示`,
      );
    } else {
      // Prevent missing fields (defaulting to 50) from falsely classifying healthy tickers as 🔴 High Risk,
      // while capping at 75 so low-coverage tickers are never overstated as 🟢 Low Risk.
      totalScore = observedScore != null ? Math.min(75, observedScore) : 65;
      riskLevel = "資料不足";
      light = "⚪";
      selfCheckNotes.push(
        `資料覆蓋率 ${dataCoveragePct}% < ${LOW_COVERAGE_THRESHOLD_PCT}%，改標 ⚪ 資料不足（中性填補參考值 ${neutralFilledScore}，已觀測得分 ${observedScore ?? "無"}，避免誤判為 🔴 高風險）`,
      );
    }
  } else {
    totalScore = neutralFilledScore;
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
    selfCheckNotes.push("總分、加權和與燈號區間完全自洽");
  }

  const scoreMatchesLight =
    (light === "🟢" && totalScore >= 80) ||
    (light === "🟡" && totalScore >= 60 && totalScore < 80) ||
    (light === "🔴" && totalScore < 60) ||
    (light === "⚪" && riskLevel === "資料不足" && dataCoveragePct < LOW_COVERAGE_THRESHOLD_PCT);

  const summaryLine =
    light === "⚪"
      ? `風險評估：資料不足 ⚪（覆蓋率 ${dataCoveragePct}%｜已觀測得分 ${observedScore ?? "未獲取"}｜中性50分參考值 ${neutralFilledScore}，非實質高風險）`
      : assetType === "etf"
        ? `ETF 風險總分：${totalScore} ${light}（覆蓋率 ${dataCoveragePct}%｜交易波動 ${tradingScore}｜合規 ${complianceScore}；不適用公司財報/運營扣分）${vetoTriggered ? "［一票否決生效］" : ""}`
        : `風險總分：${totalScore} ${light}（覆蓋率 ${dataCoveragePct}%｜財務 ${financialScore}｜運營 ${operationScore}｜資金交易 ${tradingScore}｜合規 ${complianceScore}）${vetoTriggered ? "［一票否決生效］" : ""}`;

  return {
    stock_code: input.stock_code,
    asset_type_used: assetType,
    total_score: totalScore,
    neutral_filled_score: neutralFilledScore,
    observed_score: observedScore,
    risk_level: riskLevel,
    light,
    data_coverage_pct: dataCoveragePct,
    provided_metrics_count: providedCount,
    applicable_metrics_count: applicableCount,
    score_confidence: scoreConfidence,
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
      passed: scoreMatchesLight,
      weighted_sum_raw: neutralFilledScore,
      notes: selfCheckNotes,
    },
    summary_line: summaryLine,
  };
}
