import { describe, expect, it } from "vitest";
import { generateActionPlan } from "../src/domain/action-plan.js";
import { analyzeTwDayTrading } from "../src/domain/daytrading.js";
import { evaluateFundamentals } from "../src/domain/fundamental.js";
import { performTechnicalAnalysis, type OhlcvBar } from "../src/domain/indicators.js";
import { evaluateRiskRadar } from "../src/domain/risk-radar.js";
import { routeSymbol } from "../src/domain/routing.js";

function makeBars(count: number, basePrice = 100): OhlcvBar[] {
  const startMs = Date.parse("2026-01-01T00:00:00Z");
  return Array.from({ length: count }, (_, i) => {
    const close = basePrice + i * 0.5;
    return {
      date: new Date(startMs + i * 86_400_000).toISOString().slice(0, 10),
      open: close - 0.5,
      high: close + 2,
      low: close - 2,
      close,
      volume: 100_000 + i * 1000,
    };
  });
}

describe("routeSymbol", () => {
  it("routes TW, US, HK, CN symbols and Chinese aliases accurately", () => {
    expect(routeSymbol("2330")).toMatchObject({ status: "resolved", market: "TW", normalizedCode: "2330" });
    expect(routeSymbol("台積電")).toMatchObject({ status: "resolved", market: "TW", normalizedCode: "2330" });
    expect(routeSymbol("6488.TWO")).toMatchObject({ status: "resolved", market: "TW", yahooCandidates: ["6488.TWO"] });
    expect(routeSymbol("NVDA")).toMatchObject({ status: "resolved", market: "US", yahooCandidates: ["NVDA"] });
    expect(routeSymbol("BRK.B")).toMatchObject({ status: "resolved", market: "US", yahooCandidates: ["BRK-B"] });
    expect(routeSymbol("0700.HK")).toMatchObject({ status: "resolved", market: "HK", normalizedCode: "0700.HK" });
    expect(routeSymbol("600519")).toMatchObject({ status: "resolved", market: "CN", yahooCandidates: ["600519.SS"] });
    expect(routeSymbol("300750")).toMatchObject({ status: "resolved", market: "CN", yahooCandidates: ["300750.SZ"] });
  });

  it("returns ambiguous rather than guessing unknown strings", () => {
    expect(routeSymbol("某未知公司XYZ123").status).toBe("ambiguous");
  });
});

describe("evaluateFundamentals", () => {
  it("classifies sustained stable growth, profitability quality, and valuation percentile", () => {
    const res = evaluateFundamentals({
      stock_code: "2330",
      annual_revenues: [100, 120, 145, 175, 220],
      annual_net_incomes: [30, 38, 46, 58, 75],
      quarterly_gross_margins_pct: [51, 52, 53.5, 55],
      operating_cash_flow: 90,
      latest_net_income: 75,
      rd_expense: 18,
      latest_revenue: 220,
      is_tech_stock: true,
      pe: 22,
      pe_5y_percentile: 45,
      peer_median_pe: 25,
      expected_eps_growth_pct: 25,
    });

    expect(res.growth_resilience.rating).toBe("持續穩定成長");
    expect(res.growth_resilience.revenue_positive_yoy_years).toBe(4);
    expect(res.profitability_quality.gross_margin_trend).toBe("改善（連3季上升）");
    expect(res.profitability_quality.cash_quality_rating).toBe("健康");
    expect(res.valuation.position).toBe("中位");
    expect(res.valuation.peg).toBeCloseTo(0.88, 2);
  });
});

describe("evaluateRiskRadar", () => {
  it("applies non-deferred FCF margin and CCC >20% YoY growth boost", () => {
    const res = evaluateRiskRadar({
      stock_code: "NVDA",
      debt_to_asset_ratio_pct: 35,
      net_income_cash_ratio: 1.6,
      revenue_yoy_pct: 60,
      operation_model: "non_deferred",
      fcf_margin_pct: 55,
      cash_conversion_cycle_days: 100, // base 30 -> boosted to 60 because YoY > 20%
      major_shareholder_continuous_selling: false,
      block_trade_discount_pct: 0,
      single_day_change_pct: -1.5,
      abnormal_move_trigger: "none",
      has_investigation_or_disposal_or_delisting: false,
    });

    expect(res.ccc_growth_adjusted).toBe(true);
    expect(res.dimension_scores.operation).toBe(80); // (100 + 60) / 2
    expect(res.light).toBe("🟢");
    expect(res.self_check.passed).toBe(true);
  });

  it("enforces compliance veto capping total score at 59 and forcing red light", () => {
    const res = evaluateRiskRadar({
      stock_code: "9999",
      debt_to_asset_ratio_pct: 20,
      net_income_cash_ratio: 2.5,
      revenue_yoy_pct: 30,
      fcf_margin_pct: 30,
      cash_conversion_cycle_days: 20,
      major_shareholder_continuous_selling: false,
      block_trade_discount_pct: 0,
      single_day_change_pct: 1,
      abnormal_move_trigger: "none",
      has_investigation_or_disposal_or_delisting: true,
    });

    expect(res.veto_triggered).toBe(true);
    expect(res.dimension_scores.compliance).toBe(0);
    expect(res.total_score).toBeLessThanOrEqual(59);
    expect(res.light).toBe("🔴");
    expect(res.self_check.passed).toBe(true);
  });

  it("rebalances weights when focus_dimension is set", () => {
    const res = evaluateRiskRadar({
      stock_code: "2330",
      focus_dimension: "financial",
    });
    expect(res.weights.financial).toBeCloseTo(0.45, 2);
    expect(res.neutral_defaults_used.length).toBeGreaterThan(0);
    expect(res.data_coverage_pct).toBe(0);
    expect(res.light).toBe("⚪");
    expect(res.risk_level).toBe("資料不足");
  });

  it("prevents low-coverage US equity (e.g. BRK.B with only quote data) from being misclassified as red high risk", () => {
    const res = evaluateRiskRadar({
      stock_code: "BRK.B",
      single_day_change_pct: 0.41,
    });
    expect(res.data_coverage_pct).toBe(10);
    expect(res.score_confidence).toBe("低（資料不足）");
    expect(res.neutral_filled_score).toBe(53.75);
    expect(res.observed_score).toBe(100);
    expect(res.light).toBe("⚪");
    expect(res.risk_level).toBe("資料不足");
    expect(res.total_score).toBe(75);
    expect(res.self_check.passed).toBe(true);
  });

  it("still flags red high risk on low coverage when observed trading signals crash or compliance veto triggers", () => {
    const crash = evaluateRiskRadar({
      stock_code: "CRASH",
      single_day_change_pct: -9.8,
      abnormal_move_trigger: "limit_down",
    });
    expect(crash.data_coverage_pct).toBe(20);
    expect(crash.observed_score).toBe(0);
    expect(crash.light).toBe("🔴");
    expect(crash.risk_level).toBe("高風險");

    const veto = evaluateRiskRadar({
      stock_code: "VETO",
      has_investigation_or_disposal_or_delisting: true,
    });
    expect(veto.veto_triggered).toBe(true);
    expect(veto.light).toBe("🔴");
    expect(veto.total_score).toBeLessThanOrEqual(59);
  });

  it("evaluates ETFs without penalizing missing corporate financials or CCC", () => {
    const twEtf = evaluateRiskRadar({
      stock_code: "0050",
      asset_type: "etf",
      single_day_change_pct: 2.53,
      abnormal_move_trigger: "none",
      has_investigation_or_disposal_or_delisting: false,
    });
    expect(twEtf.asset_type_used).toBe("etf");
    expect(twEtf.dimension_scores.financial).toBeNull();
    expect(twEtf.dimension_scores.operation).toBeNull();
    expect(twEtf.weights.financial).toBe(0);
    expect(twEtf.weights.operation).toBe(0);
    expect(twEtf.data_coverage_pct).toBe(100);
    expect(twEtf.score_confidence).toBe("高");
    expect(twEtf.total_score).toBe(100);
    expect(twEtf.light).toBe("🟢");
    expect(twEtf.neutral_defaults_used).toEqual([]);

    const usEtf = evaluateRiskRadar({
      stock_code: "SCHG",
      asset_type: "etf",
      single_day_change_pct: 0.66,
      abnormal_move_trigger: "none",
    });
    expect(usEtf.data_coverage_pct).toBeCloseTo(66.7, 1);
    expect(usEtf.score_confidence).toBe("中");
    expect(usEtf.total_score).toBe(85);
    expect(usEtf.light).toBe("🟢");
    expect(usEtf.neutral_defaults_used).toEqual(["合規紅線（近12月立案/處置）"]);
  });

  it("floors high-debt banks at 50 while preserving actual high score for low-debt financials like BRK.B", () => {
    const bank = evaluateRiskRadar({
      stock_code: "2881",
      is_financial_sector: true,
      debt_to_asset_ratio_pct: 89.5,
      revenue_yoy_pct: 10,
      single_day_change_pct: -0.8,
      abnormal_move_trigger: "none",
      has_investigation_or_disposal_or_delisting: false,
    });
    expect(bank.metric_breakdown.debt_to_asset_ratio?.score).toBe(50);

    const brk = evaluateRiskRadar({
      stock_code: "BRK.B",
      is_financial_sector: true,
      debt_to_asset_ratio_pct: 41.11,
      net_income_cash_ratio: 0.69,
      revenue_yoy_pct: 0.01,
      fcf_margin_pct: 6.74,
      single_day_change_pct: 0.41,
      abnormal_move_trigger: "none",
    });
    expect(brk.metric_breakdown.debt_to_asset_ratio?.score).toBe(100);
    expect(brk.dimension_scores.financial).toBe(65.5);
    expect(brk.total_score).toBe(60.15);
    expect(brk.light).toBe("🟡");
  });
});

describe("generateActionPlan", () => {
  it("computes position sizing, pullback flag, stop-loss max formula, and caps to profile limit", () => {
    const res = generateActionPlan({
      stock_code: "2330",
      market: "TW",
      current_price: 1000,
      risk_score: 72,
      max_single_position_pct: 10,
      risk_tolerance: "medium",
      total_capital: 2_000_000,
      nearest_strong_support: 960,
      nearest_strong_resistance: 1080,
      atr: 25,
      consensus_target_median: 1200,
    });

    expect(res.position_sizing.suggested_position_pct).toBe(8);
    expect(res.position_sizing.estimated_amount).toBe(160_000);
    expect(res.conclusion).toBe("建倉");
    // max(960 * 0.97 = 931.2, 1000 - 50 = 950) => 950
    expect(res.stop_loss.stop_price).toBe(950);
    expect(res.disclaimer).toContain("僅供研究參考");
  });

  it("forces 0% position and 不建倉 on compliance veto", () => {
    const res = generateActionPlan({
      stock_code: "9999",
      market: "TW",
      current_price: 50,
      risk_score: 55,
      compliance_veto: true,
    });
    expect(res.position_sizing.suggested_position_pct).toBe(0);
    expect(res.conclusion).toBe("不建倉");
  });
});

describe("analyzeTwDayTrading", () => {
  const indicators = performTechnicalAnalysis({
    stock_code: "6239",
    market: "TW",
    historical: makeBars(40, 150),
  });

  it("suppresses playbook when disposal stock blocks Gate", () => {
    const res = analyzeTwDayTrading({
      stock_code: "6239",
      indicators,
      gate: {
        is_eligible_day_trading: true,
        is_suspended_day_trading: false,
        is_disposal_stock: true,
        is_notice_stock: true,
        source_note: "test fixture",
      },
    });
    expect(res.gate_status).toBe("blocked");
    expect(res.playbook).toBeNull();
    expect(res.gate_warning).toContain("不可（或受限）當沖");
  });

  it("generates playbook with <=0.5x ATR stop-loss and concentration warning when Gate passes", () => {
    const res = analyzeTwDayTrading({
      stock_code: "6239",
      indicators,
      gate: {
        is_eligible_day_trading: true,
        is_suspended_day_trading: false,
        is_disposal_stock: false,
        is_notice_stock: false,
        source_note: "test fixture",
      },
      total_capital_twd: 1_000_000,
      max_single_position_pct: 10,
      existing_holding_value_twd: 250_000,
    });
    expect(res.gate_status).toBe("passed");
    expect(res.playbook).not.toBeNull();
    expect(res.intraday_risk.max_stop_distance_twd).toBeCloseTo(
      (indicators.technical_indicators.atr.atr ?? 0) * 0.5,
      2,
    );
    expect(res.intraday_risk.recommended_daily_loss_cap_twd).toBe(10_000);
    expect(res.intraday_risk.concentration_warning).toContain("2.5 倍");
  });
});
