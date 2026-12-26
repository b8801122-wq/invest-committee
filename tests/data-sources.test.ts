import { describe, expect, it } from "vitest";
import {
  extractSecFilingsSignals,
  extractSecFinancials,
  type SecCompanyFactsPayload,
} from "../src/domain/sec-edgar.js";
import {
  extractT86RowForCode,
  summarizeInstitutionalFlow,
  type RawT86Response,
} from "../src/domain/tw-institutional.js";

describe("TWSE T86 institutional flow parser", () => {
  const sampleT86: RawT86Response = {
    stat: "OK",
    date: "20261224",
    fields: [
      "證券代號",
      "證券名稱",
      "外陸資買進股數(不含外資自營商)",
      "外陸資賣出股數(不含外資自營商)",
      "外陸資買賣超股數(不含外資自營商)",
      "外資自營商買進股數",
      "外資自營商賣出股數",
      "外資自營商買賣超股數",
      "投信買進股數",
      "投信賣出股數",
      "投信買賣超股數",
      "自營商買賣超股數",
      "自營商買進股數(自行買賣)",
      "自營商賣出股數(自行買賣)",
      "自營商買賣超股數(自行買賣)",
      "自營商買進股數(避險)",
      "自營商賣出股數(避險)",
      "自營商買賣超股數(避險)",
      "三大法人買賣超股數",
    ],
    data: [
      [
        "2330",
        "台積電",
        "20,000,000",
        "15,000,000",
        "5,000,000",
        "100,000",
        "50,000",
        "50,000",
        "2,000,000",
        "1,000,000",
        "1,000,000",
        "-250,000",
        "0",
        "0",
        "0",
        "0",
        "0",
        "0",
        "5,800,000",
      ],
    ],
  };

  it("extracts foreign, trust, dealer, and total net shares accurately", () => {
    const row = extractT86RowForCode(sampleT86, "2330", "2026-12-24");
    expect(row).toEqual({
      date: "2026-12-24",
      foreign_net_shares: 5_050_000,
      trust_net_shares: 1_000_000,
      dealer_net_shares: -250_000,
      total_net_shares: 5_800_000,
    });
    expect(extractT86RowForCode(sampleT86, "9999", "2026-12-24")).toBeNull();
  });

  it("summarizes 5-day flow, consecutive streaks, and Stage 6 5-day sell trigger", () => {
    const bullSummary = summarizeInstitutionalFlow([
      { date: "2026-12-18", foreign_net_shares: -100, trust_net_shares: 50, dealer_net_shares: 0, total_net_shares: -50 },
      { date: "2026-12-21", foreign_net_shares: 1000, trust_net_shares: 200, dealer_net_shares: 0, total_net_shares: 1200 },
      { date: "2026-12-22", foreign_net_shares: 2000, trust_net_shares: 300, dealer_net_shares: 0, total_net_shares: 2300 },
      { date: "2026-12-23", foreign_net_shares: 3000, trust_net_shares: 400, dealer_net_shares: 100, total_net_shares: 3500 },
    ]);
    expect(bullSummary.foreign_streak_days).toBe(3);
    expect(bullSummary.trust_streak_days).toBe(4);
    expect(bullSummary.sum_5d_total_shares).toBe(6950);
    expect(bullSummary.flow_signal).toContain("外資投信同向看多");

    const sell5 = summarizeInstitutionalFlow([
      { date: "2026-12-18", foreign_net_shares: -100, trust_net_shares: -10, dealer_net_shares: 0, total_net_shares: -110 },
      { date: "2026-12-21", foreign_net_shares: -200, trust_net_shares: -20, dealer_net_shares: 0, total_net_shares: -220 },
      { date: "2026-12-22", foreign_net_shares: -300, trust_net_shares: -30, dealer_net_shares: 0, total_net_shares: -330 },
      { date: "2026-12-23", foreign_net_shares: -400, trust_net_shares: -40, dealer_net_shares: 0, total_net_shares: -440 },
      { date: "2026-12-24", foreign_net_shares: -500, trust_net_shares: -50, dealer_net_shares: 0, total_net_shares: -550 },
    ]);
    expect(sell5.total_streak_days).toBe(-5);
    expect(sell5.flow_signal).toContain("觸發階段6重評警訊");
  });
});

describe("SEC EDGAR XBRL financials extractor", () => {
  const sampleSecPayload: SecCompanyFactsPayload = {
    cik: 1321655,
    entityName: "Palantir Technologies Inc.",
    facts: {
      "us-gaap": {
        RevenueFromContractWithCustomerExcludingAssessedTax: {
          units: {
            USD: [
              // Annual 10-K entries (including comparative restated figure)
              { start: "2024-01-01", end: "2024-12-31", val: 2_800_000_000, form: "10-K", filed: "2025-02-18" },
              { start: "2024-01-01", end: "2024-12-31", val: 2_865_507_000, form: "10-K", filed: "2026-02-17" },
              { start: "2025-01-01", end: "2025-12-31", val: 4_475_446_000, form: "10-K", filed: "2026-02-17" },
              // Quarterly entries
              { start: "2025-07-01", end: "2025-09-30", val: 1_000_000_000, form: "10-Q", filed: "2025-11-05" },
              { start: "2025-10-01", end: "2025-12-31", val: 1_200_000_000, form: "10-K", filed: "2026-02-17" },
            ],
          },
        },
        GrossProfit: {
          units: {
            USD: [
              { start: "2025-07-01", end: "2025-09-30", val: 800_000_000, form: "10-Q", filed: "2025-11-05" },
              { start: "2025-10-01", end: "2025-12-31", val: 984_000_000, form: "10-K", filed: "2026-02-17" },
            ],
          },
        },
        NetIncomeLoss: {
          units: {
            USD: [
              { start: "2024-01-01", end: "2024-12-31", val: 462_190_000, form: "10-K", filed: "2026-02-17" },
              { start: "2025-01-01", end: "2025-12-31", val: 1_625_033_000, form: "10-K", filed: "2026-02-17" },
            ],
          },
        },
        OperatingIncomeLoss: {
          units: {
            USD: [{ start: "2025-01-01", end: "2025-12-31", val: 1_342_633_800, form: "10-K", filed: "2026-02-17" }],
          },
        },
        NetCashProvidedByUsedInOperatingActivities: {
          units: {
            USD: [{ start: "2025-01-01", end: "2025-12-31", val: 2_000_000_000, form: "10-K", filed: "2026-02-17" }],
          },
        },
        PaymentsToAcquirePropertyPlantAndEquipment: {
          units: {
            USD: [{ start: "2025-01-01", end: "2025-12-31", val: 20_000_000, form: "10-K", filed: "2026-02-17" }],
          },
        },
        Assets: {
          units: {
            USD: [{ end: "2025-12-31", val: 8_900_392_000, form: "10-K", filed: "2026-02-17" }],
          },
        },
        Liabilities: {
          units: {
            USD: [{ end: "2025-12-31", val: 1_412_381_000, form: "10-K", filed: "2026-02-17" }],
          },
        },
        DeferredRevenueCurrent: {
          units: {
            USD: [{ end: "2025-12-31", val: 447_544_600, form: "10-K", filed: "2026-02-17" }],
          },
        },
      },
    },
  };

  it("deduplicates comparative 10-K entries and extracts all risk/fundamental ratios", () => {
    const res = extractSecFinancials(sampleSecPayload, "0001321655");
    expect(res.status).toBe("ok");
    expect(res.annual_revenues_usd).toEqual([2_865_507_000, 4_475_446_000]);
    expect(res.latest_revenue_yoy_pct).toBeCloseTo(56.18, 2);
    expect(res.latest_free_cash_flow_usd).toBe(1_980_000_000);
    expect(res.fcf_margin_pct).toBeCloseTo(44.24, 2);
    expect(res.operating_margin_pct).toBeCloseTo(30.0, 1);
    expect(res.net_income_cash_ratio).toBeCloseTo(1.23, 2);
    expect(res.debt_to_asset_ratio_pct).toBeCloseTo(15.87, 2);
    expect(res.deferred_revenue_ratio_pct).toBeCloseTo(10.0, 1);
    expect(res.quarterly_gross_margins_pct).toEqual([80, 82]);
  });

  it("extracts Form 4/144 insider sales and 8-K/NT 10-K compliance red flags from SEC submissions", () => {
    const cleanWithInsiderSales = extractSecFilingsSignals(
      {
        filings: {
          recent: {
            form: ["4", "144", "144", "144", "8-K"],
            filingDate: ["2026-12-20", "2026-12-18", "2026-12-10", "2026-11-15", "2026-11-02"],
            items: ["", "", "", "", "2.02,7.01"],
          },
        },
      },
      "2026-12-25",
    );
    expect(cleanWithInsiderSales.checked).toBe(true);
    expect(cleanWithInsiderSales.form4_count_90d).toBe(1);
    expect(cleanWithInsiderSales.form144_count_90d).toBe(3);
    expect(cleanWithInsiderSales.frequent_insider_sale_signal).toBe(true);
    expect(cleanWithInsiderSales.has_compliance_red_flag).toBe(false);

    const redFlag = extractSecFilingsSignals(
      {
        filings: {
          recent: {
            form: ["NT 10-K", "8-K"],
            filingDate: ["2026-10-01", "2026-09-15"],
            items: ["", "4.02,5.02"],
          },
        },
      },
      "2026-12-25",
    );
    expect(redFlag.has_compliance_red_flag).toBe(true);
    expect(redFlag.late_filing_notices_12m).toHaveLength(1);
    expect(redFlag.risk_8k_events_12m[0]?.items).toEqual(["4.02", "5.02"]);
  });
});
