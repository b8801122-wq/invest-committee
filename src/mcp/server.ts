import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { generateActionPlan } from "../domain/action-plan.js";
import { runBatchWatchlistCheck } from "../domain/batch-watchlist.js";
import { analyzeTwDayTrading } from "../domain/daytrading.js";
import { evaluateFundamentals } from "../domain/fundamental.js";
import { getCommitteeGuide } from "../domain/guides.js";
import { performTechnicalAnalysis } from "../domain/indicators.js";
import { fetchStockSnapshot, fetchTwseExtras, fetchYahooHistory } from "../domain/market-data.js";
import { analyzePortfolioAllocation } from "../domain/portfolio-opt.js";
import { evaluateRiskRadar } from "../domain/risk-radar.js";
import { routeSymbol } from "../domain/routing.js";
import { fetchSuperinvestor13f } from "../domain/sec-13f.js";
import { fetchTwMarketContext } from "../domain/tw-open-intel.js";
import { fetchTwMisRealtimeQuotes } from "../domain/tw-realtime.js";

export const SERVER_INFO = {
  name: "invest-committee-mcp",
  title: "Invest Committee — TW/US Stock Research & Portfolio MCP",
  version: "1.7.0",
  description:
    "Multi-market institutional stock research MCP server: TWSE MIS zero-delay quotes & 5-level spread, Google News zh-TW RSS, adjusted technicals, TWSE/TPEx/TAIFEX/FinMind/SEC EDGAR (10-K/Form 4/13D/13F) & Yahoo consensus intelligence, 4D risk radar, multi-currency HRP & buy-only DCA rebalancing.",
  websiteUrl: "https://github.com/b8801122-wq/invest-committee",
} as const;

export const SERVER_INSTRUCTIONS = [
  "Invest Committee MCP 為唯讀跨市場（台股 TWSE/TPEx、美股 US、港股 HK、A股 CN）投資委員會研究伺服器，所有工具皆不提供下單功能。",
  "工具選擇規則：",
  "- 多檔自選股健檢（2–15 檔）：優先一次呼叫 `batch_watchlist_check`，避免逐檔重複呼叫。",
  "- 單股深度研究：先呼叫 `get_stock_snapshot`（支援台股中文全名、代碼與美股 Ticker）與 `calculate_technical_indicators`，再視需要呼叫 `evaluate_fundamentals`、`evaluate_risk_radar`、`generate_action_plan`。",
  "- 台股大盤風控、外資台指期未平倉、休市日曆與即時 USD/TWD 匯率：呼叫 `get_tw_market_context`。",
  "- 投資組合相關性、風險貢獻、HRP/ERC 配置與只買不賣定投再平衡：呼叫 `analyze_portfolio_allocation`。",
  "- 追蹤巴菲特（Berkshire）、Bill Ackman、李錄等超級投資人最新 SEC 13F-HR 重倉與季變動：呼叫 `get_superinvestor_13f`。",
  "- 台股當沖劇本評估：呼叫 `analyze_tw_daytrading`（處置股或不可當沖時嚴禁輸出進出場劇本）。",
  "資料紀律與紅線：",
  "- 所有數據須標註來源與基準日；缺漏欄位一律標示「未獲取」，嚴禁編造或猜測替代標的。",
  "- 欄位尾碼 `_pct` 皆為百分比數值；台股法人買賣超為「股數」（1 張 = 1,000 股）；美股 SEC 13F 與財報金額為 USD。",
  "- 回覆須以客觀研究口徑呈現，必附「僅供研究參考，非投資建議，下單與盈虧自負」免責聲明。",
].join("\n");

export const TOOL_NAMES = [
  "get_stock_snapshot",
  "batch_watchlist_check",
  "get_tw_market_context",
  "get_superinvestor_13f",
  "analyze_portfolio_allocation",
  "calculate_technical_indicators",
  "evaluate_fundamentals",
  "evaluate_risk_radar",
  "generate_action_plan",
  "analyze_tw_daytrading",
  "get_committee_guide",
] as const;

export const PROMPT_NAMES = [
  "deep_dive_stock",
  "watchlist_health_check",
  "portfolio_rebalance_plan",
  "tw_daytrade_playbook",
] as const;

const MarketEnum = z.enum(["TW", "US", "HK", "CN"]);
const RangeEnum = z.enum(["3mo", "6mo", "1y", "2y"]);

const OhlcvBarSchema = z.object({
  date: z.string().describe("YYYY-MM-DD"),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  volume: z.number().min(0),
});

function toToolResult<T extends Record<string, unknown>>(output: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(output) }],
    structuredContent: output,
  };
}

type ToolResultLike = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function withToolTelemetry<TArgs, TRes extends ToolResultLike>(
  toolName: string,
  fn: (args: TArgs) => Promise<TRes>,
): (args: TArgs) => Promise<TRes> {
  return async (args: TArgs) => {
    const start = Date.now();
    try {
      const res = await fn(args);
      console.log(
        JSON.stringify({
          event: "mcp_tool_call",
          tool: toolName,
          status: res.isError ? "tool_error" : "ok",
          duration_ms: Date.now() - start,
        }),
      );
      return res;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "mcp_tool_call",
          tool: toolName,
          status: "exception",
          duration_ms: Date.now() - start,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      throw error;
    }
  };
}

// ---------- Output Schemas ----------

const GateSchema = z.object({
  is_eligible_day_trading: z.boolean().nullable(),
  is_suspended_day_trading: z.boolean().nullable(),
  is_disposal_stock: z.boolean().nullable(),
  is_notice_stock: z.boolean().nullable(),
  source_note: z.string(),
});

const SnapshotOutputSchema = z.object({
  status: z.enum(["ok", "ambiguous", "not_found"]),
  input_symbol: z.string(),
  stock_code: z.string(),
  market: MarketEnum.nullable(),
  asset_type_hint: z.enum(["equity", "etf", "unknown"]),
  route_reason: z.string(),
  company_name: z.string().nullable(),
  currency: z.string().nullable(),
  exchange: z.string().nullable(),
  current_price: z.number().nullable(),
  previous_close: z.number().nullable(),
  change_pct: z.number().nullable(),
  fifty_two_week_high: z.number().nullable(),
  fifty_two_week_low: z.number().nullable(),
  latest_trading_date: z.string().nullable(),
  latest_volume: z.number().nullable(),
  latest_turnover_estimate: z.number().nullable(),
  historical_days_available: z.number(),
  tw_realtime_quote: z
    .object({
      code: z.string(),
      name: z.string().nullable(),
      exchange: z.enum(["TWSE", "TPEx", "INDEX"]),
      date: z.string().nullable(),
      time_taipei: z.string().nullable(),
      price: z.number().nullable(),
      price_basis: z.enum(["last_trade", "best_bid", "best_ask", "prev_close", "unavailable"]),
      previous_close: z.number().nullable(),
      change_pct: z.number().nullable(),
      open: z.number().nullable(),
      high: z.number().nullable(),
      low: z.number().nullable(),
      limit_up: z.number().nullable(),
      limit_down: z.number().nullable(),
      volume_lots: z.number().nullable(),
      best_bid: z.number().nullable(),
      best_ask: z.number().nullable(),
      bid_ask_spread_pct: z.number().nullable(),
      spread_warning: z.string().nullable(),
      source: z.string(),
    })
    .nullable(),
  tw_valuation: z
    .object({
      pe: z.number().nullable(),
      pb: z.number().nullable(),
      dividend_yield_pct: z.number().nullable(),
      source: z.string(),
    })
    .nullable(),
  tw_monthly_revenue: z
    .object({
      ym: z.string().nullable(),
      revenue_thousand_twd: z.number().nullable(),
      yoy_pct: z.number().nullable(),
      cum_yoy_pct: z.number().nullable(),
      source: z.string(),
    })
    .nullable(),
  tw_compliance_and_daytrading: GateSchema.nullable(),
  tw_institutional_flow: z
    .object({
      latest_date: z.string().nullable(),
      days_available: z.number(),
      daily_records: z.array(
        z.object({
          date: z.string(),
          foreign_net_shares: z.number(),
          trust_net_shares: z.number(),
          dealer_net_shares: z.number(),
          total_net_shares: z.number(),
        }),
      ),
      sum_5d_foreign_shares: z.number().nullable(),
      sum_5d_trust_shares: z.number().nullable(),
      sum_5d_dealer_shares: z.number().nullable(),
      sum_5d_total_shares: z.number().nullable(),
      foreign_streak_days: z.number(),
      trust_streak_days: z.number(),
      total_streak_days: z.number(),
      flow_signal: z.string(),
      source: z.string(),
    })
    .nullable(),
  tw_finmind_fundamentals: z
    .object({
      status: z.enum(["ok", "partial", "rate_limited", "error"]),
      valuation_5y: z
        .object({
          latest_date: z.string().nullable(),
          pe: z.number().nullable(),
          pb: z.number().nullable(),
          dividend_yield_pct: z.number().nullable(),
          pe_5y_percentile: z.number().nullable(),
          pe_5y_min: z.number().nullable(),
          pe_5y_median: z.number().nullable(),
          pe_5y_max: z.number().nullable(),
          pe_samples_count: z.number(),
        })
        .nullable(),
      financials: z
        .object({
          latest_fiscal_year: z.string().nullable(),
          latest_bs_date: z.string().nullable(),
          annual_revenues_twd: z.array(z.number()),
          annual_net_incomes_twd: z.array(z.number()),
          quarterly_gross_margins_pct: z.array(z.number()),
          latest_revenue_yoy_pct: z.number().nullable(),
          operating_margin_pct: z.number().nullable(),
          debt_to_asset_ratio_pct: z.number().nullable(),
          net_income_cash_ratio: z.number().nullable(),
          fcf_margin_pct: z.number().nullable(),
          latest_operating_cash_flow_twd: z.number().nullable(),
          latest_free_cash_flow_twd: z.number().nullable(),
        })
        .nullable(),
      dividends_5y: z
        .object({
          years_count: z.number(),
          avg_cash_dividend: z.number().nullable(),
          latest_cash_dividend: z.number().nullable(),
          records: z.array(
            z.object({
              year: z.string(),
              cash_dividend: z.number(),
              stock_dividend: z.number(),
              ex_dividend_date: z.string().nullable(),
            }),
          ),
        })
        .nullable(),
      margin_trading: z
        .object({
          latest_date: z.string().nullable(),
          margin_balance_lots: z.number().nullable(),
          margin_5d_change_lots: z.number().nullable(),
          margin_utilization_pct: z.number().nullable(),
          short_balance_lots: z.number().nullable(),
          short_5d_change_lots: z.number().nullable(),
          signal: z.string(),
        })
        .nullable(),
      source: z.string(),
      note: z.string().nullable(),
    })
    .nullable(),
  tw_etf_intel: z
    .object({
      nav_date: z.string().nullable(),
      market_price: z.number().nullable(),
      estimated_nav: z.number().nullable(),
      premium_discount_pct: z.number().nullable(),
      premium_warning: z.string().nullable(),
      issued_units: z.number().nullable(),
      daily_unit_change: z.number().nullable(),
      flow_signal: z.string().nullable(),
      fund_type: z.string().nullable(),
      tracking_index: z.string().nullable(),
      dca_rank: z.number().nullable(),
      dca_accounts: z.number().nullable(),
      source: z.string(),
    })
    .nullable(),
  tw_governance_and_events: z
    .object({
      pledge_alert_ratio_pct: z.number().nullable(),
      has_high_pledge_alert: z.boolean().nullable(),
      has_director_shortfall: z.boolean().nullable(),
      has_regulatory_penalty: z.boolean().nullable(),
      penalty_summary: z.string().nullable(),
      has_insider_sale_filing: z.boolean().nullable(),
      insider_sale_summary: z.string().nullable(),
      upcoming_ex_dividend: z
        .object({
          date: z.string(),
          type: z.string(),
          cash_dividend: z.number().nullable(),
          stock_dividend_ratio: z.number().nullable(),
        })
        .nullable(),
      recent_material_news: z.array(
        z.object({
          date: z.string(),
          subject: z.string(),
        }),
      ),
      sources: z.array(z.string()),
    })
    .nullable(),
  tw_margin_snapshot: z
    .object({
      margin_balance_lots: z.number().nullable(),
      margin_1d_change_lots: z.number().nullable(),
      margin_utilization_pct: z.number().nullable(),
      short_balance_lots: z.number().nullable(),
      short_1d_change_lots: z.number().nullable(),
      short_to_margin_ratio_pct: z.number().nullable(),
      margin_note: z.string().nullable(),
      source: z.string(),
    })
    .nullable(),
  tw_fh_financials: z
    .object({
      period: z.string(),
      net_revenue_thousand_twd: z.number().nullable(),
      net_income_thousand_twd: z.number().nullable(),
      eps_twd: z.number().nullable(),
      total_assets_thousand_twd: z.number().nullable(),
      total_liabilities_thousand_twd: z.number().nullable(),
      total_equity_thousand_twd: z.number().nullable(),
      debt_to_asset_ratio_pct: z.number().nullable(),
      bvps_twd: z.number().nullable(),
      source: z.string(),
    })
    .nullable(),
  us_sec_financials: z
    .object({
      status: z.enum(["ok", "not_found", "error"]),
      cik: z.string().nullable(),
      entity_name: z.string().nullable(),
      latest_fiscal_year_end: z.string().nullable(),
      latest_filing_date: z.string().nullable(),
      annual_revenues_usd: z.array(z.number()),
      annual_net_incomes_usd: z.array(z.number()),
      quarterly_gross_margins_pct: z.array(z.number()),
      latest_revenue_yoy_pct: z.number().nullable(),
      latest_operating_cash_flow_usd: z.number().nullable(),
      latest_free_cash_flow_usd: z.number().nullable(),
      latest_net_income_usd: z.number().nullable(),
      latest_rd_expense_usd: z.number().nullable(),
      net_income_cash_ratio: z.number().nullable(),
      fcf_margin_pct: z.number().nullable(),
      operating_margin_pct: z.number().nullable(),
      debt_to_asset_ratio_pct: z.number().nullable(),
      deferred_revenue_ratio_pct: z.number().nullable(),
      filings_and_insider: z
        .object({
          checked: z.boolean(),
          form4_count_90d: z.number(),
          form144_count_90d: z.number(),
          latest_form4_date: z.string().nullable(),
          latest_form144_date: z.string().nullable(),
          frequent_insider_sale_signal: z.boolean(),
          open_market_buy_count_sampled: z.number(),
          open_market_sell_count_sampled: z.number(),
          open_market_buy_usd_sampled: z.number(),
          open_market_sell_usd_sampled: z.number(),
          cluster_buy_signal: z.boolean(),
          recent_form4_trades: z.array(
            z.object({
              date: z.string(),
              insider_name: z.string(),
              role: z.string(),
              code: z.string(),
              action: z.enum(["公開市場買進", "公開市場賣出", "選擇權/RSU", "其他"]),
              shares: z.number(),
              price_usd: z.number().nullable(),
              value_usd: z.number().nullable(),
              filing_url: z.string(),
            }),
          ),
          schedule_13d_13g_12m: z.array(
            z.object({
              date: z.string(),
              form: z.string(),
              kind: z.enum(["13D(激進/控制權)", "13G(被動>5%大股東)"]),
              filing_url: z.string(),
            }),
          ),
          late_filing_notices_12m: z.array(z.string()),
          risk_8k_events_12m: z.array(
            z.object({
              date: z.string(),
              form: z.string(),
              items: z.array(z.string()),
              label: z.string(),
            }),
          ),
          has_compliance_red_flag: z.boolean().nullable(),
          edgar_company_url: z.string().nullable(),
          summary: z.string(),
        })
        .nullable(),
      source: z.string(),
      note: z.string().nullable(),
    })
    .nullable(),
  yahoo_quote_summary: z
    .object({
      extended_hours: z.object({
        market_state: z.string().nullable(),
        pre_market_price: z.number().nullable(),
        pre_market_change_pct: z.number().nullable(),
        post_market_price: z.number().nullable(),
        post_market_change_pct: z.number().nullable(),
      }),
      valuation: z.object({
        trailing_pe: z.number().nullable(),
        forward_pe: z.number().nullable(),
        price_to_book: z.number().nullable(),
        peg_ratio: z.number().nullable(),
        ev_to_ebitda: z.number().nullable(),
        dividend_yield_pct: z.number().nullable(),
        beta: z.number().nullable(),
        market_cap: z.number().nullable(),
        roe_pct: z.number().nullable(),
        profit_margin_pct: z.number().nullable(),
      }),
      analyst_consensus: z.object({
        recommendation_key: z.string().nullable(),
        recommendation_mean: z.number().nullable(),
        analyst_count: z.number().nullable(),
        target_low: z.number().nullable(),
        target_mean: z.number().nullable(),
        target_high: z.number().nullable(),
        upside_to_mean_pct: z.number().nullable(),
        institutions_held_pct: z.number().nullable(),
        insiders_held_pct: z.number().nullable(),
        short_pct_of_float: z.number().nullable(),
      }),
      earnings_intelligence: z
        .object({
          recent_4q_surprises: z.array(
            z.object({
              quarter: z.string(),
              eps_actual: z.number().nullable(),
              eps_estimate: z.number().nullable(),
              surprise_pct: z.number().nullable(),
            }),
          ),
          beat_count_4q: z.number(),
          miss_count_4q: z.number(),
          current_year_eps_growth_pct: z.number().nullable(),
          next_year_eps_growth_pct: z.number().nullable(),
          revisions_30d_up: z.number().nullable(),
          revisions_30d_down: z.number().nullable(),
          revision_momentum: z.string().nullable(),
          recent_upgrades_downgrades: z.array(
            z.object({
              date: z.string(),
              firm: z.string(),
              to_grade: z.string(),
              action: z.string(),
            }),
          ),
        })
        .nullable(),
      events: z.object({
        next_earnings_date: z.string().nullable(),
        days_to_earnings: z.number().nullable(),
        is_earnings_imminent: z.boolean(),
        ex_dividend_date: z.string().nullable(),
      }),
      etf_profile: z
        .object({
          category: z.string().nullable(),
          family: z.string().nullable(),
          expense_ratio_pct: z.number().nullable(),
          top_holdings: z.array(
            z.object({
              symbol: z.string(),
              name: z.string(),
              weight_pct: z.number(),
            }),
          ),
        })
        .nullable(),
      data_quality_notes: z.array(z.string()),
      source: z.string(),
    })
    .nullable(),
  recent_news: z.array(
    z.object({
      title: z.string(),
      publisher: z.string().nullable(),
      published_at: z.string().nullable(),
      link: z.string().nullable(),
    }),
  ),
  suggested_candidates: z.array(
    z.object({
      symbol: z.string(),
      shortname: z.string(),
      exchange: z.string().nullable(),
      quote_type: z.string().nullable(),
    }),
  ),
  data_sources: z.array(z.string()),
  degraded_reasons: z.array(z.string()),
  missing_fields: z.array(z.string()),
  fetch_time_utc: z.string(),
});

const PriceLevelSchema = z.object({
  price: z.number(),
  method: z.enum(["前高前低", "fibonacci"]),
  date: z.string().optional(),
  ratio: z.number().optional(),
  strength: z.enum(["強", "中", "弱"]),
});

const GapInfoSchema = z.object({
  date: z.string(),
  yesterday_date: z.string(),
  yesterday_high: z.number().optional(),
  today_low: z.number().optional(),
  yesterday_low: z.number().optional(),
  today_high: z.number().optional(),
  gap_size: z.number(),
  gap_pct: z.number(),
  price_range: z.tuple([z.number(), z.number()]),
  role: z.enum(["支撐位", "壓力位"]),
  gap_type: z.enum(["普通缺口", "突破缺口", "持續缺口", "竭盡缺口"]),
});

const IndicatorsOutputSchema = z.object({
  stock_code: z.string(),
  market: z.string(),
  current_price: z.number(),
  analysis_time: z.string(),
  data_source: z.string(),
  data_days: z.number(),
  technical_indicators: z.object({
    ma: z.object({
      ma5: z.number().nullable(),
      ma10: z.number().nullable(),
      ma20: z.number().nullable(),
      ma60: z.number().nullable(),
    }),
    bias: z.record(z.string(), z.number().nullable()),
    macd: z.object({
      signal: z.union([z.string(), z.array(z.string())]),
      description: z.string().optional(),
      dif: z.number().optional(),
      dea: z.number().optional(),
      macd: z.number().optional(),
    }),
    rsi: z.object({
      value: z.number().nullable(),
      signal: z.string(),
      description: z.string(),
    }),
    boll: z.object({
      signal: z.union([z.string(), z.array(z.string())]),
      description: z.string().optional(),
      upper: z.number().optional(),
      middle: z.number().optional(),
      lower: z.number().optional(),
      bandwidth: z.number().nullable().optional(),
      percent_b: z.number().nullable().optional(),
    }),
    kdj: z.object({
      signal: z.union([z.string(), z.array(z.string())]),
      description: z.string().optional(),
      k: z.number().optional(),
      d: z.number().optional(),
      j: z.number().optional(),
    }),
    atr: z.object({
      atr: z.number().nullable(),
      atr_pct: z.number().nullable(),
    }),
  }),
  support_resistance: z.object({
    support_levels: z.array(PriceLevelSchema),
    resistance_levels: z.array(PriceLevelSchema),
    recent_high: z.number().optional(),
    recent_low: z.number().optional(),
  }),
  gap_analysis: z.object({
    up_gaps: z.array(GapInfoSchema),
    down_gaps: z.array(GapInfoSchema),
    filled_up_gaps: z.array(GapInfoSchema),
    filled_down_gaps: z.array(GapInfoSchema),
    has_gaps: z.boolean(),
    has_filled_gaps: z.boolean().optional(),
    total_gaps_count: z.number().optional(),
  }),
  trend_analysis: z.object({
    daily: z.object({
      trend: z.string(),
      description: z.string(),
      strength: z.string().optional(),
    }),
    weekly: z.object({
      trend: z.string(),
      description: z.string(),
      strength: z.string().optional(),
    }),
    resonance: z.object({
      resonance: z.string(),
      confidence: z.string(),
      description: z.string(),
    }),
  }),
  volume_analysis: z.object({
    description: z.string(),
    volume_ratio: z.number().optional(),
    signal: z.string().optional(),
    latest_volume: z.number().optional(),
    amplitude_5_pct: z.number().nullable().optional(),
  }),
});

const FundamentalOutputSchema = z.object({
  stock_code: z.string(),
  growth_resilience: z.object({
    rating: z.enum(["持續穩定成長", "週期性爆發", "穩健成長", "階段性恢復", "成長停滯", "未獲取"]),
    revenue_cagr_pct: z.number().nullable(),
    revenue_positive_yoy_years: z.number().nullable(),
    net_income_cagr_pct: z.number().nullable(),
    net_income_cagr_note: z.string().nullable(),
    net_income_positive_yoy_years: z.number().nullable(),
    years_evaluated: z.number(),
    short_history_note: z.string().nullable(),
  }),
  profitability_quality: z.object({
    rating: z.enum(["健康", "觀察", "警戒", "未獲取"]),
    gross_margin_trend: z.enum(["改善（連3季上升）", "警戒（連3季下滑）", "震盪持平", "未獲取"]),
    cash_to_net_income_ratio: z.number().nullable(),
    cash_quality_rating: z.enum(["健康", "觀察", "警戒", "未獲取"]),
  }),
  rd_intensity: z.object({
    applicable: z.boolean(),
    rd_to_revenue_pct: z.number().nullable(),
    assessment: z.string(),
  }),
  valuation: z.object({
    position: z.enum(["低位", "中位", "高位", "未獲取"]),
    pe: z.number().nullable(),
    pe_5y_percentile: z.number().nullable(),
    peer_median_pe: z.number().nullable(),
    peg: z.number().nullable(),
    peg_assessment: z.string().nullable(),
  }),
  tw_monthly_revenue: z.object({
    latest_yoy_pct: z.number().nullable(),
    recent_3m_yoy_pct: z.number().nullable(),
  }),
  summary_lines: z.tuple([z.string(), z.string(), z.string()]),
  missing_fields: z.array(z.string()),
});

const RiskRadarOutputSchema = z.object({
  stock_code: z.string(),
  asset_type_used: z.enum(["equity", "etf"]),
  total_score: z.number(),
  neutral_filled_score: z.number(),
  observed_score: z.number().nullable(),
  risk_level: z.enum(["低風險", "中風險", "高風險", "資料不足"]),
  light: z.enum(["🟢", "🟡", "🔴", "⚪"]),
  data_coverage_pct: z.number(),
  provided_metrics_count: z.number(),
  applicable_metrics_count: z.number(),
  score_confidence: z.enum(["高", "中", "低（資料不足）"]),
  veto_triggered: z.boolean(),
  operation_model_used: z.enum(["deferred_revenue", "non_deferred", "not_applicable"]),
  ccc_growth_adjusted: z.boolean(),
  weights: z.object({
    financial: z.number(),
    operation: z.number(),
    trading: z.number(),
    compliance: z.number(),
  }),
  dimension_scores: z.object({
    financial: z.number().nullable(),
    operation: z.number().nullable(),
    trading: z.number(),
    compliance: z.number(),
  }),
  metric_breakdown: z.record(z.string(), z.object({ score: z.number(), note: z.string() })),
  neutral_defaults_used: z.array(z.string()),
  self_check: z.object({
    passed: z.boolean(),
    weighted_sum_raw: z.number(),
    notes: z.array(z.string()),
  }),
  summary_line: z.string(),
});

const ActionPlanOutputSchema = z.object({
  stock_code: z.string(),
  market: MarketEnum,
  conclusion: z.enum(["建倉", "等回檔", "觀望", "不建倉"]),
  conclusion_reason: z.string(),
  position_sizing: z.object({
    profile_cap_pct: z.number(),
    risk_factor: z.number(),
    tolerance_factor: z.number(),
    suggested_position_pct: z.number(),
    capped_to_profile_limit: z.boolean(),
    estimated_amount: z.number().nullable(),
    estimated_shares: z.number().nullable(),
    estimated_tw_lots: z.number().nullable(),
    sizing_note: z.string(),
  }),
  entry_plan: z.object({
    entry_low: z.number().nullable(),
    entry_high: z.number().nullable(),
    wait_for_pullback: z.boolean(),
    trigger_price: z.number().nullable(),
    tranche_rule: z.string(),
  }),
  stop_loss: z.object({
    stop_price: z.number().nullable(),
    loss_pct_from_entry: z.number().nullable(),
    basis: z.string(),
  }),
  targets: z.object({
    first_target_technical: z.number().nullable(),
    second_target_consensus: z.number().nullable(),
    note: z.string(),
  }),
  horizon_guidance: z.object({
    horizon: z.enum(["short", "swing", "long"]),
    bias_reference: z.string(),
    valuation_weight: z.string(),
  }),
  reevaluation_triggers: z.array(z.string()),
  disclaimer: z.string(),
});

const DayTradingOutputSchema = z.object({
  stock_code: z.string(),
  market: z.literal("TW"),
  gate_status: z.enum(["passed", "blocked", "unknown"]),
  gate_warning: z.string().nullable(),
  suitability: z.enum(["可做", "觀望", "不可當沖"]),
  suitability_reasons: z.array(z.string()),
  volatility_liquidity: z.object({
    current_price: z.number(),
    atr: z.number().nullable(),
    atr_pct: z.number().nullable(),
    amplitude_5_pct: z.number().nullable(),
    volume_ratio: z.number().nullable(),
    daily_turnover_twd: z.number().nullable(),
  }),
  intraday_realtime: z
    .object({
      price: z.number().nullable(),
      time_taipei: z.string().nullable(),
      open: z.number().nullable(),
      high: z.number().nullable(),
      low: z.number().nullable(),
      best_bid: z.number().nullable(),
      best_ask: z.number().nullable(),
      bid_ask_spread_pct: z.number().nullable(),
      spread_warning: z.string().nullable(),
      limit_up: z.number().nullable(),
      limit_down: z.number().nullable(),
    })
    .nullable(),
  battlefield_zone: z.object({
    low: z.number().nullable(),
    high: z.number().nullable(),
    basis: z.string(),
  }),
  intraday_risk: z.object({
    max_stop_distance_twd: z.number().nullable(),
    max_stop_distance_pct: z.number().nullable(),
    recommended_daily_loss_cap_twd: z.number().nullable(),
    concentration_warning: z.string().nullable(),
  }),
  playbook: z
    .object({
      bull_scenario: z.object({
        trigger: z.string(),
        target: z.string(),
        intraday_stop_loss: z.string(),
      }),
      bear_scenario: z.object({
        trigger: z.string(),
        target: z.string(),
        intraday_stop_loss: z.string(),
      }),
    })
    .nullable(),
  summary_lines: z.tuple([z.string(), z.string(), z.string()]),
  capability_boundary: z.string(),
  disclaimer: z.string(),
});

const GuideOutputSchema = z.object({
  topic: z.enum([
    "workflow",
    "red_lines",
    "fundamental",
    "consensus",
    "technical",
    "risk",
    "action",
    "daytrading",
    "report_template",
  ]),
  title: z.string(),
  rules: z.array(z.string()),
  recommended_tools: z.array(z.string()),
  output_format_hint: z.string(),
});

const BatchWatchlistOutputSchema = z.object({
  total_requested: z.number(),
  succeeded: z.number(),
  failed_or_ambiguous: z.number(),
  lights_summary: z.object({
    green: z.number(),
    yellow: z.number(),
    red: z.number(),
    insufficient_data: z.number(),
  }),
  notable_alerts: z.array(z.string()),
  items: z.array(
    z.object({
      input_symbol: z.string(),
      stock_code: z.string(),
      market: MarketEnum.nullable(),
      asset_type: z.enum(["equity", "etf", "unknown"]),
      role_note: z.string().nullable(),
      status: z.enum(["ok", "ambiguous", "not_found"]),
      company_name: z.string().nullable(),
      currency: z.string().nullable(),
      current_price: z.number().nullable(),
      change_pct: z.number().nullable(),
      latest_trading_date: z.string().nullable(),
      valuation_and_revenue: z
        .object({
          pe: z.number().nullable(),
          forward_pe: z.number().nullable(),
          pb: z.number().nullable(),
          dividend_yield_pct: z.number().nullable(),
          beta: z.number().nullable(),
          revenue_yoy_pct: z.number().nullable(),
          cum_revenue_yoy_pct: z.number().nullable(),
          fcf_margin_pct: z.number().nullable(),
          debt_to_asset_ratio_pct: z.number().nullable(),
        })
        .nullable(),
      consensus_and_events: z
        .object({
          recommendation_key: z.string().nullable(),
          analyst_count: z.number().nullable(),
          target_mean: z.number().nullable(),
          upside_to_mean_pct: z.number().nullable(),
          next_earnings_date: z.string().nullable(),
          days_to_earnings: z.number().nullable(),
          is_earnings_imminent: z.boolean(),
          market_state: z.string().nullable(),
          extended_hours_price: z.number().nullable(),
          extended_hours_change_pct: z.number().nullable(),
          eps_beat_4q: z.number().nullable(),
          eps_revisions_30d: z.string().nullable(),
        })
        .nullable(),
      etf_digest: z
        .object({
          category: z.string().nullable(),
          expense_ratio_pct: z.number().nullable(),
          top_3_holdings: z.array(
            z.object({
              symbol: z.string(),
              weight_pct: z.number(),
            }),
          ),
          estimated_nav: z.number().nullable(),
          premium_discount_pct: z.number().nullable(),
          daily_unit_change: z.number().nullable(),
          dca_rank: z.number().nullable(),
        })
        .nullable(),
      tw_institutional_digest: z
        .object({
          days_available: z.number(),
          sum_5d_foreign_shares: z.number().nullable(),
          sum_5d_trust_shares: z.number().nullable(),
          total_streak_days: z.number(),
          flow_signal: z.string(),
          margin_utilization_pct: z.number().nullable(),
          short_to_margin_ratio_pct: z.number().nullable(),
          realtime_time_taipei: z.string().nullable(),
          bid_ask_spread_pct: z.number().nullable(),
        })
        .nullable(),
      technical_digest: z
        .object({
          daily_trend: z.string(),
          weekly_trend: z.string(),
          resonance: z.string(),
          rsi: z.number().nullable(),
          rsi_signal: z.string(),
          macd_signal: z.union([z.string(), z.array(z.string())]),
          kdj_j: z.number().nullable(),
          kdj_signal: z.union([z.string(), z.array(z.string())]),
          bias_20: z.number().nullable(),
          atr: z.number().nullable(),
          atr_pct: z.number().nullable(),
          volume_ratio: z.number().nullable(),
          volume_signal: z.string().nullable(),
          nearest_support: z.number().nullable(),
          nearest_resistance: z.number().nullable(),
          has_unfilled_gaps: z.boolean(),
        })
        .nullable(),
      risk_digest: z
        .object({
          total_score: z.number(),
          neutral_filled_score: z.number(),
          observed_score: z.number().nullable(),
          risk_level: z.enum(["低風險", "中風險", "高風險", "資料不足"]),
          light: z.enum(["🟢", "🟡", "🔴", "⚪"]),
          data_coverage_pct: z.number(),
          score_confidence: z.enum(["高", "中", "低（資料不足）"]),
          veto_triggered: z.boolean(),
          summary_line: z.string(),
        })
        .nullable(),
      holding_check: z
        .object({
          cost_price: z.number(),
          unrealized_pnl_pct: z.number().nullable(),
          holding_status: z.enum(["續抱", "減碼觀察", "觸發重評", "未獲取"]),
          trigger_notes: z.array(z.string()),
        })
        .nullable(),
      key_flags: z.array(z.string()),
      error_note: z.string().nullable(),
    }),
  ),
  data_sources: z.array(z.string()),
  disclaimer: z.string(),
  fetch_time_utc: z.string(),
});

const PortfolioMetricsSchema = z.object({
  annualized_return_pct: z.number(),
  annualized_volatility_pct: z.number(),
  sharpe_ratio: z.number(),
  sortino_ratio: z.number(),
  max_drawdown_pct: z.number(),
  var_95_daily_pct: z.number(),
  cvar_95_daily_pct: z.number(),
  effective_n_assets: z.number(),
});

const PortfolioAnalysisOutputSchema = z.object({
  status: z.enum(["ok", "error"]),
  error_note: z.string().nullable(),
  fx_context: z
    .object({
      base_currency: z.string(),
      rates_to_base: z.record(z.string(), z.number()),
      note: z.string(),
    })
    .nullable(),
  window: z.object({
    range: z.string(),
    aligned_trading_days: z.number(),
    start_date: z.string().nullable(),
    end_date: z.string().nullable(),
    alignment_method: z.enum(["intersection", "forward_fill"]),
    risk_free_rate_pct: z.number(),
  }),
  current_portfolio: z
    .object({
      weight_basis: z.enum(["current_value", "shares_x_price", "target_weights", "equal_weight"]),
      total_current_value: z.number().nullable(),
      metrics: PortfolioMetricsSchema,
    })
    .nullable(),
  optimized_models: z
    .object({
      hrp: z.object({
        weights_pct: z.record(z.string(), z.number()),
        cluster_order: z.array(z.string()),
        metrics: PortfolioMetricsSchema,
      }),
      erc: z.object({
        weights_pct: z.record(z.string(), z.number()),
        metrics: PortfolioMetricsSchema,
      }),
      inverse_volatility: z.object({
        weights_pct: z.record(z.string(), z.number()),
        metrics: PortfolioMetricsSchema,
      }),
    })
    .nullable(),
  correlation: z
    .object({
      matrix: z.record(z.string(), z.record(z.string(), z.number())),
      high_correlation_pairs: z.array(
        z.object({ pair: z.string(), correlation: z.number(), warning: z.string() }),
      ),
      low_correlation_hedges: z.array(
        z.object({ pair: z.string(), correlation: z.number(), note: z.string() }),
      ),
    })
    .nullable(),
  assets: z.array(
    z.object({
      symbol: z.string(),
      market: MarketEnum,
      currency: z.string().nullable(),
      role_note: z.string().nullable(),
      latest_price: z.number(),
      latest_price_base: z.number().nullable(),
      annualized_return_pct: z.number(),
      annualized_volatility_pct: z.number(),
      current_weight_pct: z.number(),
      target_weight_pct: z.number().nullable(),
      drift_pct: z.number().nullable(),
      risk_contribution_pct: z.number(),
      hrp_weight_pct: z.number(),
      erc_weight_pct: z.number(),
      inverse_vol_weight_pct: z.number(),
    }),
  ),
  rebalancing_plan: z
    .object({
      mode: z.enum(["buy_only_dca", "full_rebalance"]),
      target_source: z.string(),
      new_cash_to_invest: z.number(),
      projected_total_value: z.number().nullable(),
      max_abs_drift_before_pct: z.number(),
      max_abs_drift_after_pct: z.number(),
      actions: z.array(
        z.object({
          symbol: z.string(),
          action: z.enum(["買入", "賣出", "維持"]),
          current_weight_pct: z.number(),
          target_weight_pct: z.number(),
          projected_weight_pct: z.number(),
          amount_delta: z.number(),
          estimated_shares: z.number().nullable(),
          note: z.string(),
        }),
      ),
    })
    .nullable(),
  warnings: z.array(z.string()),
  data_sources: z.array(z.string()),
  disclaimer: z.string(),
  fetch_time_utc: z.string(),
});

export interface ServerRuntimeOptions {
  finmindToken?: string;
}

/**
 * Factory creating a fresh stateless McpServer instance per Streamable HTTP request.
 */
export function createInvestCommitteeServer(options: ServerRuntimeOptions = {}): McpServer {
  const server = new McpServer(
    {
      name: SERVER_INFO.name,
      title: SERVER_INFO.title,
      version: SERVER_INFO.version,
      description: SERVER_INFO.description,
      websiteUrl: SERVER_INFO.websiteUrl,
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  // 1. get_stock_snapshot
  server.registerTool(
    "get_stock_snapshot",
    {
      title: "Stock Snapshot & Market Routing",
      description:
        "路由台/美/港/A股並抓即時報價/五檔價差/繁中新聞、台股財報/配息/融資券/法人，及美股SEC財報/內部人/合規。",
      inputSchema: z.object({
        symbol: z.string().min(1).describe("股票代碼或常見簡稱（如 2330、台積電、6488.TWO、NVDA、0700.HK）"),
        market: MarketEnum.optional().describe("可選市場提示（TW/US/HK/CN），用於排除撞號"),
        range: RangeEnum.optional().describe("歷史日K區間，預設 1y"),
      }),
      outputSchema: SnapshotOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    withToolTelemetry("get_stock_snapshot", async ({ symbol, market, range }) => {
      const { snapshot } = await fetchStockSnapshot(symbol, market, range ?? "1y", {
        finmindToken: options.finmindToken,
      });
      return toToolResult(snapshot as unknown as Record<string, unknown>);
    }),
  );

  // 2. batch_watchlist_check
  server.registerTool(
    "batch_watchlist_check",
    {
      title: "Batch Watchlist Health Check",
      description:
        "單次並行健檢最多 15 檔台/美/港/A股自選股：一次回傳行情、法人/SEC財報與內部人、技術摘要、風險燈號與持倉重評狀態。",
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              symbol: z.string().min(1).describe("股票代碼或簡稱（如 0050、2881、6488.TWO、SCHG、BRK.B、PLTR）"),
              market: MarketEnum.optional(),
              asset_type: z.enum(["equity", "etf"]).optional().describe("可選覆蓋標的類型，省略自動識別"),
              is_financial_sector: z.boolean().optional().describe("金控/金融股設為 true 避免負債率扣分"),
              cost_price: z.number().positive().optional().describe("持倉成本價（可選，填寫即計算損益與重評狀態）"),
              shares: z.number().positive().optional(),
              role_note: z.string().optional().describe("策略角色備註（如 定投55%、獨立監控）"),
            }),
          )
          .min(1)
          .max(15)
          .describe("自選股清單（1-15 檔）"),
        range: z.enum(["3mo", "6mo", "1y"]).optional().describe("日K計算區間，預設 6mo"),
      }),
      outputSchema: BatchWatchlistOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    withToolTelemetry("batch_watchlist_check", async ({ items, range }) => {
      const result = await runBatchWatchlistCheck(items, range ?? "6mo", {
        finmindToken: options.finmindToken,
      });
      return toToolResult(result as unknown as Record<string, unknown>);
    }),
  );

  // 3. analyze_portfolio_allocation
  server.registerTool(
    "analyze_portfolio_allocation",
    {
      title: "Portfolio Allocation, HRP & Rebalancing",
      description:
        "計算跨幣別投資組合相關係數矩陣、夏普值/最大回撤/風險貢獻、HRP階層風險平價與自動換匯只買不賣定投再平衡。",
      inputSchema: z.object({
        assets: z
          .array(
            z.object({
              symbol: z.string().min(1).describe("股票或ETF代碼（如 SCHG、BRK.B、IAUM、0050、2881）"),
              market: MarketEnum.optional(),
              currency: z
                .enum(["TWD", "USD", "HKD", "CNY"])
                .optional()
                .describe("可選標註 current_value 的原幣別（省略時視為 base_currency；填 shares 則自動依市場幣別換算）"),
              current_value: z.number().nonnegative().optional().describe("目前持有市值（依 base_currency 或 asset.currency）"),
              shares: z.number().nonnegative().optional().describe("持股股數（跨台美股自動以即時 USD/TWD 匯率換算）"),
              target_weight_pct: z.number().min(0).max(100).optional().describe("目標配置權重 %（如 55、35、10）"),
              role_note: z.string().optional(),
            }),
          )
          .min(2)
          .max(15)
          .describe("組合標的清單（2-15 檔）"),
        base_currency: z
          .enum(["TWD", "USD"])
          .optional()
          .describe("跨幣別組合基準幣別（TWD 或 USD）；台美混排省略時預設 TWD"),
        range: z.enum(["6mo", "1y", "2y"]).optional().describe("歷史報酬計算區間，預設 1y"),
        risk_free_rate_pct: z.number().min(0).max(20).optional().describe("年化無風險利率 %，預設 4.0"),
        new_cash_to_invest: z
          .number()
          .nonnegative()
          .optional()
          .describe("本期新投入定投資金（以 base_currency 計），填入即計算只買不賣再平衡買入分配"),
        rebalance_mode: z
          .enum(["buy_only_dca", "full_rebalance"])
          .optional()
          .describe("再平衡模式：有新資金預設 buy_only_dca（只買不賣），否則 full_rebalance"),
        optimization_target: z
          .enum(["target_weights", "hrp", "erc", "inverse_volatility"])
          .optional()
          .describe("再平衡目標基準：有設 target_weight_pct 預設 target_weights，否則 hrp"),
        drift_threshold_pct: z.number().positive().max(50).optional().describe("偏離觸發門檻 %，預設 3.0"),
      }),
      outputSchema: PortfolioAnalysisOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    withToolTelemetry("analyze_portfolio_allocation", async (args) => {
      const result = await analyzePortfolioAllocation(args);
      return toToolResult(result as unknown as Record<string, unknown>);
    }),
  );

  // 4. calculate_technical_indicators
  server.registerTool(
    "calculate_technical_indicators",
    {
      title: "Technical Indicators Engine",
      description:
        "實算 MA/MACD/RSI/BOLL/KDJ/ATR/乖離率/支撐壓力/缺口/週線共振與5日振幅；可傳 symbol 自動抓日K或自訂 historical。",
      inputSchema: z.object({
        symbol: z.string().min(1).describe("股票代碼（如 2330、NVDA）"),
        market: MarketEnum.optional().describe("可選市場（TW/US/HK/CN）"),
        range: RangeEnum.optional().describe("自動抓取日K區間，預設 1y（長線建議 2y）"),
        current_price: z.number().positive().optional().describe("可選覆蓋現價；省略時取最後收盤價"),
        historical: z
          .array(OhlcvBarSchema)
          .min(1)
          .optional()
          .describe("可選自訂 OHLCV 日線陣列；省略時由 Worker 自動抓取"),
      }),
      outputSchema: IndicatorsOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    withToolTelemetry(
      "calculate_technical_indicators",
      async ({ symbol, market, range, current_price, historical }) => {
        if (historical && historical.length > 0) {
          const result = performTechnicalAnalysis({
            stock_code: symbol,
            market: market ?? "",
            current_price,
            data_source: "caller-provided historical OHLCV",
            historical,
          });
          return toToolResult(result as unknown as Record<string, unknown>);
        }

        const routed = routeSymbol(symbol, market);
        if (routed.status === "ambiguous" || !routed.market) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: routed.reason }],
          };
        }

        const yahoo = await fetchYahooHistory(routed.yahooCandidates, range ?? "1y");
        if (!yahoo.data) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `無法取得 ${symbol} 歷史 K 線：${yahoo.errors.join("; ")}`,
              },
            ],
          };
        }

        const result = performTechnicalAnalysis({
          stock_code: routed.normalizedCode,
          market: routed.market,
          current_price: current_price ?? yahoo.data.current_price ?? undefined,
          data_source: yahoo.data.data_source,
          fetch_time: yahoo.data.latest_date ?? undefined,
          historical: yahoo.data.historical,
        });
        return toToolResult(result as unknown as Record<string, unknown>);
      },
    ),
  );

  // 5. evaluate_fundamentals
  server.registerTool(
    "evaluate_fundamentals",
    {
      title: "Fundamental & Growth Quality Evaluator",
      description:
        "依投資委員會階段2口徑計算5年營收/淨利CAGR、成長韌性、獲利品質、研發強度與估值分位並輸出三行小結。",
      inputSchema: z.object({
        stock_code: z.string().min(1),
        annual_revenues: z.array(z.number()).optional().describe("由舊到新年度營收陣列（建議5年）"),
        annual_net_incomes: z.array(z.number()).optional().describe("由舊到新年度歸母淨利陣列"),
        quarterly_gross_margins_pct: z.array(z.number()).optional().describe("由舊到新近4-8季毛利率(%)"),
        operating_cash_flow: z.number().optional().describe("最近年度營業活動現金流淨額"),
        latest_net_income: z.number().optional().describe("最近年度歸母淨利"),
        rd_expense: z.number().optional().describe("最近年度研發費用"),
        latest_revenue: z.number().optional().describe("最近年度營收"),
        is_tech_stock: z.boolean().optional(),
        pe: z.number().optional(),
        pe_5y_percentile: z.number().min(0).max(100).optional().describe("現值PE在近5年分位(0-100)"),
        peer_median_pe: z.number().optional(),
        expected_eps_growth_pct: z.number().optional(),
        latest_monthly_revenue_yoy_pct: z.number().optional(),
        recent_3m_revenue_yoy_pct: z.number().optional(),
      }),
      outputSchema: FundamentalOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolTelemetry("evaluate_fundamentals", async (args) => {
      const result = evaluateFundamentals(args);
      return toToolResult(result as unknown as Record<string, unknown>);
    }),
  );

  // 6. evaluate_risk_radar
  server.registerTool(
    "evaluate_risk_radar",
    {
      title: "4-Dimension Risk Radar",
      description:
        "執行階段5風險評分（支援個股與ETF模式、合規一票否決、資料覆蓋率與低覆蓋⚪防誤判）。",
      inputSchema: z.object({
        stock_code: z.string().min(1),
        asset_type: z
          .enum(["equity", "etf"])
          .optional()
          .describe("標的類型：equity（個股，預設）或 etf（ETF不套用公司負債率/CCC/大股東減持扣分）"),
        focus_dimension: z.enum(["financial", "operation", "trading", "compliance"]).optional(),
        is_financial_sector: z.boolean().optional().describe("銀行/保險/證券設為 true 以跳過負債率扣分"),
        debt_to_asset_ratio_pct: z.number().optional(),
        net_income_cash_ratio: z.number().optional(),
        revenue_yoy_pct: z.number().optional(),
        operation_model: z.enum(["deferred_revenue", "non_deferred"]).optional(),
        deferred_revenue_ratio_pct: z.number().optional(),
        fcf_margin_pct: z.number().optional(),
        operating_margin_pct: z.number().optional(),
        cash_conversion_cycle_days: z.number().optional(),
        ccc_worsening: z.boolean().optional(),
        major_shareholder_continuous_selling: z.boolean().optional(),
        block_trade_discount_pct: z.number().optional(),
        single_day_change_pct: z.number().optional().describe("單日漲跌幅(%)，下跌為負值如 -6.5"),
        abnormal_move_trigger: z.enum(["none", "limit_down", "limit_up", "us_10pct_move"]).optional(),
        tw_board_pledged_ratio_pct: z.number().optional().describe("台股董監質押比(%)"),
        has_investigation_or_disposal_or_delisting: z
          .boolean()
          .optional()
          .describe("近12月立案/處置股/下市審查（true觸發一票否決）"),
      }),
      outputSchema: RiskRadarOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolTelemetry("evaluate_risk_radar", async (args) => {
      const result = evaluateRiskRadar(args);
      return toToolResult(result as unknown as Record<string, unknown>);
    }),
  );

  // 7. generate_action_plan
  server.registerTool(
    "generate_action_plan",
    {
      title: "Committee Action Plan Calculator",
      description:
        "依階段6確定性公式計算建議部位上限、張數/股數、進場區間、2×ATR停損位、雙目標價與重評觸發條件。",
      inputSchema: z.object({
        stock_code: z.string().min(1),
        market: MarketEnum,
        current_price: z.number().positive(),
        risk_score: z.number().min(0).max(100),
        compliance_veto: z.boolean().optional(),
        max_single_position_pct: z.number().positive().max(100).optional().describe("單一部位上限%，預設 10"),
        risk_tolerance: z.enum(["low", "medium", "high"]).optional().describe("風險承受度，預設 medium"),
        total_capital: z.number().positive().optional().describe("總投資資金（當地幣別），填寫即換算金額與張數/股數"),
        horizon: z.enum(["short", "swing", "long"]).optional().describe("週期：short/swing/long，預設 swing"),
        nearest_strong_support: z.number().positive().optional(),
        nearest_strong_resistance: z.number().positive().optional(),
        atr: z.number().nonnegative().optional().describe("ATR 絕對值（取自 calculate_technical_indicators）"),
        consensus_target_median: z.number().positive().optional(),
      }),
      outputSchema: ActionPlanOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolTelemetry("generate_action_plan", async (args) => {
      const result = generateActionPlan(args);
      return toToolResult(result as unknown as Record<string, unknown>);
    }),
  );

  // 8. analyze_tw_daytrading
  server.registerTool(
    "analyze_tw_daytrading",
    {
      title: "Taiwan Stock Day-Trading Analyzer",
      description:
        "台股專屬當沖評估：核對當沖適性Gate、計算技術決戰帶與 ≤0.5×ATR 日內停損；Gate未過時強制封鎖劇本。",
      inputSchema: z.object({
        symbol: z.string().min(1).describe("台股代碼或名稱（如 2330、6239、力成）"),
        total_capital_twd: z.number().positive().optional(),
        max_single_position_pct: z.number().positive().max(100).optional(),
        existing_holding_value_twd: z.number().nonnegative().optional().describe("既有留倉市值(NTD)，用於檢查集中度"),
        historical: z.array(OhlcvBarSchema).min(6).optional().describe("可選自訂日K；省略時自動抓近6個月"),
        gate_override: z
          .object({
            is_eligible_day_trading: z.boolean().nullable(),
            is_suspended_day_trading: z.boolean().nullable(),
            is_disposal_stock: z.boolean().nullable(),
            is_notice_stock: z.boolean().nullable(),
            source_note: z.string().optional(),
          })
          .optional()
          .describe("可選手動覆寫當沖 Gate 狀態（測試或外部資料用）"),
      }),
      outputSchema: DayTradingOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    withToolTelemetry(
      "analyze_tw_daytrading",
      async ({
        symbol,
        total_capital_twd,
        max_single_position_pct,
        existing_holding_value_twd,
        historical,
        gate_override,
      }) => {
        const routed = routeSymbol(symbol, "TW");
        if (routed.status === "ambiguous" || routed.market !== "TW") {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: "當沖模式僅限台股標的，請提供有效台股代碼（如 2330、6239）。",
              },
            ],
          };
        }

        let bars = historical;
        let currentPrice: number | undefined;
        let dataSource = "caller-provided historical OHLCV";
        let latestDate: string | undefined;
        let turnoverTwd: number | null = null;
        let marketKind: "tse" | "otc" | "auto" = "auto";

        if (!bars) {
          const yahoo = await fetchYahooHistory(routed.yahooCandidates, "6mo");
          if (!yahoo.data) {
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: `無法取得台股 ${routed.normalizedCode} 日K資料：${yahoo.errors.join("; ")}`,
                },
              ],
            };
          }
          bars = yahoo.data.historical;
          currentPrice = yahoo.data.current_price ?? undefined;
          dataSource = yahoo.data.data_source;
          latestDate = yahoo.data.latest_date ?? undefined;
          turnoverTwd = yahoo.data.latest_turnover_estimate;
          marketKind = yahoo.data.yahoo_symbol.endsWith(".TWO") ? "otc" : "tse";
        }

        const cleanCode = routed.normalizedCode.replace(/\.(TW|TWO)$/i, "").trim();
        const shouldFetchLiveMis = !historical || !gate_override;

        const [gate, misMap] = await Promise.all([
          gate_override
            ? Promise.resolve({
                ...gate_override,
                source_note: gate_override.source_note ?? "caller-provided gate status",
              })
            : fetchTwseExtras(routed.normalizedCode).then((e) => e.gate),
          shouldFetchLiveMis
            ? fetchTwMisRealtimeQuotes([{ code: cleanCode, marketKind }]).catch(() => new Map())
            : Promise.resolve(new Map()),
        ]);

        const realtimeQuote = misMap.get(cleanCode) ?? null;
        if (
          !historical &&
          realtimeQuote &&
          realtimeQuote.price != null &&
          (realtimeQuote.date ?? "") >= (latestDate ?? "")
        ) {
          currentPrice = realtimeQuote.price;
          latestDate = realtimeQuote.date ?? latestDate;
        }

        const indicators = performTechnicalAnalysis({
          stock_code: routed.normalizedCode,
          market: "TW",
          current_price: currentPrice,
          data_source: dataSource,
          fetch_time: latestDate,
          historical: bars,
        });

        const result = analyzeTwDayTrading({
          stock_code: routed.normalizedCode,
          indicators,
          gate,
          realtime_quote: realtimeQuote,
          daily_turnover_twd: turnoverTwd,
          total_capital_twd,
          max_single_position_pct,
          existing_holding_value_twd,
        });

        return toToolResult(result as unknown as Record<string, unknown>);
      },
    ),
  );

  // 9. get_committee_guide
  server.registerTool(
    "get_committee_guide",
    {
      title: "Investment Committee Methodology Guide",
      description:
        "按需查詢投資委員會紅線黑名單、六階段口徑、台股當沖規則或報告標準結構，避免佔用初始 Context。",
      inputSchema: z.object({
        topic: z.enum([
          "workflow",
          "red_lines",
          "fundamental",
          "consensus",
          "technical",
          "risk",
          "action",
          "daytrading",
          "report_template",
        ]),
      }),
      outputSchema: GuideOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    withToolTelemetry("get_committee_guide", async ({ topic }) => {
      const result = getCommitteeGuide(topic);
      return toToolResult(result as unknown as Record<string, unknown>);
    }),
  );

  // 10. get_tw_market_context
  server.registerTool(
    "get_tw_market_context",
    {
      title: "Taiwan Market Context & FX",
      description:
        "取得台股大盤風控總覽：加權指數、外資台指期淨未平倉、選擇權 Put/Call 比、台股開休市日曆與即時 USD/TWD 匯率。",
      inputSchema: z.object({}),
      outputSchema: z.object({
        as_of_taipei_date: z.string(),
        market_calendar: z.object({
          is_weekend_or_holiday_today: z.boolean(),
          today_note: z.string(),
          upcoming_holidays_14d: z.array(
            z.object({
              date: z.string(),
              name: z.string(),
              weekday: z.string(),
            }),
          ),
        }),
        taiex: z.object({
          date: z.string().nullable(),
          close: z.number().nullable(),
          change_pct: z.number().nullable(),
          fifty_two_week_high: z.number().nullable(),
          fifty_two_week_low: z.number().nullable(),
        }),
        usd_twd_fx: z.object({
          date: z.string().nullable(),
          rate: z.number().nullable(),
          change_pct_1d: z.number().nullable(),
          change_pct_5d: z.number().nullable(),
          note: z.string(),
        }),
        taifex_derivatives: z.object({
          date: z.string().nullable(),
          tx_foreign_net_oi_contracts: z.number().nullable(),
          tx_foreign_daily_change_contracts: z.number().nullable(),
          tx_trust_net_oi_contracts: z.number().nullable(),
          tx_dealer_net_oi_contracts: z.number().nullable(),
          options_put_call_oi_ratio_pct: z.number().nullable(),
          options_put_call_volume_ratio_pct: z.number().nullable(),
          derivatives_sentiment: z.string(),
        }),
        regime_summary: z.string(),
        data_sources: z.array(z.string()),
        disclaimer: z.string(),
        fetch_time_utc: z.string(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    withToolTelemetry("get_tw_market_context", async () => {
      const result = await fetchTwMarketContext();
      return toToolResult(result as unknown as Record<string, unknown>);
    }),
  );

  // 11. get_superinvestor_13f
  const Holding13fRowSchema = z.object({
    issuer: z.string(),
    cusip: z.string(),
    put_call: z.enum(["PUT", "CALL"]).nullable(),
    value_usd: z.number(),
    shares: z.number(),
    weight_pct: z.number(),
    qoq_action: z.enum(["新進", "加碼", "減碼", "維持", "未比較"]),
    qoq_shares_change_pct: z.number().nullable(),
    prev_shares: z.number().nullable(),
  });

  server.registerTool(
    "get_superinvestor_13f",
    {
      title: "Superinvestor SEC 13F-HR Tracker",
      description:
        "查詢巴菲特(Berkshire)、Bill Ackman、李錄、橋水等超級投資人或任意 SEC CIK 最新 13F-HR 重倉與季變動（新進/加碼/減碼/清倉）。",
      inputSchema: z.object({
        investor: z
          .string()
          .optional()
          .describe("機構或經理人中英文名（如 巴菲特、berkshire、ackman、李錄、list）或 10 位數 SEC CIK"),
        top_n: z.number().int().min(1).max(30).optional().describe("回傳前 N 大持倉，預設 15"),
        issuer_filter: z
          .string()
          .optional()
          .describe("可選：篩選特定公司名稱或 CUSIP（如 APPLE、OCCIDENTAL）"),
      }),
      outputSchema: z.object({
        status: z.enum(["ok", "directory", "not_found", "error"]),
        investor: z
          .object({
            cik: z.string(),
            fund_name: z.string(),
            manager: z.string().nullable(),
            style: z.string().nullable(),
          })
          .nullable(),
        latest_report_date: z.string().nullable(),
        latest_filing_date: z.string().nullable(),
        previous_report_date: z.string().nullable(),
        total_value_usd: z.number().nullable(),
        total_positions_count: z.number(),
        top_holdings: z.array(Holding13fRowSchema),
        notable_new_or_added: z.array(Holding13fRowSchema),
        notable_trimmed: z.array(Holding13fRowSchema),
        exited_positions: z.array(
          z.object({
            issuer: z.string(),
            cusip: z.string(),
            put_call: z.enum(["PUT", "CALL"]).nullable(),
            prev_value_usd: z.number(),
            prev_shares: z.number(),
          }),
        ),
        curated_directory: z.array(
          z.object({
            key: z.string(),
            cik: z.string(),
            fund_name: z.string(),
            manager: z.string(),
            style: z.string(),
          }),
        ),
        edgar_filing_url: z.string().nullable(),
        note: z.string().nullable(),
        data_sources: z.array(z.string()),
        disclaimer: z.string(),
        fetch_time_utc: z.string(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    withToolTelemetry("get_superinvestor_13f", async ({ investor, top_n, issuer_filter }) => {
      const result = await fetchSuperinvestor13f({ investor, top_n, issuer_filter });
      return toToolResult(result as unknown as Record<string, unknown>);
    }),
  );

  // ---------- Curated MCP Prompts ----------
  server.registerPrompt(
    "deep_dive_stock",
    {
      title: "單股深度投資委員會報告",
      description: "啟動完整六階段個股研究（快照→基本面→技術指標→風險雷達→Bull/Bear對辯→行動計畫）。",
      argsSchema: z.object({
        symbol: z.string().describe("股票代碼或名稱（如 2330、NVDA、6488.TWO）"),
        horizon: z.enum(["short", "swing", "long"]).optional().describe("投資週期（預設 swing）"),
      }),
    },
    ({ symbol, horizon }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `請以繁體中文針對「${symbol}」（投資週期：${horizon ?? "swing"}）召開完整六階段投資委員會研究：
1. 先呼叫 get_stock_snapshot 與 calculate_technical_indicators 取得公開行情、財報、法人／內部人與實算技術指標。
2. 依取得之真實數據呼叫 evaluate_fundamentals、evaluate_risk_radar（注意 ETF 或金融股參數）與 generate_action_plan。
3. 嚴格遵守紅線：所有數字須有來源、缺項標「未獲取」不編造，列出 Bull vs Bear 各 3 條具數據論點，並附上資料來源與免責聲明。`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "watchlist_health_check",
    {
      title: "自選股批次健檢",
      description: "使用 batch_watchlist_check 單次並行健檢多檔台美股自選清單，輸出燈號總表與警訊。",
      argsSchema: z.object({
        symbols_csv: z.string().describe("以逗號分隔的標的清單（如 0050,2881,2890,SCHG,BRK.B,IAUM,PLTR）"),
      }),
    },
    ({ symbols_csv }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `請對以下自選股清單執行一次 batch_watchlist_check：${symbols_csv}。
請依回傳結果整理繁體中文燈號總表（收盤、風險燈號與覆蓋率、RSI／多空共振、台股法人連續動向或美股 SEC 財報與內部人重點），標示需優先留意的標的並附資料來源與免責聲明。`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "portfolio_rebalance_plan",
    {
      title: "投資組合配置與定投再平衡",
      description: "使用 analyze_portfolio_allocation 分析相關性矩陣、HRP 權重與只買不賣定投再平衡。",
      argsSchema: z.object({
        holdings_summary: z.string().describe("現有持股與目標權重描述（如 SCHG 6200目標55%, BRK.B 3000目標35%, IAUM 800目標10%）"),
        new_cash: z.string().optional().describe("本期新投入定投資金（可選，如 1000）"),
      }),
    },
    ({ holdings_summary, new_cash }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `請解析以下持股配置並呼叫 analyze_portfolio_allocation：
持股資訊：${holdings_summary}
本期新投入資金：${new_cash ?? "未指定（請評估目前權重偏離與 HRP/ERC 建議）"}
請輸出相關係數集中度診斷、夏普值／最大回撤／風險貢獻對照，以及具體再平衡行動表（有新資金時優先採「只買不賣」模式）。`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "tw_daytrade_playbook",
    {
      title: "台股當沖劇本評估",
      description: "針對台股標的執行當沖適性 Gate、決戰帶與 ≤0.5×ATR 日內停損劇本。",
      argsSchema: z.object({
        symbol: z.string().describe("台股代碼或名稱（如 6239、2330、力成）"),
      }),
    },
    ({ symbol }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `請針對台股「${symbol}」呼叫 analyze_tw_daytrading（並可視需要搭配 get_stock_snapshot 看近 5 日三大法人）。
若當沖適性 Gate 未通過（處置股或不可當沖），嚴禁生成進出場劇本；若通過，請輸出決戰帶、≤0.5×ATR 日內停損、多空雙劇本，並必附日K-based 能力邊界聲明與當沖警語。`,
          },
        },
      ],
    }),
  );

  return server;
}
