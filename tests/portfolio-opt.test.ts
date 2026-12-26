import { describe, expect, it } from "vitest";
import {
  alignAssetCloses,
  computeCovAndCorr,
  computeErcWeights,
  computeHrpWeights,
  computeInverseVolatilityWeights,
  computePortfolioMetrics,
  computeRebalancingPlan,
  computeRiskContributionsPct,
} from "../src/domain/portfolio-opt.js";

function makeBars(closes: number[], start = "2026-01-01") {
  const startMs = Date.parse(`${start}T00:00:00Z`);
  return closes.map((c, i) => ({
    date: new Date(startMs + i * 86_400_000).toISOString().slice(0, 10),
    open: c,
    high: c,
    low: c,
    close: c,
    volume: 1000,
  }));
}

describe("portfolio-opt math engine", () => {
  it("aligns trading dates and computes correlation matrix", () => {
    const a = makeBars(Array.from({ length: 40 }, (_, i) => 100 + i));
    const b = makeBars(Array.from({ length: 40 }, (_, i) => 200 + i * 2));
    const { aligned, dates, method } = alignAssetCloses([
      { symbol: "A", market: "US", currency: "USD", bars: a },
      { symbol: "B", market: "US", currency: "USD", bars: b },
    ]);
    expect(method).toBe("intersection");
    expect(dates).toHaveLength(40);
    expect(aligned[0]!.daily_returns).toHaveLength(39);

    const { corr } = computeCovAndCorr(aligned.map((x) => x.daily_returns));
    expect(corr[0]![1]).toBeGreaterThan(0.99);
  });

  it("HRP groups correlated pair and allocates more weight to independent low-corr asset", () => {
    // 3 equal-volatility assets (vol = 20%): A & B have corr = 0.90, C is independent (corr = 0.0)
    const v = 0.04; // 20%^2
    const cov = [
      [v, 0.9 * v, 0],
      [0.9 * v, v, 0],
      [0, 0, v],
    ];
    const corr = [
      [1, 0.9, 0],
      [0.9, 1, 0],
      [0, 0, 1],
    ];

    const hrp = computeHrpWeights(cov, corr);
    const sum = hrp.weights.reduce((acc, x) => acc + x, 0);
    expect(sum).toBeCloseTo(1, 6);
    // Independent asset C should receive higher weight than each of the redundant correlated twins A & B
    expect(hrp.weights[2]!).toBeGreaterThan(hrp.weights[0]!);
    expect(hrp.weights[2]!).toBeGreaterThan(hrp.weights[1]!);
    expect(hrp.weights[0]!).toBeCloseTo(hrp.weights[1]!, 4);
  });

  it("ERC equalizes Euler risk contributions across assets with different volatilities", () => {
    // Assets with vols 10%, 20%, 40% and mild positive correlation
    const vols = [0.1, 0.2, 0.4];
    const corr = [
      [1, 0.2, 0.1],
      [0.2, 1, 0.3],
      [0.1, 0.3, 1],
    ];
    const cov = vols.map((vi, i) => vols.map((vj, j) => vi * vj * corr[i]![j]!));

    const erc = computeErcWeights(cov);
    expect(erc.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);

    const rcPct = computeRiskContributionsPct(erc, cov);
    for (const rc of rcPct) {
      expect(rc).toBeCloseTo(33.33, 0);
    }

    const invVol = computeInverseVolatilityWeights(vols);
    expect(invVol[0]!).toBeGreaterThan(invVol[1]!);
    expect(invVol[1]!).toBeGreaterThan(invVol[2]!);
  });

  it("computes accurate max drawdown, CVaR <= VaR, and Effective N", () => {
    // Asset rises from 100 -> 120 -> drops 25% to 90 -> recovers to 108
    const r = [0.1, 0.090909, -0.15, -0.117647, 0.1, 0.090909];
    const returnsMatrix = [r, r];
    const { covAnnual } = computeCovAndCorr(returnsMatrix);
    const metrics = computePortfolioMetrics([0.5, 0.5], returnsMatrix, covAnnual, 4.0);

    expect(metrics.max_drawdown_pct).toBeCloseTo(-25.0, 0);
    expect(metrics.cvar_95_daily_pct).toBeLessThanOrEqual(metrics.var_95_daily_pct);
    expect(metrics.effective_n_assets).toBeCloseTo(2.0, 2);
  });

  it("computes buy-only DCA rebalancing reducing drift without selling any asset", () => {
    // Target: SCHG 55%, BRK.B 35%, IAUM 10%.
    // Current values: SCHG $6,200 (62%), BRK.B $3,000 (30%), IAUM $800 (8%) -> Total $10,000.
    // New DCA cash: $1,000 -> projected total $11,000 -> targets: $6,050 / $3,850 / $1,100.
    // SCHG is already above $6,050 -> buy $0; BRK.B shortfall $850, IAUM shortfall $300.
    const plan = computeRebalancingPlan({
      symbols: ["SCHG", "BRK.B", "IAUM"],
      markets: ["US", "US", "US"],
      prices: [33.76, 587.84, 36.17],
      currentValues: [6200, 3000, 800],
      currentWeights: [0.62, 0.3, 0.08],
      targetWeights: [0.55, 0.35, 0.1],
      targetSource: "使用者設定目標權重",
      mode: "buy_only_dca",
      newCashToInvest: 1000,
      driftThresholdPct: 3,
    });

    expect(plan.mode).toBe("buy_only_dca");
    expect(plan.projected_total_value).toBe(11000);
    expect(plan.actions.every((a) => a.action !== "賣出")).toBe(true);
    expect(plan.actions[0]!.amount_delta).toBe(0); // SCHG overweight -> hold
    expect(plan.actions[1]!.amount_delta).toBeCloseTo((850 / 1150) * 1000, 1); // BRK.B
    expect(plan.actions[2]!.amount_delta).toBeCloseTo((300 / 1150) * 1000, 1); // IAUM
    expect(plan.max_abs_drift_after_pct).toBeLessThan(plan.max_abs_drift_before_pct);
  });
});
