/**
 * Stage 2: Fundamental & Growth Quality deterministic evaluator
 * Strictly follows references/stage-fundamental.md.
 */

export interface FundamentalInput {
  stock_code: string;
  annual_revenues?: number[]; // Oldest to newest (typically 5 years)
  annual_net_incomes?: number[]; // Oldest to newest (typically 5 years)
  quarterly_gross_margins_pct?: number[]; // Oldest to newest (up to 8 quarters)
  operating_cash_flow?: number;
  latest_net_income?: number;
  rd_expense?: number;
  latest_revenue?: number;
  is_tech_stock?: boolean;
  pe?: number;
  pe_5y_percentile?: number; // 0-100
  peer_median_pe?: number;
  expected_eps_growth_pct?: number;
  latest_monthly_revenue_yoy_pct?: number;
  recent_3m_revenue_yoy_pct?: number;
}

export interface FundamentalResult {
  stock_code: string;
  growth_resilience: {
    rating: "持續穩定成長" | "週期性爆發" | "穩健成長" | "階段性恢復" | "成長停滯" | "未獲取";
    revenue_cagr_pct: number | null;
    revenue_positive_yoy_years: number | null;
    net_income_cagr_pct: number | null;
    net_income_cagr_note: string | null;
    net_income_positive_yoy_years: number | null;
    years_evaluated: number;
    short_history_note: string | null;
  };
  profitability_quality: {
    rating: "健康" | "觀察" | "警戒" | "未獲取";
    gross_margin_trend: "改善（連3季上升）" | "警戒（連3季下滑）" | "震盪持平" | "未獲取";
    cash_to_net_income_ratio: number | null;
    cash_quality_rating: "健康" | "觀察" | "警戒" | "未獲取";
  };
  rd_intensity: {
    applicable: boolean;
    rd_to_revenue_pct: number | null;
    assessment: string;
  };
  valuation: {
    position: "低位" | "中位" | "高位" | "未獲取";
    pe: number | null;
    pe_5y_percentile: number | null;
    peer_median_pe: number | null;
    peg: number | null;
    peg_assessment: string | null;
  };
  tw_monthly_revenue: {
    latest_yoy_pct: number | null;
    recent_3m_yoy_pct: number | null;
  };
  summary_lines: [string, string, string];
  missing_fields: string[];
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function computeSeriesMetrics(series?: number[]): {
  cagr: number | null;
  positiveYears: number | null;
  hasLoss: boolean;
  recent2Positive: boolean;
  years: number;
} {
  if (!series || series.length < 2) {
    return {
      cagr: null,
      positiveYears: null,
      hasLoss: false,
      recent2Positive: false,
      years: series?.length ?? 0,
    };
  }

  let positiveYears = 0;
  const yoyFlags: boolean[] = [];
  for (let i = 1; i < series.length; i++) {
    const prev = series[i - 1]!;
    const curr = series[i]!;
    const isPos = curr > prev;
    if (isPos) positiveYears++;
    yoyFlags.push(isPos);
  }

  const first = series[0]!;
  const last = series[series.length - 1]!;
  const hasLoss = series.some((v) => v <= 0);
  const periods = series.length - 1;
  const cagr =
    !hasLoss && first > 0 && last > 0
      ? round2((Math.pow(last / first, 1 / periods) - 1) * 100)
      : null;

  const recent2Positive =
    yoyFlags.length >= 2
      ? Boolean(yoyFlags[yoyFlags.length - 1] && yoyFlags[yoyFlags.length - 2])
      : Boolean(yoyFlags[yoyFlags.length - 1]);

  return {
    cagr,
    positiveYears,
    hasLoss,
    recent2Positive,
    years: series.length,
  };
}

export function evaluateFundamentals(input: FundamentalInput): FundamentalResult {
  const missing: string[] = [];

  const rev = computeSeriesMetrics(input.annual_revenues);
  const ni = computeSeriesMetrics(input.annual_net_incomes);

  if (rev.years < 2) missing.push("annual_revenues");
  if (ni.years < 2) missing.push("annual_net_incomes");

  let growthRating: FundamentalResult["growth_resilience"]["rating"] = "未獲取";
  if (rev.cagr != null && rev.positiveYears != null) {
    if (rev.cagr > 15 && rev.positiveYears >= 4) {
      growthRating = "持續穩定成長";
    } else if (rev.cagr > 15 && rev.positiveYears <= 3) {
      growthRating = "週期性爆發";
    } else if (rev.cagr >= 5 && rev.cagr <= 15 && rev.positiveYears >= 4) {
      growthRating = "穩健成長";
    } else if (rev.cagr < 5 && rev.recent2Positive) {
      growthRating = "階段性恢復";
    } else {
      growthRating = "成長停滯";
    }
  }

  const yearsEvaluated = Math.max(rev.years, ni.years);
  const shortHistoryNote =
    yearsEvaluated > 0 && yearsEvaluated < 5
      ? `上市未滿5年，以 ${yearsEvaluated} 年計`
      : null;

  const netIncomeCagrNote = ni.hasLoss
    ? "不適用（區間內有虧損），請改用逐年描述"
    : null;

  // Gross margin 8-quarter trend (last 3 consecutive changes)
  let gmTrend: FundamentalResult["profitability_quality"]["gross_margin_trend"] = "未獲取";
  if (input.quarterly_gross_margins_pct && input.quarterly_gross_margins_pct.length >= 4) {
    const tail = input.quarterly_gross_margins_pct.slice(-4);
    const rising3 = tail[1]! > tail[0]! && tail[2]! > tail[1]! && tail[3]! > tail[2]!;
    const falling3 = tail[1]! < tail[0]! && tail[2]! < tail[1]! && tail[3]! < tail[2]!;
    if (rising3) gmTrend = "改善（連3季上升）";
    else if (falling3) gmTrend = "警戒（連3季下滑）";
    else gmTrend = "震盪持平";
  } else {
    missing.push("quarterly_gross_margins_pct");
  }

  // Cash-to-net-income ratio
  let cashRatio: number | null = null;
  let cashRating: FundamentalResult["profitability_quality"]["cash_quality_rating"] = "未獲取";
  if (
    input.operating_cash_flow != null &&
    input.latest_net_income != null &&
    input.latest_net_income !== 0
  ) {
    cashRatio = round2(input.operating_cash_flow / input.latest_net_income);
    if (input.latest_net_income < 0) {
      cashRating = "警戒";
    } else if (cashRatio >= 1) {
      cashRating = "健康";
    } else if (cashRatio >= 0.5) {
      cashRating = "觀察";
    } else {
      cashRating = "警戒";
    }
  } else {
    missing.push("operating_cash_flow/latest_net_income");
  }

  // Combined profitability quality rating
  let profRating: FundamentalResult["profitability_quality"]["rating"] = "未獲取";
  if (cashRating !== "未獲取" || gmTrend !== "未獲取") {
    if (cashRating === "警戒" || gmTrend === "警戒（連3季下滑）") {
      profRating = "警戒";
    } else if (cashRating === "觀察") {
      profRating = "觀察";
    } else if (cashRating === "健康" || gmTrend === "改善（連3季上升）") {
      profRating = "健康";
    } else {
      profRating = "觀察";
    }
  }

  // R&D intensity (tech stocks)
  const applicableRd = input.is_tech_stock ?? (input.rd_expense != null);
  let rdPct: number | null = null;
  let rdAssessment = "非科技股跳過本項";
  if (applicableRd) {
    const baseRev =
      input.latest_revenue ??
      (input.annual_revenues?.length
        ? input.annual_revenues[input.annual_revenues.length - 1]
        : undefined);
    if (input.rd_expense != null && baseRev != null && baseRev > 0) {
      rdPct = round2((input.rd_expense / baseRev) * 100);
      if (rdPct > 15) {
        rdAssessment = "高強度研發（>15%），具技術護城河但須留意商業化回款壓力";
      } else if (rdPct > 5) {
        rdAssessment = "具成長底蘊（>5%）";
      } else {
        rdAssessment = "研發強度偏低（≤5%）";
      }
    } else {
      rdAssessment = "未獲取";
      missing.push("rd_expense/latest_revenue");
    }
  }

  // Valuation percentile & PEG
  let valPos: FundamentalResult["valuation"]["position"] = "未獲取";
  if (input.pe_5y_percentile != null) {
    if (input.pe_5y_percentile < 20) valPos = "低位";
    else if (input.pe_5y_percentile <= 80) valPos = "中位";
    else valPos = "高位";
  } else {
    missing.push("pe_5y_percentile");
  }

  let peg: number | null = null;
  let pegAssessment: string | null = null;
  if (
    input.pe != null &&
    input.expected_eps_growth_pct != null &&
    input.expected_eps_growth_pct > 0
  ) {
    peg = round2(input.pe / input.expected_eps_growth_pct);
    pegAssessment = peg < 1 ? "PEG < 1，相對成長性合理" : "PEG ≥ 1，估值偏貴或已反映成長";
  }

  const line1 = `成長韌性：${growthRating}（營收CAGR ${rev.cagr != null ? `${rev.cagr}%` : "未獲取"}／正成長 ${rev.positiveYears ?? "未獲取"} 年；淨利CAGR ${ni.cagr != null ? `${ni.cagr}%` : netIncomeCagrNote ?? "未獲取"}／正成長 ${ni.positiveYears ?? "未獲取"} 年）`;
  const line2 = `獲利品質：${profRating}（毛利率趨勢：${gmTrend}；淨利現金含量：${cashRatio != null ? cashRatio : "未獲取"}）`;
  const line3 = `估值位階：${valPos}（PE ${input.pe ?? "未獲取"} 落在 5 年 ${input.pe_5y_percentile != null ? `${input.pe_5y_percentile}%` : "未獲取"} 分位；同業中位數 ${input.peer_median_pe ?? "未獲取"}）`;

  return {
    stock_code: input.stock_code,
    growth_resilience: {
      rating: growthRating,
      revenue_cagr_pct: rev.cagr,
      revenue_positive_yoy_years: rev.positiveYears,
      net_income_cagr_pct: ni.cagr,
      net_income_cagr_note: netIncomeCagrNote,
      net_income_positive_yoy_years: ni.positiveYears,
      years_evaluated: yearsEvaluated,
      short_history_note: shortHistoryNote,
    },
    profitability_quality: {
      rating: profRating,
      gross_margin_trend: gmTrend,
      cash_to_net_income_ratio: cashRatio,
      cash_quality_rating: cashRating,
    },
    rd_intensity: {
      applicable: applicableRd,
      rd_to_revenue_pct: rdPct,
      assessment: rdAssessment,
    },
    valuation: {
      position: valPos,
      pe: input.pe ?? null,
      pe_5y_percentile: input.pe_5y_percentile ?? null,
      peer_median_pe: input.peer_median_pe ?? null,
      peg,
      peg_assessment: pegAssessment,
    },
    tw_monthly_revenue: {
      latest_yoy_pct: input.latest_monthly_revenue_yoy_pct ?? null,
      recent_3m_yoy_pct: input.recent_3m_revenue_yoy_pct ?? null,
    },
    summary_lines: [line1, line2, line3],
    missing_fields: missing,
  };
}
