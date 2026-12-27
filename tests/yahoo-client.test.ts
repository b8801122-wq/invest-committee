import { afterEach, describe, expect, it, vi } from "vitest";
import { routeSymbol } from "../src/domain/routing.js";
import {
  clearYahooCaches,
  fetchYahooJsonWithFailover,
  formatTimestampInTimezone,
  parseYahooChartNode,
  parseYahooQuoteSummary,
  repairIsolatedPriceSpikes,
} from "../src/domain/yahoo-client.js";

describe("yahoo-client resilient parser & failover", () => {
  afterEach(() => {
    clearYahooCaches();
    vi.restoreAllMocks();
  });

  it("formats Unix timestamps in exchange-local timezone without UTC day shift", () => {
    // 2026-12-24 16:30:00 America/New_York = 2026-12-24T21:30:00Z
    // 2026-12-25 01:00:00Z = 2026-12-24 20:00:00 America/New_York, 2026-12-25 09:00:00 Asia/Taipei
    const ts = Date.parse("2026-12-25T01:00:00Z") / 1000;
    expect(formatTimestampInTimezone(ts, "America/New_York")).toBe("2026-12-24");
    expect(formatTimestampInTimezone(ts, "Asia/Taipei")).toBe("2026-12-25");
    expect(formatTimestampInTimezone(ts, "Invalid/Timezone")).toBe("2026-12-25");
  });

  it("auto-adjusts historical OHLCV for splits/dividends and repairs malformed candles", () => {
    // Day 1: pre-10:1-split close 1000 with adjclose 100 -> ratio 0.1
    // Day 2: invalid zero bar (should be dropped)
    // Day 3: post-split bar with inverted high/low (should be repaired)
    const t1 = Date.parse("2026-12-22T14:30:00Z") / 1000;
    const t2 = Date.parse("2026-12-23T14:30:00Z") / 1000;
    const t3 = Date.parse("2026-12-24T14:30:00Z") / 1000;

    const parsed = parseYahooChartNode(
      {
        meta: {
          symbol: "NVDA",
          instrumentType: "EQUITY",
          currency: "USD",
          exchangeName: "NMS",
          exchangeTimezoneName: "America/New_York",
          shortName: "NVIDIA Corporation",
          regularMarketPrice: 105,
          fiftyTwoWeekHigh: 150,
          fiftyTwoWeekLow: 85,
        },
        timestamp: [t1, t2, t3],
        indicators: {
          quote: [
            {
              open: [980, 0, 102],
              high: [1010, 0, 100], // inverted high < close
              low: [970, 0, 106], // inverted low > close
              close: [1000, 0, 105],
              volume: [1_000_000, 0, 2_000_000],
            },
          ],
          adjclose: [{ adjclose: [100, 0, 105] }],
        },
        events: {
          splits: { "1766400000": { numerator: 10, denominator: 1 } },
          dividends: { "1766400000": { amount: 0.01 } },
        },
      },
      "NVDA",
    );

    expect(parsed).not.toBeNull();
    expect(parsed!.adjusted).toBe(true);
    expect(parsed!.splits_in_range).toBe(1);
    expect(parsed!.dividends_in_range).toBe(1);
    expect(parsed!.fifty_two_week_high).toBe(150);
    expect(parsed!.fifty_two_week_low).toBe(85);
    expect(parsed!.historical).toHaveLength(2);

    // Day 1 scaled by 0.1 (no fake -90% crash)
    expect(parsed!.historical[0]).toEqual({
      date: "2026-12-22",
      open: 98,
      high: 101,
      low: 97,
      close: 100,
      volume: 1_000_000,
    });

    // Day 3 inverted high/low repaired
    expect(parsed!.historical[1]).toEqual({
      date: "2026-12-24",
      open: 102,
      high: 106,
      low: 100,
      close: 105,
      volume: 2_000_000,
    });

    // Change pct reflects real +5% move, not fake -89.5% split drop
    expect(parsed!.change_pct).toBe(5);
  });

  it("parses quoteSummary consensus, imminent earnings alert, and filters BRK-B PB anomaly", () => {
    const refDate = new Date("2026-12-25T00:00:00Z");
    const parsed = parseYahooQuoteSummary(
      {
        summaryDetail: {
          trailingPE: { raw: 16.45 },
          forwardPE: { raw: 25.76 },
          dividendYield: { raw: 0 },
          beta: { raw: 0.55 },
          marketCap: { raw: 1_050_000_000_000 },
        },
        defaultKeyStatistics: {
          priceToBook: { raw: 0.001095872 }, // Known Yahoo Class A/B bug
          shortPercentOfFloat: { raw: 0.012 },
        },
        financialData: {
          currentPrice: { raw: 500 },
          targetLowPrice: { raw: 480 },
          targetMeanPrice: { raw: 550 },
          targetHighPrice: { raw: 600 },
          recommendationKey: "buy",
          recommendationMean: { raw: 2.1 },
          numberOfAnalystOpinions: { raw: 12 },
          returnOnEquity: { raw: 0.1057 },
          profitMargins: { raw: 0.21 },
        },
        calendarEvents: {
          earnings: {
            earningsDate: [{ fmt: "2027-01-05" }], // 11 days away -> imminent
          },
          exDividendDate: { fmt: "2027-03-15" },
        },
        majorHoldersBreakdown: {
          institutionsPercentHeld: { raw: 0.65 },
          insidersPercentHeld: { raw: 0.15 },
        },
      },
      "BRK-B",
      500,
      refDate,
    );

    expect(parsed.valuation.trailing_pe).toBe(16.45);
    expect(parsed.valuation.forward_pe).toBe(25.76);
    expect(parsed.valuation.price_to_book).toBeNull();
    expect(parsed.data_quality_notes.some((n) => n.includes("priceToBook"))).toBe(true);
    expect(parsed.analyst_consensus.recommendation_key).toBe("buy");
    expect(parsed.analyst_consensus.analyst_count).toBe(12);
    expect(parsed.analyst_consensus.upside_to_mean_pct).toBe(10);
    expect(parsed.analyst_consensus.institutions_held_pct).toBe(65);
    expect(parsed.events.next_earnings_date).toBe("2027-01-05");
    expect(parsed.events.days_to_earnings).toBe(11);
    expect(parsed.events.is_earnings_imminent).toBe(true);
    expect(parsed.etf_profile).toBeNull();
  });

  it("parses ETF fundProfile expense ratio and top holdings", () => {
    const parsed = parseYahooQuoteSummary(
      {
        fundProfile: {
          categoryName: "Large Growth",
          family: "Schwab ETFs",
          feesExpensesInvestment: {
            annualReportExpenseRatio: { raw: 0.0004 },
          },
        },
        topHoldings: {
          holdings: [
            { symbol: "AAPL", holdingName: "Apple Inc.", holdingPercent: { raw: 0.112 } },
            { symbol: "NVDA", holdingName: "NVIDIA Corp.", holdingPercent: { raw: 0.105 } },
          ],
        },
      },
      "SCHG",
    );

    expect(parsed.etf_profile).not.toBeNull();
    expect(parsed.etf_profile!.category).toBe("Large Growth");
    expect(parsed.etf_profile!.expense_ratio_pct).toBe(0.04);
    expect(parsed.etf_profile!.top_holdings).toEqual([
      { symbol: "AAPL", name: "Apple Inc.", weight_pct: 11.2 },
      { symbol: "NVDA", name: "NVIDIA Corp.", weight_pct: 10.5 },
    ]);
  });

  it("fails over from query1 (429) to query2 (200)", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      calls.push(url);
      if (calls.length === 1) {
        return new Response("Too Many Requests", { status: 429 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const res = await fetchYahooJsonWithFailover<{ ok: boolean }>("/v1/finance/search?q=NVDA");
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("query1.finance.yahoo.com");
    expect(calls[1]).toContain("query2.finance.yahoo.com");
  });

  it("repairs isolated 100x and 0.01x single-bar unit mixup glitches (F2)", () => {
    const repaired = repairIsolatedPriceSpikes([
      { date: "2026-12-20", open: 100, high: 102, low: 99, close: 101, volume: 1000 },
      { date: "2026-12-21", open: 10150, high: 10300, low: 10050, close: 10200, volume: 1000 }, // 100x glitch
      { date: "2026-12-22", open: 102, high: 104, low: 101, close: 103, volume: 1000 },
      { date: "2026-12-23", open: 1.03, high: 1.05, low: 1.01, close: 1.04, volume: 1000 }, // 0.01x glitch
      { date: "2026-12-24", open: 104, high: 106, low: 103, close: 105, volume: 1000 },
    ]);

    expect(repaired[1]!.close).toBe(102);
    expect(repaired[3]!.close).toBe(104);
  });

  it("routes Google Finance and TradingView colon exchange tickers (F3)", () => {
    const aapl = routeSymbol("AAPL:NASDAQ");
    expect(aapl.status).toBe("resolved");
    expect(aapl.market).toBe("US");
    expect(aapl.normalizedCode).toBe("AAPL");

    const brkb = routeSymbol("NYSE:BRK.B");
    expect(brkb.status).toBe("resolved");
    expect(brkb.market).toBe("US");
    expect(brkb.yahooCandidates[0]).toBe("BRK-B");

    const tsmc = routeSymbol("2330:TPE");
    expect(tsmc.status).toBe("resolved");
    expect(tsmc.market).toBe("TW");
    expect(tsmc.yahooCandidates[0]).toBe("2330.TW");

    const gw = routeSymbol("6488:TPEX");
    expect(gw.status).toBe("resolved");
    expect(gw.market).toBe("TW");
    expect(gw.yahooCandidates[0]).toBe("6488.TWO");
  });

  it("parses Y1-Y4 extended hours, 4Q EPS surprises, 30d analyst revisions, and bank upgrades", () => {
    const parsed = parseYahooQuoteSummary(
      {
        price: {
          marketState: "CLOSED",
          regularMarketPrice: { raw: 208.16 },
          postMarketPrice: { raw: 215.0 },
          postMarketChangePercent: { raw: 0.0328 },
        },
        earningsHistory: {
          history: [
            { quarter: { fmt: "2026-03-31" }, epsActual: { raw: 0.33 }, epsEstimate: { raw: 0.28 }, surprisePercent: { raw: 0.18 } },
            { quarter: { fmt: "2026-06-30" }, epsActual: { raw: 0.41 }, epsEstimate: { raw: 0.35 }, surprisePercent: { raw: 0.17 } },
          ],
        },
        earningsTrend: {
          trend: [
            { period: "0y", growth: { raw: 1.25 }, epsRevisions: { upLast30days: { raw: 20 }, downLast30days: { raw: 1 } } },
            { period: "+1y", growth: { raw: 0.5 } },
          ],
        },
        upgradeDowngradeHistory: {
          history: [
            { epochGradeDate: 1793750400, firm: "Barclays", toGrade: "Overweight", action: "main" },
          ],
        },
      },
      "PLTR",
    );

    expect(parsed.extended_hours.market_state).toBe("CLOSED");
    expect(parsed.extended_hours.post_market_price).toBe(215);
    expect(parsed.extended_hours.post_market_change_pct).toBe(3.28);
    expect(parsed.earnings_intelligence).not.toBeNull();
    expect(parsed.earnings_intelligence!.beat_count_4q).toBe(2);
    expect(parsed.earnings_intelligence!.current_year_eps_growth_pct).toBe(125);
    expect(parsed.earnings_intelligence!.revision_momentum).toContain("強烈上修");
    expect(parsed.earnings_intelligence!.recent_upgrades_downgrades[0]!.firm).toBe("Barclays");
  });
});
