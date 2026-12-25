import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectAbnormalMove,
  evaluateHoldingStatus,
  runBatchWatchlistCheck,
} from "../src/domain/batch-watchlist.js";

describe("batch-watchlist helpers", () => {
  it("detects market-specific abnormal move triggers", () => {
    expect(detectAbnormalMove("TW", -9.8)).toBe("limit_down");
    expect(detectAbnormalMove("TW", 9.9)).toBe("limit_up");
    expect(detectAbnormalMove("TW", -2.5)).toBe("none");
    expect(detectAbnormalMove("US", -11.2)).toBe("us_10pct_move");
    expect(detectAbnormalMove("US", 4.5)).toBe("none");
    expect(detectAbnormalMove("US", null)).toBeUndefined();
  });

  it("evaluates holding status and reevaluation triggers accurately", () => {
    const ok = evaluateHoldingStatus({
      costPrice: 100,
      currentPrice: 112,
      riskLight: "🟢",
      vetoTriggered: false,
      twTotalStreakDays: 2,
      rsi: 58,
    });
    expect(ok).toMatchObject({ unrealized_pnl_pct: 12, holding_status: "續抱" });

    const trim = evaluateHoldingStatus({
      costPrice: 100,
      currentPrice: 150,
      riskLight: "🟢",
      vetoTriggered: false,
      rsi: 78,
    });
    expect(trim?.holding_status).toBe("減碼觀察");

    const reeval = evaluateHoldingStatus({
      costPrice: 100,
      currentPrice: 95,
      riskLight: "🟡",
      vetoTriggered: false,
      twTotalStreakDays: -5,
      rsi: 40,
    });
    expect(reeval?.holding_status).toBe("觸發重評");
    expect(reeval?.trigger_notes.some((n) => n.includes("連續 5 日賣超"))).toBe(true);
  });
});

describe("runBatchWatchlistCheck shared-table fetch efficiency", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches shared TWSE tables once across multiple TW stocks and handles ambiguous symbols", async () => {
    const fetchedUrls: string[] = [];
    const timestamps = Array.from({ length: 35 }, (_, i) =>
      Math.floor(Date.parse("2026-11-01T00:00:00Z") / 1000) + i * 86400,
    );
    const closes = Array.from({ length: 35 }, (_, i) => 100 + i * 0.5);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);

      if (url.includes("query1.finance.yahoo.com")) {
        const isEtf = url.includes("0050.TW");
        return new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: {
                    symbol: isEtf ? "0050.TW" : "2881.TW",
                    instrumentType: isEtf ? "ETF" : "EQUITY",
                    currency: "TWD",
                    exchangeName: "TAI",
                    shortName: isEtf ? "Yuanta 0050" : "Fubon Financial",
                    regularMarketPrice: closes[closes.length - 1],
                  },
                  timestamp: timestamps,
                  indicators: {
                    quote: [
                      {
                        open: closes,
                        high: closes.map((c) => c + 1),
                        low: closes.map((c) => c - 1),
                        close: closes,
                        volume: closes.map(() => 100_000),
                      },
                    ],
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("BWIBBU_ALL")) {
        return new Response(
          JSON.stringify([{ Code: "2881", PEratio: "12.35", PBratio: "1.45", DividendYield: "3.41" }]),
          { status: 200 },
        );
      }
      if (url.includes("t187ap05_L")) {
        return new Response(
          JSON.stringify([
            {
              公司代號: "2881",
              資料年月: "11511",
              "營業收入-去年同月增減(%)": "-10.5",
              "累計營業收入-前期比較增減(%)": "12.8",
            },
          ]),
          { status: 200 },
        );
      }
      if (url.includes("announcement/punish") || url.includes("announcement/notice")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes("fund/T86")) {
        return new Response(
          JSON.stringify({
            stat: "OK",
            date: "20261205",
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
              "三大法人買賣超股數",
            ],
            data: [
              ["2881", "富邦金", "0", "0", "1,000,000", "0", "0", "0", "0", "0", "500,000", "0", "1,500,000"],
              ["0050", "元大台灣50", "0", "0", "2,000,000", "0", "0", "0", "0", "0", "100,000", "0", "2,100,000"],
            ],
          }),
          { status: 200 },
        );
      }

      return new Response("Not Found", { status: 404 });
    });

    const result = await runBatchWatchlistCheck([
      { symbol: "0050", market: "TW", cost_price: 80 },
      { symbol: "2881", market: "TW", is_financial_sector: true, cost_price: 110 },
      { symbol: "未知代碼XYZ999" },
    ]);

    expect(result.total_requested).toBe(3);
    expect(result.succeeded).toBe(2);
    expect(result.failed_or_ambiguous).toBe(1);

    // Verify shared TWSE tables were fetched ONCE despite 2 TW stocks
    expect(fetchedUrls.filter((u) => u.includes("BWIBBU_ALL"))).toHaveLength(1);
    expect(fetchedUrls.filter((u) => u.includes("t187ap05_L"))).toHaveLength(1);
    expect(fetchedUrls.filter((u) => u.includes("announcement/punish"))).toHaveLength(1);
    expect(fetchedUrls.filter((u) => u.includes("fund/T86")).length).toBeLessThanOrEqual(5);

    const etfItem = result.items[0]!;
    expect(etfItem.asset_type).toBe("etf");
    expect(etfItem.risk_digest?.light).toBe("🟢");
    // Monotonically rising fixture produces RSI=100 (overbought) -> 減碼觀察
    expect(etfItem.holding_check?.holding_status).toBe("減碼觀察");

    const finItem = result.items[1]!;
    expect(finItem.valuation_and_revenue?.pe).toBe(12.35);
    expect(finItem.tw_institutional_digest?.days_available).toBeGreaterThan(0);

    expect(result.items[2]?.status).toBe("ambiguous");
  });
});
