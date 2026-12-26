import { describe, expect, it } from "vitest";
import {
  parseFinMindDividends,
  parseFinMindFinancials,
  parseFinMindInstitutionalFlow,
  parseFinMindMargin,
  parseFinMindPer5y,
} from "../src/domain/finmind.js";

describe("FinMind v4 parsers", () => {
  it("computes 5-year PE percentile, median, and range from TaiwanStockPER", () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      date: `2026-01-${String(i + 1).padStart(2, "0")}`,
      stock_id: "2330",
      PER: 10 + i, // 10..34, latest = 34 -> 100th percentile
      PBR: 5.5,
      dividend_yield: 1.2,
    }));
    // Replace latest with 22 (13 out of 25 <= 22 -> 52%)
    rows[rows.length - 1]!.PER = 22;
    const res = parseFinMindPer5y(rows);
    expect(res).not.toBeNull();
    expect(res?.pe).toBe(22);
    expect(res?.pe_5y_min).toBe(10);
    expect(res?.pe_5y_max).toBe(33);
    expect(res?.pe_5y_percentile).toBeCloseTo(56, 0);
  });

  it("sums 4 single-quarter IS rows and reads Q4 YTD cumulative Cash Flow accurately", () => {
    const quarters = [
      { date: "2024-03-31", rev: 100, gp: 50, op: 40, ni: 30 },
      { date: "2024-06-30", rev: 110, gp: 55, op: 44, ni: 33 },
      { date: "2024-09-30", rev: 120, gp: 60, op: 48, ni: 36 },
      { date: "2024-12-31", rev: 130, gp: 65, op: 52, ni: 39 }, // FY2024 rev=460, ni=138
      { date: "2025-03-31", rev: 140, gp: 72, op: 56, ni: 45 },
      { date: "2025-06-30", rev: 150, gp: 78, op: 60, ni: 48 },
      { date: "2025-09-30", rev: 160, gp: 84, op: 64, ni: 52 },
      { date: "2025-12-31", rev: 170, gp: 90, op: 68, ni: 55 }, // FY2025 rev=620, op=248, ni=200
      // Incomplete 2026 Q1 should NOT be treated as a full year
      { date: "2026-03-31", rev: 180, gp: 99, op: 75, ni: 60 },
    ];

    const incomeRows = quarters.flatMap((q) => [
      { date: q.date, stock_id: "2330", type: "Revenue", value: q.rev },
      { date: q.date, stock_id: "2330", type: "GrossProfit", value: q.gp },
      { date: q.date, stock_id: "2330", type: "OperatingIncome", value: q.op },
      { date: q.date, stock_id: "2330", type: "IncomeAfterTaxes", value: q.ni },
    ]);

    const balanceRows = [
      { date: "2026-03-31", stock_id: "2330", type: "TotalAssets", value: 1000 },
      { date: "2026-03-31", stock_id: "2330", type: "Liabilities", value: 300 },
    ];

    // Cumulative YTD cash flow: only 2025-12-31 represents full-year 2025 OCF=300, CapEx=-100
    const cashFlowRows = [
      { date: "2025-03-31", stock_id: "2330", type: "CashFlowsFromOperatingActivities", value: 70 },
      { date: "2025-06-30", stock_id: "2330", type: "CashFlowsFromOperatingActivities", value: 145 },
      { date: "2025-12-31", stock_id: "2330", type: "CashFlowsFromOperatingActivities", value: 300 },
      { date: "2025-12-31", stock_id: "2330", type: "PropertyAndPlantAndEquipment", value: -100 },
    ];

    const res = parseFinMindFinancials({ incomeRows, balanceRows, cashFlowRows });
    expect(res).not.toBeNull();
    expect(res?.latest_fiscal_year).toBe("2025");
    expect(res?.annual_revenues_twd).toEqual([460, 620]);
    expect(res?.annual_net_incomes_twd).toEqual([138, 200]);
    expect(res?.latest_revenue_yoy_pct).toBeCloseTo(((620 - 460) / 460) * 100, 2);
    expect(res?.operating_margin_pct).toBeCloseTo((248 / 620) * 100, 2);
    expect(res?.debt_to_asset_ratio_pct).toBe(30);
    expect(res?.net_income_cash_ratio).toBe(1.5); // 300 / 200
    expect(res?.latest_free_cash_flow_twd).toBe(200); // 300 - 100
    expect(res?.fcf_margin_pct).toBeCloseTo((200 / 620) * 100, 2);
    expect(res?.quarterly_gross_margins_pct).toHaveLength(8);
  });

  it("aggregates multiple quarterly dividends per year and computes 5y average", () => {
    const res = parseFinMindDividends([
      { date: "2025-03-15", stock_id: "2330", CashEarningsDistribution: 4.5, CashExDividendTradingDate: "2025-03-18" },
      { date: "2025-06-15", stock_id: "2330", CashEarningsDistribution: 4.5, CashExDividendTradingDate: "2025-06-12" },
      { date: "2026-07-01", stock_id: "2330", CashEarningsDistribution: 5.0, StockEarningsDistribution: 0.5, CashExDividendTradingDate: "2026-07-01" },
    ]);
    expect(res?.years_count).toBe(2);
    expect(res?.records[0]).toMatchObject({ year: "2025", cash_dividend: 9.0, stock_dividend: 0 });
    expect(res?.records[1]).toMatchObject({ year: "2026", cash_dividend: 5.0, stock_dividend: 0.5 });
    expect(res?.avg_cash_dividend).toBe(7.0);
  });

  it("parses margin trading 5-day surge warning and OTC institutional investors", () => {
    const margin = parseFinMindMargin([
      {
        date: "2026-12-18",
        stock_id: "2330",
        MarginPurchaseYesterdayBalance: 1000,
        MarginPurchaseTodayBalance: 1050,
        MarginPurchaseLimit: 10000,
        ShortSaleYesterdayBalance: 10,
        ShortSaleTodayBalance: 12,
      },
      {
        date: "2026-12-24",
        stock_id: "2330",
        MarginPurchaseYesterdayBalance: 1120,
        MarginPurchaseTodayBalance: 1200,
        MarginPurchaseLimit: 10000,
        ShortSaleYesterdayBalance: 12,
        ShortSaleTodayBalance: 15,
      },
    ]);
    expect(margin?.margin_5d_change_lots).toBe(200);
    expect(margin?.signal).toContain("融資大增");

    const inst = parseFinMindInstitutionalFlow([
      { date: "2026-12-22", stock_id: "6488", name: "Foreign_Investor", buy: 500_000, sell: 100_000 },
      { date: "2026-12-22", stock_id: "6488", name: "Investment_Trust", buy: 100_000, sell: 20_000 },
      { date: "2026-12-23", stock_id: "6488", name: "Foreign_Investor", buy: 300_000, sell: 50_000 },
      { date: "2026-12-23", stock_id: "6488", name: "Investment_Trust", buy: 80_000, sell: 10_000 },
      { date: "2026-12-24", stock_id: "6488", name: "Foreign_Investor", buy: 200_000, sell: 40_000 },
      { date: "2026-12-24", stock_id: "6488", name: "Investment_Trust", buy: 60_000, sell: 10_000 },
    ]);
    expect(inst.days_available).toBe(3);
    expect(inst.foreign_streak_days).toBe(3);
    expect(inst.trust_streak_days).toBe(3);
    expect(inst.flow_signal).toContain("外資投信同向看多");
  });
});
