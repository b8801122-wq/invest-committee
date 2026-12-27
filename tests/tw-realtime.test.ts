import { describe, expect, it } from "vitest";
import { analyzeTwDayTrading } from "../src/domain/daytrading.js";
import { performTechnicalAnalysis, type OhlcvBar } from "../src/domain/indicators.js";
import {
  parseGoogleNewsRssXml,
  parseTwMisQuoteRow,
  type RawTwMisRow,
} from "../src/domain/tw-realtime.js";

function makeSampleBars(days = 40): OhlcvBar[] {
  const bars: OhlcvBar[] = [];
  let price = 100;
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10);
    const delta = (i % 2 === 0 ? 1 : -0.6) * 1.4;
    const open = Number(price.toFixed(2));
    const close = Number((price + delta).toFixed(2));
    const high = Number((Math.max(open, close) + 2.2).toFixed(2));
    const low = Number((Math.min(open, close) - 1.8).toFixed(2));
    bars.push({ date: d, open, high, low, close, volume: 1200000 + i * 10000 });
    price = close;
  }
  return bars;
}

describe("M1: TWSE MIS real-time quote parser", () => {
  it("parses normal TWSE trade with tight 5-level bid/ask spread", () => {
    const row: RawTwMisRow = {
      c: "2330",
      n: "台積電",
      ex: "tse",
      d: "20261224",
      t: "13:30:00",
      z: "1085.0000",
      y: "1080.0000",
      o: "1082.0000",
      h: "1090.0000",
      l: "1075.0000",
      u: "1185.0000",
      w: "972.0000",
      v: "32450",
      b: "1080.0000_1075.0000_1070.0000_1065.0000_1060.0000_",
      a: "1085.0000_1090.0000_1095.0000_1100.0000_1105.0000_",
    };

    const parsed = parseTwMisQuoteRow(row);
    expect(parsed).not.toBeNull();
    expect(parsed?.code).toBe("2330");
    expect(parsed?.name).toBe("台積電");
    expect(parsed?.exchange).toBe("TWSE");
    expect(parsed?.date).toBe("2026-12-24");
    expect(parsed?.time_taipei).toBe("13:30:00");
    expect(parsed?.price).toBe(1085);
    expect(parsed?.price_basis).toBe("last_trade");
    expect(parsed?.change_pct).toBeCloseTo(0.46, 2);
    expect(parsed?.best_bid).toBe(1080);
    expect(parsed?.best_ask).toBe(1085);
    expect(parsed?.bid_ask_spread_pct).toBeCloseTo(0.462, 3);
    expect(parsed?.spread_warning).toBeNull();
    expect(parsed?.volume_lots).toBe(32450);
  });

  it("handles auction z='-' fallback via best_bid -> best_ask -> prev_close and flags wide spread >= 0.5%", () => {
    const bidFallback = parseTwMisQuoteRow({
      c: "6488",
      n: "環球晶",
      ex: "otc",
      d: "20261224",
      t: "08:59:55",
      z: "-",
      y: "400.0000",
      b: "398.0000_397.0000_",
      a: "402.0000_403.0000_",
    });
    expect(bidFallback?.exchange).toBe("TPEx");
    expect(bidFallback?.price).toBe(398);
    expect(bidFallback?.price_basis).toBe("best_bid");
    expect(bidFallback?.bid_ask_spread_pct).toBe(1);
    expect(bidFallback?.spread_warning).toContain("價差偏寬");

    const askFallback = parseTwMisQuoteRow({
      c: "6488",
      ex: "otc",
      z: "-",
      y: "400.0000",
      b: "-",
      a: "401.5000_",
    });
    expect(askFallback?.price).toBe(401.5);
    expect(askFallback?.price_basis).toBe("best_ask");

    const prevFallback = parseTwMisQuoteRow({
      c: "6488",
      ex: "otc",
      z: "-",
      y: "400.0000",
      b: "-",
      a: "-",
    });
    expect(prevFallback?.price).toBe(400);
    expect(prevFallback?.price_basis).toBe("prev_close");
  });

  it("classifies TAIEX t00 as INDEX", () => {
    const taiex = parseTwMisQuoteRow({
      c: "t00",
      n: "發行量加權股價指數",
      ex: "tse",
      d: "20261224",
      t: "13:33:00",
      z: "23450.12",
      y: "23200.00",
    });
    expect(taiex?.exchange).toBe("INDEX");
    expect(taiex?.price).toBe(23450.12);
    expect(taiex?.change_pct).toBeCloseTo(1.08, 2);
  });
});

describe("M2: Google News zh-TW RSS parser", () => {
  it("parses CDATA, HTML entities, publisher suffix stripping, ISO date, and deduplication", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <item>
        <title><![CDATA[台積電(2330)法說會前瞻 &amp; 2奈米進度 - 經濟日報]]></title>
        <link>https://news.google.com/rss/articles/abc1</link>
        <pubDate>Thu, 24 Dec 2026 04:30:00 GMT</pubDate>
        <source url="https://money.udn.com">經濟日報</source>
      </item>
      <item>
        <title>台積電(2330)法說會前瞻 &amp; 2奈米進度 - 經濟日報</title>
        <link>https://news.google.com/rss/articles/dup</link>
        <pubDate>Thu, 24 Dec 2026 04:35:00 GMT</pubDate>
        <source>經濟日報</source>
      </item>
      <item>
        <title>外資連買台積電 &#39;AI需求強勁&#39; - 鉅亨網</title>
        <link>https://news.cnyes.com/news/id/5812345</link>
        <pubDate>Wed, 23 Dec 2026 09:15:00 GMT</pubDate>
      </item>
      <item>
        <title>第三則新聞 - 工商時報</title>
        <link>https://news.google.com/rss/articles/abc3</link>
        <pubDate>Tue, 22 Dec 2026 08:00:00 GMT</pubDate>
        <source>工商時報</source>
      </item>
    </channel></rss>`;

    const items = parseGoogleNewsRssXml(xml, 2);
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      title: "台積電(2330)法說會前瞻 & 2奈米進度",
      publisher: "經濟日報",
      published_at: "2026-12-24",
      link: null, // Google News opaque redirect URL omitted to save tokens
    });
    expect(items[1]).toEqual({
      title: "外資連買台積電 'AI需求強勁'",
      publisher: "鉅亨網",
      published_at: "2026-12-23",
      link: "https://news.cnyes.com/news/id/5812345",
    });
  });
});

describe("Day-trading integration with TWSE MIS intraday spread", () => {
  it("attaches intraday_realtime and appends wide spread warning to suitability_reasons", () => {
    const bars = makeSampleBars();
    const indicators = performTechnicalAnalysis({
      stock_code: "6488.TWO",
      market: "TW",
      historical: bars,
    });
    const rt = parseTwMisQuoteRow({
      c: "6488",
      n: "環球晶",
      ex: "otc",
      d: "20261224",
      t: "10:15:00",
      z: "400.00",
      y: "396.00",
      o: "398.00",
      h: "403.00",
      l: "397.00",
      u: "435.50",
      w: "356.50",
      b: "398.00_397.50_",
      a: "401.00_401.50_",
    });

    const result = analyzeTwDayTrading({
      stock_code: "6488.TWO",
      indicators,
      gate: {
        is_eligible_day_trading: true,
        is_suspended_day_trading: false,
        is_disposal_stock: false,
        is_notice_stock: false,
        source_note: "test",
      },
      realtime_quote: rt,
    });

    expect(result.intraday_realtime).not.toBeNull();
    expect(result.intraday_realtime?.best_bid).toBe(398);
    expect(result.intraday_realtime?.best_ask).toBe(401);
    expect(result.intraday_realtime?.bid_ask_spread_pct).toBeCloseTo(0.751, 3);
    expect(result.intraday_realtime?.spread_warning).toContain("價差偏寬");
    expect(result.suitability_reasons.some((r) => r.includes("價差偏寬"))).toBe(true);
    expect(result.summary_lines[0]).toContain("即時價差 0.751%");
  });
});
