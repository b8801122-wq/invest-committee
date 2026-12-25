import { describe, expect, it } from "vitest";
import {
  calculateAmplitude,
  calculateATR,
  calculateBias,
  calculateBOLL,
  calculateKDJ,
  calculateMA,
  calculateMACD,
  calculateRSI,
  detectGaps,
  performTechnicalAnalysis,
  type OhlcvBar,
} from "../src/domain/indicators.js";

function makeDays(closes: number[], highOff = 1.0, lowOff = 1.0, start = "2026-01-01"): OhlcvBar[] {
  const startMs = Date.parse(`${start}T00:00:00Z`);
  return closes.map((c, i) => ({
    date: new Date(startMs + i * 86_400_000).toISOString().slice(0, 10),
    open: c,
    high: c + highOff,
    low: c - lowOff,
    close: c,
    volume: 1000,
  }));
}

describe("indicators.ts parity with scripts/test_indicators.py", () => {
  it("calculates MA5 of linear series 1..10", () => {
    const ma = calculateMA(
      Array.from({ length: 10 }, (_, i) => i + 1),
      5,
    );
    expect(ma[ma.length - 1]).toBeCloseTo(8.0, 6);
    expect(ma[3]).toBeNull();
  });

  it("calculates RSI=100 for strictly rising series", () => {
    const rsi = calculateRSI(
      Array.from({ length: 30 }, (_, i) => i + 1),
      14,
    );
    expect(rsi[rsi.length - 1]).toBe(100);
  });

  it("calculates ATR=0 for constant flat series", () => {
    const flat = Array(20).fill(10.0);
    const r = calculateATR(flat, flat, flat, 14);
    expect(r.atr[r.atr.length - 1]).toBe(0);
  });

  it("calculates BOLL for constant window with percent_b=0.5", () => {
    const r = calculateBOLL(Array(25).fill(10.0), 20, 2);
    expect(r.upper[r.upper.length - 1]).toBeCloseTo(10.0, 4);
    expect(r.middle[r.middle.length - 1]).toBeCloseTo(10.0, 4);
    expect(r.lower[r.lower.length - 1]).toBeCloseTo(10.0, 4);
    expect(r.percent_b[r.percent_b.length - 1]).toBe(0.5);
  });

  it("calculates MACD=0 for constant series", () => {
    const r = calculateMACD(Array(60).fill(10.0));
    expect(r.dif[r.dif.length - 1]).toBeCloseTo(0.0, 6);
    expect(r.macd[r.macd.length - 1]).toBeCloseTo(0.0, 6);
  });

  it("calculates KDJ neutral 50 for constant series", () => {
    const flat = Array(20).fill(10.0);
    const r = calculateKDJ(flat, flat, flat);
    expect(r.k[r.k.length - 1]).toBeCloseTo(50.0, 2);
    expect(r.j[r.j.length - 1]).toBeCloseTo(50.0, 2);
  });

  it("calculates bias_20 of linear series 1..30 and null when insufficient", () => {
    const closes = Array.from({ length: 30 }, (_, i) => i + 1);
    const b = calculateBias(closes, [20]);
    expect(b.bias_20).toBeCloseTo(((30 - 20.5) / 20.5) * 100, 2);

    const bInsuff = calculateBias([1.0, 2.0], [250]);
    expect(bInsuff.bias_250).toBeNull();
  });

  it("detects up gap with ascending data and no gap in continuous series", () => {
    const days = makeDays([10.0, 12.0, 12.5, 12.4, 12.6], 0.5, 1.0);
    const r = detectGaps(days, 12.6);
    expect(r.has_gaps).toBe(true);
    expect(r.up_gaps).toHaveLength(1);
    expect(r.up_gaps[0]?.role).toBe("支撐位");

    const continuous = makeDays([10.0, 10.1, 10.2, 10.1, 10.3]);
    expect(detectGaps(continuous, 10.3).has_gaps).toBe(false);
  });

  it("sorts reversed historical input before performing technical analysis", () => {
    const days = makeDays(Array.from({ length: 70 }, (_, i) => i + 1));
    const result = performTechnicalAnalysis({
      stock_code: "TEST",
      market: "TW",
      current_price: 70.0,
      historical: [...days].reverse(),
    });
    expect(result.technical_indicators.ma.ma5).toBeCloseTo(68.0, 2);
    expect(result.technical_indicators.bias.bias_20).not.toBeNull();
    expect(result.trend_analysis.daily.trend).toBe("多頭排列");
  });

  it("calculates 5-day average intraday amplitude accurately", () => {
    const flat = makeDays(Array(7).fill(100.0), 0.0, 0.0);
    expect(calculateAmplitude(flat, 5).amplitude_pct).toBeCloseTo(0.0, 4);

    const amp4 = makeDays(Array(7).fill(100.0), 2.0, 2.0);
    expect(calculateAmplitude(amp4, 5).amplitude_pct).toBeCloseTo(4.0, 4);

    const short = makeDays(Array(3).fill(100.0), 1.0, 1.0);
    expect(calculateAmplitude(short, 5).amplitude_pct).toBeNull();
  });
});
