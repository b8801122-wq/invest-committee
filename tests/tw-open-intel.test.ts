import { describe, expect, it } from "vitest";
import {
  evaluateHolidayCalendar,
  FetchLimiter,
  parseMisEtfMap,
  parseTwseFhFinancialsMap,
  parseTwseMarginMap,
  parseTwsePledgeAlertMap,
  rocToIsoDate,
} from "../src/domain/tw-open-intel.js";

describe("tw-open-intel parsers & FetchLimiter", () => {
  it("converts ROC and ISO dates accurately", () => {
    expect(rocToIsoDate("1151226")).toBe("2026-12-26");
    expect(rocToIsoDate("116/01/07")).toBe("2027-01-07");
    expect(rocToIsoDate("20261224")).toBe("2026-12-24");
    expect(rocToIsoDate("")).toBeNull();
  });

  it("parses MIS ETF NAV, premium/discount warnings, and unit flow", () => {
    const map = parseMisEtfMap({
      a1: [
        {
          msgArray: [
            {
              a: "0050",
              b: "元大台灣50",
              c: 27157500000,
              d: 4000000,
              e: 89.25,
              f: 89.07,
              g: 0.2,
              i: "20261224",
            },
            {
              a: "00999",
              b: "高溢價測試ETF",
              c: 1000000,
              d: -50000,
              e: 20.5,
              f: 20.0,
              g: 2.5,
              i: "20261224",
            },
          ],
        },
      ],
    });

    const etf0050 = map.get("0050");
    expect(etf0050).toBeDefined();
    expect(etf0050!.estimated_nav).toBe(89.07);
    expect(etf0050!.premium_discount_pct).toBe(0.2);
    expect(etf0050!.premium_warning).toBeNull();
    expect(etf0050!.flow_signal).toContain("淨申購");

    const etfHigh = map.get("00999");
    expect(etfHigh!.premium_warning).toContain("溢價偏高");
    expect(etfHigh!.flow_signal).toContain("淨買回");
  });

  it("parses TWSE t187ap09_L bucketed pledge-alert strings into exact stock code map", () => {
    const map = parseTwsePledgeAlertMap([
      {
        出表日期: "1150819",
        百分比: "90 以上",
        公司名稱: "3040      遠見  99.36\r\n2530      華建  92.69\r\n",
      },
      {
        出表日期: "1150819",
        百分比: "20 以下",
        公司名稱: "2881      富邦金  12.45\n",
      },
    ]);

    expect(map.get("3040")).toBe(99.36);
    expect(map.get("2530")).toBe(92.69);
    expect(map.get("2881")).toBe(12.45);
    expect(map.has("2330")).toBe(false);
  });

  it("parses TWSE MI_MARGN utilization and short/margin ratio", () => {
    const map = parseTwseMarginMap([
      {
        股票代號: "2330",
        融資前日餘額: "10000",
        融資今日餘額: "10500",
        融資限額: "100000",
        融券前日餘額: "400",
        融券今日餘額: "525",
        註記: " ",
      },
    ]);

    const tsmc = map.get("2330");
    expect(tsmc).toBeDefined();
    expect(tsmc!.margin_balance_lots).toBe(10500);
    expect(tsmc!.margin_1d_change_lots).toBe(500);
    expect(tsmc!.margin_utilization_pct).toBe(10.5);
    expect(tsmc!.short_to_margin_ratio_pct).toBe(5);
  });

  it("parses Financial Holding (fh) quarterly income & balance sheet debt ratio", () => {
    const map = parseTwseFhFinancialsMap(
      [
        {
          年度: "115",
          季別: "3",
          公司代號: "2881",
          淨收益: "100000",
          "本期稅後淨利（淨損）": "45000",
          "基本每股盈餘（元）": "3.21",
        },
      ],
      [
        {
          公司代號: "2881",
          資產總額: "10000000",
          負債總額: "9100000",
          權益總額: "900000",
          每股參考淨值: "62.5",
        },
      ],
    );

    const fubon = map.get("2881");
    expect(fubon).toBeDefined();
    expect(fubon!.period).toBe("2026Q3");
    expect(fubon!.eps_twd).toBe(3.21);
    expect(fubon!.debt_to_asset_ratio_pct).toBe(91);
    expect(fubon!.bvps_twd).toBe(62.5);
  });

  it("evaluates TWSE holiday calendar accurately", () => {
    const holidays = [
      { Name: "中華民國開國紀念日", Date: "1160101", Weekday: "五", Description: "依規定放假1日。" },
      { Name: "國曆新年開始交易日", Date: "1160104", Weekday: "一", Description: "正常交易。" },
    ];

    const onHoliday = evaluateHolidayCalendar(holidays, "2027-01-01");
    expect(onHoliday.is_weekend_or_holiday_today).toBe(true);
    expect(onHoliday.today_note).toContain("中華民國開國紀念日");

    const beforeHoliday = evaluateHolidayCalendar(holidays, "2026-12-28");
    expect(beforeHoliday.is_weekend_or_holiday_today).toBe(false);
    expect(beforeHoliday.upcoming_holidays_14d).toHaveLength(1);
    expect(beforeHoliday.upcoming_holidays_14d[0]!.date).toBe("2027-01-01");
  });

  it("enforces max concurrency in FetchLimiter", async () => {
    const limiter = new FetchLimiter(2);
    let current = 0;
    let peak = 0;

    await Promise.all(
      Array.from({ length: 6 }, () =>
        limiter.run(async () => {
          current++;
          peak = Math.max(peak, current);
          await new Promise((r) => setTimeout(r, 15));
          current--;
        }),
      ),
    );

    expect(peak).toBeLessThanOrEqual(2);
  });
});
