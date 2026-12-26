/**
 * Portfolio Analytics, Optimization (HRP / ERC / Inverse-Vol) & Buy-Only DCA Rebalancing
 * Inspired by PyPortfolioOpt, implemented in zero-dependency TypeScript for Cloudflare Workers.
 *
 * Includes:
 * - Multi-asset trading-day alignment & annualized return / covariance / correlation matrices
 * - Portfolio metrics: CAGR, Volatility, Sharpe, Sortino, Max Drawdown, 95% VaR & CVaR,
 *   Effective N (1/HHI), and Euler Risk Contribution %
 * - Optimizers: Inverse Volatility, Hierarchical Risk Parity (Lopez de Prado 2016),
 *   and Equal Risk Contribution (Risk Parity via cyclical coordinate descent)
 * - Rebalancing: Full drift table + "buy-only DCA" allocation minimizing drift without selling
 */

import type { OhlcvBar } from "./indicators.js";
import { fetchYahooHistory } from "./market-data.js";
import { routeSymbol, type MarketCode } from "./routing.js";

const TRADING_DAYS_PER_YEAR = 252;
const MANDATORY_DISCLAIMER = "僅供研究參考，非投資建議，下單與盈虧自負。";

export interface PortfolioAssetInput {
  symbol: string;
  market?: MarketCode;
  current_value?: number; // Current holding value in common base currency
  shares?: number; // Optional share count (used if current_value omitted & single currency)
  target_weight_pct?: number; // Optional target allocation weight (0-100)
  role_note?: string;
}

export interface PortfolioAnalysisInput {
  assets: PortfolioAssetInput[];
  range?: "6mo" | "1y" | "2y";
  risk_free_rate_pct?: number; // Annual risk-free rate %, default 4.0
  new_cash_to_invest?: number; // Optional new DCA contribution for buy-only rebalancing
  rebalance_mode?: "buy_only_dca" | "full_rebalance";
  optimization_target?: "target_weights" | "hrp" | "erc" | "inverse_volatility";
  drift_threshold_pct?: number; // Trigger threshold for rebalance flag, default 3.0%
}

export interface AlignedAssetSeries {
  symbol: string;
  market: MarketCode;
  currency: string | null;
  latest_price: number;
  aligned_closes: number[];
  daily_returns: number[];
}

export interface PortfolioMetrics {
  annualized_return_pct: number;
  annualized_volatility_pct: number;
  sharpe_ratio: number;
  sortino_ratio: number;
  max_drawdown_pct: number;
  var_95_daily_pct: number;
  cvar_95_daily_pct: number;
  effective_n_assets: number;
}

export interface AssetAllocationRow {
  symbol: string;
  market: MarketCode;
  role_note: string | null;
  latest_price: number;
  annualized_return_pct: number;
  annualized_volatility_pct: number;
  current_weight_pct: number;
  target_weight_pct: number | null;
  drift_pct: number | null;
  risk_contribution_pct: number;
  hrp_weight_pct: number;
  erc_weight_pct: number;
  inverse_vol_weight_pct: number;
}

export interface RebalanceActionRow {
  symbol: string;
  action: "買入" | "賣出" | "維持";
  current_weight_pct: number;
  target_weight_pct: number;
  projected_weight_pct: number;
  amount_delta: number;
  estimated_shares: number | null;
  note: string;
}

export interface PortfolioAnalysisResult {
  status: "ok" | "error";
  error_note: string | null;
  window: {
    range: string;
    aligned_trading_days: number;
    start_date: string | null;
    end_date: string | null;
    alignment_method: "intersection" | "forward_fill";
    risk_free_rate_pct: number;
  };
  current_portfolio: {
    weight_basis: "current_value" | "shares_x_price" | "target_weights" | "equal_weight";
    total_current_value: number | null;
    metrics: PortfolioMetrics;
  } | null;
  optimized_models: {
    hrp: {
      weights_pct: Record<string, number>;
      cluster_order: string[];
      metrics: PortfolioMetrics;
    };
    erc: {
      weights_pct: Record<string, number>;
      metrics: PortfolioMetrics;
    };
    inverse_volatility: {
      weights_pct: Record<string, number>;
      metrics: PortfolioMetrics;
    };
  } | null;
  correlation: {
    matrix: Record<string, Record<string, number>>;
    high_correlation_pairs: Array<{ pair: string; correlation: number; warning: string }>;
    low_correlation_hedges: Array<{ pair: string; correlation: number; note: string }>;
  } | null;
  assets: AssetAllocationRow[];
  rebalancing_plan: {
    mode: "buy_only_dca" | "full_rebalance";
    target_source: string;
    new_cash_to_invest: number;
    projected_total_value: number | null;
    max_abs_drift_before_pct: number;
    max_abs_drift_after_pct: number;
    actions: RebalanceActionRow[];
  } | null;
  warnings: string[];
  data_sources: string[];
  disclaimer: string;
  fetch_time_utc: string;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round3(n: number): number {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function matVec(mat: number[][], vec: number[]): number[] {
  return mat.map((row) => dot(row, vec));
}

function quadForm(vec: number[], mat: number[][]): number {
  return dot(vec, matVec(mat, vec));
}

/**
 * Align multiple OHLCV series onto shared trading dates.
 * Prefers strict date intersection; falls back to forward-fill if < 30 common dates exist.
 */
export function alignAssetCloses(
  seriesList: Array<{
    symbol: string;
    market: MarketCode;
    currency: string | null;
    bars: OhlcvBar[];
  }>,
): {
  aligned: AlignedAssetSeries[];
  dates: string[];
  method: "intersection" | "forward_fill";
} {
  const maps = seriesList.map((s) => {
    const m = new Map<string, number>();
    for (const b of s.bars) {
      if (b.close > 0) m.set(b.date, b.close);
    }
    return m;
  });

  // 1. Try strict intersection
  const firstDates = [...maps[0]!.keys()];
  const intersected = firstDates
    .filter((d) => maps.every((m) => m.has(d)))
    .sort((a, b) => a.localeCompare(b));

  let chosenDates = intersected;
  let method: "intersection" | "forward_fill" = "intersection";

  if (intersected.length < 30) {
    // Fallback: union of dates starting from the latest start date across all assets, forward-filled
    const latestStart = seriesList
      .map((s) => s.bars[0]?.date ?? "")
      .sort()
      .pop()!;
    const unionSet = new Set<string>();
    for (const m of maps) {
      for (const d of m.keys()) {
        if (d >= latestStart) unionSet.add(d);
      }
    }
    chosenDates = [...unionSet].sort((a, b) => a.localeCompare(b));
    method = "forward_fill";
  }

  const aligned: AlignedAssetSeries[] = seriesList.map((s, idx) => {
    const m = maps[idx]!;
    const closes: number[] = [];
    let lastValid = s.bars[0]?.close ?? 0;
    for (const d of chosenDates) {
      const val = m.get(d);
      if (val != null) {
        lastValid = val;
        closes.push(val);
      } else {
        closes.push(lastValid);
      }
    }
    const returns: number[] = [];
    for (let i = 1; i < closes.length; i++) {
      const prev = closes[i - 1]!;
      returns.push(prev > 0 ? (closes[i]! - prev) / prev : 0);
    }
    return {
      symbol: s.symbol,
      market: s.market,
      currency: s.currency,
      latest_price: closes[closes.length - 1] ?? 0,
      aligned_closes: closes,
      daily_returns: returns,
    };
  });

  return { aligned, dates: chosenDates, method };
}

/**
 * Compute annualized sample covariance & correlation matrices from aligned daily returns.
 */
export function computeCovAndCorr(returnsMatrix: number[][]): {
  covAnnual: number[][];
  corr: number[][];
  volsAnnual: number[];
} {
  const n = returnsMatrix.length;
  const t = returnsMatrix[0]?.length ?? 0;
  const means = returnsMatrix.map((r) => mean(r));
  const denom = Math.max(1, t - 1);

  const covAnnual: number[][] = Array.from({ length: n }, () => Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let s = 0;
      const ri = returnsMatrix[i]!;
      const rj = returnsMatrix[j]!;
      const mi = means[i]!;
      const mj = means[j]!;
      for (let k = 0; k < t; k++) {
        s += (ri[k]! - mi) * (rj[k]! - mj);
      }
      const c = (s / denom) * TRADING_DAYS_PER_YEAR;
      covAnnual[i]![j] = c;
      covAnnual[j]![i] = c;
    }
  }

  const volsAnnual = covAnnual.map((row, i) => Math.sqrt(Math.max(1e-12, row[i]!)));
  const corr: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => {
      if (i === j) return 1;
      const val = covAnnual[i]![j]! / (volsAnnual[i]! * volsAnnual[j]!);
      return Math.max(-1, Math.min(1, val));
    }),
  );

  return { covAnnual, corr, volsAnnual };
}

/**
 * Evaluate exact portfolio performance & risk metrics given weights and daily return series.
 */
export function computePortfolioMetrics(
  weights: number[],
  returnsMatrix: number[][],
  covAnnual: number[][],
  riskFreeRatePct = 4.0,
): PortfolioMetrics {
  const t = returnsMatrix[0]?.length ?? 0;
  const portDailyReturns: number[] = [];
  let equity = 1.0;
  let peak = 1.0;
  let maxDd = 0;

  for (let k = 0; k < t; k++) {
    let r = 0;
    for (let i = 0; i < weights.length; i++) {
      r += weights[i]! * returnsMatrix[i]![k]!;
    }
    portDailyReturns.push(r);
    equity *= 1 + r;
    if (equity > peak) peak = equity;
    const dd = (equity - peak) / peak;
    if (dd < maxDd) maxDd = dd;
  }

  const annReturn =
    t > 0 && equity > 0 ? Math.pow(equity, TRADING_DAYS_PER_YEAR / t) - 1 : 0;
  const portVar = Math.max(1e-12, quadForm(weights, covAnnual));
  const annVol = Math.sqrt(portVar);
  const rf = riskFreeRatePct / 100;
  const sharpe = annVol > 1e-9 ? (annReturn - rf) / annVol : 0;

  // Downside deviation relative to daily risk-free threshold
  const dailyRf = rf / TRADING_DAYS_PER_YEAR;
  const downsideSq = portDailyReturns.map((r) => {
    const diff = Math.min(0, r - dailyRf);
    return diff * diff;
  });
  const downsideDev = Math.sqrt(mean(downsideSq) * TRADING_DAYS_PER_YEAR);
  const sortino = downsideDev > 1e-9 ? (annReturn - rf) / downsideDev : sharpe;

  // Historical 95% 1-day VaR and CVaR (Expected Shortfall)
  const sortedRets = [...portDailyReturns].sort((a, b) => a - b);
  const varIdx = Math.max(0, Math.floor(sortedRets.length * 0.05));
  const var95 = sortedRets[varIdx] ?? 0;
  const tailSlice = sortedRets.slice(0, Math.max(1, varIdx + 1));
  const cvar95 = mean(tailSlice);

  const hhi = weights.reduce((acc, w) => acc + w * w, 0);
  const effectiveN = hhi > 0 ? 1 / hhi : 0;

  return {
    annualized_return_pct: round2(annReturn * 100),
    annualized_volatility_pct: round2(annVol * 100),
    sharpe_ratio: round2(sharpe),
    sortino_ratio: round2(sortino),
    max_drawdown_pct: round2(maxDd * 100),
    var_95_daily_pct: round2(var95 * 100),
    cvar_95_daily_pct: round2(cvar95 * 100),
    effective_n_assets: round2(effectiveN),
  };
}

/**
 * Euler Risk Contribution %: RC_i = w_i * (Cov * w)_i / (w^T Cov w) * 100
 */
export function computeRiskContributionsPct(weights: number[], covAnnual: number[][]): number[] {
  const mrc = matVec(covAnnual, weights);
  const totalVar = Math.max(1e-12, dot(weights, mrc));
  return weights.map((w, i) => round2(((w * mrc[i]!) / totalVar) * 100));
}

/**
 * 1. Inverse Volatility Weights
 */
export function computeInverseVolatilityWeights(volsAnnual: number[]): number[] {
  const inv = volsAnnual.map((v) => 1 / Math.max(1e-6, v));
  const total = inv.reduce((a, b) => a + b, 0);
  return inv.map((x) => x / total);
}

/**
 * 2. Hierarchical Risk Parity (HRP) — Marcos Lopez de Prado (2016) / PyPortfolioOpt HRPOpt
 * Single-linkage clustering on correlation distance -> quasi-diagonalization -> recursive bisection.
 */
export function computeHrpWeights(
  covAnnual: number[][],
  corr: number[][],
): { weights: number[]; order: number[] } {
  const n = covAnnual.length;
  if (n === 1) return { weights: [1], order: [0] };

  // Distance matrix d_ij = sqrt(0.5 * (1 - corr_ij))
  const dist = (i: number, j: number) => Math.sqrt(Math.max(0, 0.5 * (1 - corr[i]![j]!)));

  // Agglomerative single-linkage clustering keeping ordered leaves
  interface ClusterNode {
    leaves: number[];
  }
  const active: ClusterNode[] = Array.from({ length: n }, (_, i) => ({ leaves: [i] }));

  while (active.length > 1) {
    let bestI = 0;
    let bestJ = 1;
    let bestDist = Infinity;

    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        // Single-linkage distance = min pairwise leaf distance
        let minD = Infinity;
        for (const a of active[i]!.leaves) {
          for (const b of active[j]!.leaves) {
            const d = dist(a, b);
            if (d < minD) minD = d;
          }
        }
        if (minD < bestDist) {
          bestDist = minD;
          bestI = i;
          bestJ = j;
        }
      }
    }

    const merged: ClusterNode = {
      leaves: [...active[bestI]!.leaves, ...active[bestJ]!.leaves],
    };
    active.splice(bestJ, 1);
    active.splice(bestI, 1);
    active.push(merged);
  }

  const order = active[0]!.leaves;

  // Cluster variance using inverse-variance weights on diagonal
  const getClusterVar = (indices: number[]): number => {
    const invVars = indices.map((idx) => 1 / Math.max(1e-12, covAnnual[idx]![idx]!));
    const sumInv = invVars.reduce((a, b) => a + b, 0);
    const w = invVars.map((x) => x / sumInv);
    let v = 0;
    for (let a = 0; a < indices.length; a++) {
      for (let b = 0; b < indices.length; b++) {
        v += w[a]! * w[b]! * covAnnual[indices[a]!]![indices[b]!]!;
      }
    }
    return Math.max(1e-12, v);
  };

  const weights = Array<number>(n).fill(1);
  const queue: number[][] = [order];

  while (queue.length > 0) {
    const cluster = queue.shift()!;
    if (cluster.length <= 1) continue;
    const mid = Math.floor(cluster.length / 2);
    const left = cluster.slice(0, mid);
    const right = cluster.slice(mid);

    const varLeft = getClusterVar(left);
    const varRight = getClusterVar(right);
    const alpha = 1 - varLeft / (varLeft + varRight);

    for (const idx of left) weights[idx] = weights[idx]! * alpha;
    for (const idx of right) weights[idx] = weights[idx]! * (1 - alpha);

    if (left.length > 1) queue.push(left);
    if (right.length > 1) queue.push(right);
  }

  const totalW = weights.reduce((a, b) => a + b, 0);
  return {
    weights: weights.map((w) => w / totalW),
    order,
  };
}

/**
 * 3. Equal Risk Contribution (ERC / Risk Parity)
 * Solves w_i (Cov * w)_i = const for all i via Spinu/cyclical coordinate descent.
 */
export function computeErcWeights(covAnnual: number[][], maxIter = 300): number[] {
  const n = covAnnual.length;
  if (n === 1) return [1];

  // Light diagonal regularization for numerical stability on near-singular matrices
  const regCov = covAnnual.map((row, i) =>
    row.map((val, j) => (i === j ? Math.max(1e-8, val * 1.001) : val)),
  );

  // Initialize from inverse volatility
  const vols = regCov.map((row, i) => Math.sqrt(row[i]!));
  let w = computeInverseVolatilityWeights(vols);
  const targetBudget = 1 / n;

  for (let iter = 0; iter < maxIter; iter++) {
    let maxDiff = 0;
    for (let i = 0; i < n; i++) {
      // Solve quadratic: cov_ii * x^2 + (sum_{j!=i} cov_ij * w_j) * x - targetBudget = 0
      const a = regCov[i]![i]!;
      let b = 0;
      for (let j = 0; j < n; j++) {
        if (j !== i) b += regCov[i]![j]! * w[j]!;
      }
      const disc = Math.max(0, b * b + 4 * a * targetBudget);
      const nextWi = (-b + Math.sqrt(disc)) / (2 * a);
      maxDiff = Math.max(maxDiff, Math.abs(nextWi - w[i]!));
      w[i] = Math.max(1e-9, nextWi);
    }
    if (maxDiff < 1e-9) break;
  }

  const sumW = w.reduce((acc, x) => acc + x, 0);
  return w.map((x) => x / sumW);
}

/**
 * Compute rebalancing plan:
 * - buy_only_dca: allocates new_cash_to_invest to underweight assets without selling any position.
 * - full_rebalance: calculates exact buy/sell deltas to match target weights.
 */
export function computeRebalancingPlan(params: {
  symbols: string[];
  markets: MarketCode[];
  prices: number[];
  currentValues: number[] | null;
  currentWeights: number[];
  targetWeights: number[];
  targetSource: string;
  mode: "buy_only_dca" | "full_rebalance";
  newCashToInvest: number;
  driftThresholdPct: number;
}): NonNullable<PortfolioAnalysisResult["rebalancing_plan"]> {
  const {
    symbols,
    markets,
    prices,
    currentValues,
    currentWeights,
    targetWeights,
    targetSource,
    mode,
    newCashToInvest,
    driftThresholdPct,
  } = params;

  const hasValues = currentValues != null && currentValues.reduce((a, b) => a + b, 0) > 0;
  const totalCurrVal = hasValues ? currentValues!.reduce((a, b) => a + b, 0) : 0;
  const projectedTotal = hasValues
    ? totalCurrVal + newCashToInvest
    : newCashToInvest > 0
      ? newCashToInvest
      : null;

  const baseValues = hasValues
    ? currentValues!
    : symbols.map(() => 0);

  const driftsBefore = currentWeights.map((w, i) => Math.abs((w - targetWeights[i]!) * 100));
  const maxDriftBefore = round2(Math.max(...driftsBefore, 0));

  const actions: RebalanceActionRow[] = [];
  const projectedWeights: number[] = [];

  if (mode === "buy_only_dca" && newCashToInvest > 0 && projectedTotal != null && projectedTotal > 0) {
    // Allocate new cash proportional to positive shortfalls against target value
    const shortfalls = targetWeights.map((tw, i) => Math.max(0, tw * projectedTotal - baseValues[i]!));
    const totalShortfall = shortfalls.reduce((a, b) => a + b, 0);

    for (let i = 0; i < symbols.length; i++) {
      const buyAmt =
        totalShortfall > 0
          ? (shortfalls[i]! / totalShortfall) * newCashToInvest
          : targetWeights[i]! * newCashToInvest;
      const newVal = baseValues[i]! + buyAmt;
      const projW = newVal / projectedTotal;
      projectedWeights.push(projW);

      const price = prices[i]!;
      const estShares = price > 0 ? round2(buyAmt / price) : null;
      const wholeShares = price > 0 ? Math.floor(buyAmt / price) : 0;
      const twNote =
        markets[i] === "TW" && estShares != null
          ? wholeShares >= 1000
            ? `約 ${Math.floor(wholeShares / 1000)} 張＋${wholeShares % 1000} 股零股`
            : `不足 1 張，可買盤中零股約 ${wholeShares} 股`
          : estShares != null
            ? `約 ${estShares} 股（整股 ${wholeShares} 股）`
            : "現價未獲取";

      actions.push({
        symbol: symbols[i]!,
        action: buyAmt >= 1 ? "買入" : "維持",
        current_weight_pct: round2(currentWeights[i]! * 100),
        target_weight_pct: round2(targetWeights[i]! * 100),
        projected_weight_pct: round2(projW * 100),
        amount_delta: round2(buyAmt),
        estimated_shares: estShares,
        note: buyAmt >= 1 ? `只買不賣定投分配：${twNote}` : "已達或高於目標權重，本期暫不加碼",
      });
    }
  } else {
    // Full rebalance (or drift-only inspection when no values/cash provided)
    for (let i = 0; i < symbols.length; i++) {
      const driftPct = round2((currentWeights[i]! - targetWeights[i]!) * 100);
      const amountDelta =
        projectedTotal != null
          ? round2(targetWeights[i]! * projectedTotal - baseValues[i]!)
          : 0;
      const projW = targetWeights[i]!;
      projectedWeights.push(projW);

      let action: "買入" | "賣出" | "維持" = "維持";
      if (Math.abs(driftPct) >= driftThresholdPct || (projectedTotal != null && Math.abs(amountDelta) >= 1)) {
        if (amountDelta > 0 || (projectedTotal == null && driftPct <= -driftThresholdPct)) {
          action = "買入";
        } else if (amountDelta < 0 || (projectedTotal == null && driftPct >= driftThresholdPct)) {
          action = "賣出";
        }
      }

      const price = prices[i]!;
      const estShares =
        projectedTotal != null && price > 0 ? round2(Math.abs(amountDelta) / price) : null;

      actions.push({
        symbol: symbols[i]!,
        action,
        current_weight_pct: round2(currentWeights[i]! * 100),
        target_weight_pct: round2(targetWeights[i]! * 100),
        projected_weight_pct: round2(projW * 100),
        amount_delta: amountDelta,
        estimated_shares: estShares,
        note:
          action === "維持"
            ? `偏離 ${driftPct}% 在門檻 ±${driftThresholdPct}% 內`
            : `偏離目標 ${driftPct > 0 ? `+${driftPct}` : driftPct}%，建議${action}`,
      });
    }
  }

  const driftsAfter = projectedWeights.map((pw, i) => Math.abs((pw - targetWeights[i]!) * 100));
  const maxDriftAfter = round2(Math.max(...driftsAfter, 0));

  return {
    mode: mode === "buy_only_dca" && newCashToInvest > 0 ? "buy_only_dca" : "full_rebalance",
    target_source: targetSource,
    new_cash_to_invest: round2(newCashToInvest),
    projected_total_value: projectedTotal != null ? round2(projectedTotal) : null,
    max_abs_drift_before_pct: maxDriftBefore,
    max_abs_drift_after_pct: maxDriftAfter,
    actions,
  };
}

export async function analyzePortfolioAllocation(
  input: PortfolioAnalysisInput,
): Promise<PortfolioAnalysisResult> {
  const nowIso = new Date().toISOString();
  const range = input.range ?? "1y";
  const riskFree = input.risk_free_rate_pct ?? 4.0;
  const driftThreshold = input.drift_threshold_pct ?? 3.0;
  const newCash = input.new_cash_to_invest ?? 0;
  const warnings: string[] = [];

  if (input.assets.length < 2) {
    return {
      status: "error",
      error_note: "組合配置分析至少需要 2 檔標的。",
      window: {
        range,
        aligned_trading_days: 0,
        start_date: null,
        end_date: null,
        alignment_method: "intersection",
        risk_free_rate_pct: riskFree,
      },
      current_portfolio: null,
      optimized_models: null,
      correlation: null,
      assets: [],
      rebalancing_plan: null,
      warnings: [],
      data_sources: [],
      disclaimer: MANDATORY_DISCLAIMER,
      fetch_time_utc: nowIso,
    };
  }

  // 1. Route & fetch historical daily prices in parallel
  const routed = input.assets.map((a) => ({
    input: a,
    route: routeSymbol(a.symbol, a.market),
  }));

  const ambiguous = routed.filter((r) => r.route.status === "ambiguous" || !r.route.market);
  if (ambiguous.length > 0) {
    return {
      status: "error",
      error_note: `以下代碼無法判定市場，請確認後重試：${ambiguous.map((a) => a.input.symbol).join(", ")}`,
      window: {
        range,
        aligned_trading_days: 0,
        start_date: null,
        end_date: null,
        alignment_method: "intersection",
        risk_free_rate_pct: riskFree,
      },
      current_portfolio: null,
      optimized_models: null,
      correlation: null,
      assets: [],
      rebalancing_plan: null,
      warnings: [],
      data_sources: [],
      disclaimer: MANDATORY_DISCLAIMER,
      fetch_time_utc: nowIso,
    };
  }

  const yahooResults = await Promise.all(
    routed.map((r) => fetchYahooHistory(r.route.yahooCandidates, range)),
  );

  const failed = routed
    .map((r, idx) => ({ symbol: r.input.symbol, yahoo: yahooResults[idx]! }))
    .filter((x) => !x.yahoo.data);

  if (failed.length > 0) {
    return {
      status: "error",
      error_note: `以下標的無法取得歷史行情：${failed.map((f) => `${f.symbol}(${f.yahoo.errors.join("/")})`).join("；")}`,
      window: {
        range,
        aligned_trading_days: 0,
        start_date: null,
        end_date: null,
        alignment_method: "intersection",
        risk_free_rate_pct: riskFree,
      },
      current_portfolio: null,
      optimized_models: null,
      correlation: null,
      assets: [],
      rebalancing_plan: null,
      warnings: [],
      data_sources: [],
      disclaimer: MANDATORY_DISCLAIMER,
      fetch_time_utc: nowIso,
    };
  }

  // 2. Align trading dates & daily returns
  const rawSeries = routed.map((r, idx) => {
    const y = yahooResults[idx]!.data!;
    return {
      symbol: r.route.normalizedCode,
      market: r.route.market!,
      currency: y.currency,
      bars: y.historical,
    };
  });

  const { aligned, dates, method } = alignAssetCloses(rawSeries);
  if (dates.length < 20) {
    return {
      status: "error",
      error_note: `共同交易日僅 ${dates.length} 天（不足 20 天），無法可靠計算相關性與共變異數矩陣。`,
      window: {
        range,
        aligned_trading_days: dates.length,
        start_date: dates[0] ?? null,
        end_date: dates[dates.length - 1] ?? null,
        alignment_method: method,
        risk_free_rate_pct: riskFree,
      },
      current_portfolio: null,
      optimized_models: null,
      correlation: null,
      assets: [],
      rebalancing_plan: null,
      warnings: [],
      data_sources: ["Yahoo Finance v8"],
      disclaimer: MANDATORY_DISCLAIMER,
      fetch_time_utc: nowIso,
    };
  }

  if (method === "forward_fill") {
    warnings.push("跨市場假期差異較大，已採前值填補（forward_fill）對齊共同日曆。");
  }

  const currencies = new Set(aligned.map((a) => a.currency).filter(Boolean));
  const mixedCurrencies = currencies.size > 1;
  if (mixedCurrencies) {
    warnings.push(
      `組合包含多幣別（${[...currencies].join("/")}），報酬率以原幣別計算（未含匯率波動）；使用再平衡金額時請以同一基準幣別輸入 current_value。`,
    );
  }

  // 3. Covariance, Correlation & Optimizers
  const returnsMatrix = aligned.map((a) => a.daily_returns);
  const { covAnnual, corr, volsAnnual } = computeCovAndCorr(returnsMatrix);

  const invVolWeights = computeInverseVolatilityWeights(volsAnnual);
  const hrpRes = computeHrpWeights(covAnnual, corr);
  const ercWeights = computeErcWeights(covAnnual);

  // 4. Resolve current weights & current values
  const allHaveCurrentVal = input.assets.every(
    (a) => a.current_value != null && a.current_value >= 0,
  );
  const allHaveShares = input.assets.every((a) => a.shares != null && a.shares >= 0);
  const allHaveTarget = input.assets.every(
    (a) => a.target_weight_pct != null && a.target_weight_pct >= 0,
  );

  let weightBasis: "current_value" | "shares_x_price" | "target_weights" | "equal_weight";
  let currentValues: number[] | null = null;
  let currentWeights: number[];

  if (allHaveCurrentVal && input.assets.some((a) => (a.current_value ?? 0) > 0)) {
    weightBasis = "current_value";
    currentValues = input.assets.map((a) => a.current_value!);
    const totalVal = currentValues.reduce((a, b) => a + b, 0);
    currentWeights = currentValues.map((v) => v / totalVal);
  } else if (allHaveShares && !mixedCurrencies && input.assets.some((a) => (a.shares ?? 0) > 0)) {
    weightBasis = "shares_x_price";
    currentValues = input.assets.map((a, i) => a.shares! * aligned[i]!.latest_price);
    const totalVal = currentValues.reduce((a, b) => a + b, 0);
    currentWeights = currentValues.map((v) => v / totalVal);
  } else if (allHaveTarget && input.assets.some((a) => (a.target_weight_pct ?? 0) > 0)) {
    weightBasis = "target_weights";
    const sumT = input.assets.reduce((acc, a) => acc + (a.target_weight_pct ?? 0), 0);
    currentWeights = input.assets.map((a) => (a.target_weight_pct ?? 0) / sumT);
  } else {
    weightBasis = "equal_weight";
    currentWeights = input.assets.map(() => 1 / input.assets.length);
  }

  // Normalized explicit target weights if provided
  let explicitTargets: number[] | null = null;
  if (allHaveTarget && input.assets.some((a) => (a.target_weight_pct ?? 0) > 0)) {
    const sumT = input.assets.reduce((acc, a) => acc + (a.target_weight_pct ?? 0), 0);
    explicitTargets = input.assets.map((a) => (a.target_weight_pct ?? 0) / sumT);
    if (Math.abs(sumT - 100) > 0.5) {
      warnings.push(`輸入的 target_weight_pct 加總為 ${round2(sumT)}%，已自動正規化至 100%。`);
    }
  }

  // 5. Metrics for Current + 3 Optimized Models
  const currentMetrics = computePortfolioMetrics(currentWeights, returnsMatrix, covAnnual, riskFree);
  const currentRiskContribs = computeRiskContributionsPct(currentWeights, covAnnual);
  const hrpMetrics = computePortfolioMetrics(hrpRes.weights, returnsMatrix, covAnnual, riskFree);
  const ercMetrics = computePortfolioMetrics(ercWeights, returnsMatrix, covAnnual, riskFree);
  const invVolMetrics = computePortfolioMetrics(invVolWeights, returnsMatrix, covAnnual, riskFree);

  // 6. Correlation matrix & pair highlights
  const symbols = aligned.map((a) => a.symbol);
  const corrRecord: Record<string, Record<string, number>> = {};
  const highPairs: Array<{ pair: string; correlation: number; warning: string }> = [];
  const lowPairs: Array<{ pair: string; correlation: number; note: string }> = [];

  for (let i = 0; i < symbols.length; i++) {
    const row: Record<string, number> = {};
    for (let j = 0; j < symbols.length; j++) {
      row[symbols[j]!] = round3(corr[i]![j]!);
      if (j > i) {
        const c = round3(corr[i]![j]!);
        const pairLabel = `${symbols[i]}-${symbols[j]}`;
        if (c >= 0.7) {
          highPairs.push({
            pair: pairLabel,
            correlation: c,
            warning: "高度正相關（≥0.70），同向波動集中度高",
          });
        } else if (c <= 0.25) {
          lowPairs.push({
            pair: pairLabel,
            correlation: c,
            note: "低相關／具風險分散與對沖效果（≤0.25）",
          });
        }
      }
    }
    corrRecord[symbols[i]!] = row;
  }

  highPairs.sort((a, b) => b.correlation - a.correlation);
  lowPairs.sort((a, b) => a.correlation - b.correlation);

  // 7. Individual asset breakdown
  const assetRows: AssetAllocationRow[] = aligned.map((a, i) => {
    const nDays = a.daily_returns.length;
    const firstClose = a.aligned_closes[0]!;
    const lastClose = a.aligned_closes[a.aligned_closes.length - 1]!;
    const annRet =
      firstClose > 0 && nDays > 0
        ? (Math.pow(lastClose / firstClose, TRADING_DAYS_PER_YEAR / nDays) - 1) * 100
        : 0;
    const targetPct = explicitTargets ? round2(explicitTargets[i]! * 100) : null;
    const currPct = round2(currentWeights[i]! * 100);
    return {
      symbol: a.symbol,
      market: a.market,
      role_note: input.assets[i]!.role_note ?? null,
      latest_price: a.latest_price,
      annualized_return_pct: round2(annRet),
      annualized_volatility_pct: round2(volsAnnual[i]! * 100),
      current_weight_pct: currPct,
      target_weight_pct: targetPct,
      drift_pct: targetPct != null ? round2(currPct - targetPct) : null,
      risk_contribution_pct: currentRiskContribs[i]!,
      hrp_weight_pct: round2(hrpRes.weights[i]! * 100),
      erc_weight_pct: round2(ercWeights[i]! * 100),
      inverse_vol_weight_pct: round2(invVolWeights[i]! * 100),
    };
  });

  // 8. Rebalancing Plan
  const optChoice = input.optimization_target ?? (explicitTargets ? "target_weights" : "hrp");
  let chosenTargets: number[];
  let targetSource: string;
  if (optChoice === "target_weights" && explicitTargets) {
    chosenTargets = explicitTargets;
    targetSource = "使用者設定目標權重";
  } else if (optChoice === "erc") {
    chosenTargets = ercWeights;
    targetSource = "ERC 等風險貢獻最佳化";
  } else if (optChoice === "inverse_volatility") {
    chosenTargets = invVolWeights;
    targetSource = "反波動率加權";
  } else {
    chosenTargets = hrpRes.weights;
    targetSource = "HRP 階層式風險平價";
  }

  const rebalanceMode =
    input.rebalance_mode ?? (newCash > 0 ? "buy_only_dca" : "full_rebalance");

  const rebalancingPlan = computeRebalancingPlan({
    symbols,
    markets: aligned.map((a) => a.market),
    prices: aligned.map((a) => a.latest_price),
    currentValues,
    currentWeights,
    targetWeights: chosenTargets,
    targetSource,
    mode: rebalanceMode,
    newCashToInvest: newCash,
    driftThresholdPct: driftThreshold,
  });

  const weightsRecord = (ws: number[]): Record<string, number> => {
    const rec: Record<string, number> = {};
    symbols.forEach((s, i) => {
      rec[s] = round2(ws[i]! * 100);
    });
    return rec;
  };

  return {
    status: "ok",
    error_note: null,
    window: {
      range,
      aligned_trading_days: dates.length,
      start_date: dates[0] ?? null,
      end_date: dates[dates.length - 1] ?? null,
      alignment_method: method,
      risk_free_rate_pct: riskFree,
    },
    current_portfolio: {
      weight_basis: weightBasis,
      total_current_value:
        currentValues != null ? round2(currentValues.reduce((a, b) => a + b, 0)) : null,
      metrics: currentMetrics,
    },
    optimized_models: {
      hrp: {
        weights_pct: weightsRecord(hrpRes.weights),
        cluster_order: hrpRes.order.map((idx) => symbols[idx]!),
        metrics: hrpMetrics,
      },
      erc: {
        weights_pct: weightsRecord(ercWeights),
        metrics: ercMetrics,
      },
      inverse_volatility: {
        weights_pct: weightsRecord(invVolWeights),
        metrics: invVolMetrics,
      },
    },
    correlation: {
      matrix: corrRecord,
      high_correlation_pairs: highPairs,
      low_correlation_hedges: lowPairs,
    },
    assets: assetRows,
    rebalancing_plan: rebalancingPlan,
    warnings,
    data_sources: ["Yahoo Finance v8 (historical daily closes)"],
    disclaimer: MANDATORY_DISCLAIMER,
    fetch_time_utc: nowIso,
  };
}
