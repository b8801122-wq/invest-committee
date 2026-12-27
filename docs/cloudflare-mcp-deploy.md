# Cloudflare Workers 遠端 MCP Server 部署與驗證指南（v1.7.0）

本專案已整合為可部署於 **Cloudflare Workers** 的遠端 MCP Server，採用標準 **Streamable HTTP** 傳輸協定，對外暴露單一端點：

```text
https://invest-committee.<account>.workers.dev/mcp
```

預設不啟用驗證，方便直接掛載至 Gemini 自訂連接器與 MCP Inspector；若需要保護公開端點，只要設定 `MCP_API_KEY` Worker Secret 即自動切換為 Bearer Token 驗證。

---

## 1. 提供的 MCP Tools（11 個核心工具）與 Prompts（4 組）

所有工具皆具備精簡描述、完整 Zod `inputSchema` 與 `outputSchema`，並同時回傳 `structuredContent` 與純文字 JSON：

| 工具名稱 | 功能說明 |
|---|---|
| `get_stock_snapshot` | 自動市場路由（台/美/港/A股、支援中文全名與 `AAPL:NASDAQ`/`2330:TPE` 格式），並抓取 **TWSE MIS 零延遲即時報價＋五檔價差**、**Google News 繁中新聞 RSS**、TWSE/TPEx 治理/融資券/金控季報/MIS ETF 淨值折溢價、FinMind 5年 PE 分位/配息/財報、Yahoo v10 盤前後/共識/盈餘驚喜，與美股 SEC EDGAR 10-K/Form 4 實質買賣/13D-13G/8-K |
| `batch_watchlist_check` | 單次並行健檢最多 15 檔台/美/港/A股自選股（共用邊緣快取＋單次 MIS 批次報價＋50 subrequest 預算護欄），一次回傳即時價、五檔價差、法人/SEC 財報與內部人、技術摘要、風險燈號與持倉重評狀態 |
| `get_tw_market_context` | 台股大盤風控總覽：TWSE MIS 零延遲加權指數、外資台指期淨未平倉、選擇權 Put/Call 比、TWSE 開休市日曆與即時 USD/TWD 匯率 |
| `get_superinvestor_13f` | 查詢超級投資人（巴菲特 Berkshire、Bill Ackman、李錄、Seth Klarman、橋水等）最新 SEC 13F-HR 重倉與季變動 |
| `analyze_portfolio_allocation` | 跨幣別組合量化配置與再平衡（支援 `base_currency: "TWD" \| "USD"` 自動 `USD/TWD` 換匯）：相關係數矩陣、夏普值/Sortino/最大回撤/95% VaR & CVaR、風險貢獻度、HRP / ERC / 反波動率最佳化與「只買不賣」定投再平衡 |
| `calculate_technical_indicators` | 完整移植 `scripts/indicators.py`，實算 MA/EMA/MACD/RSI/BOLL/KDJ/ATR/多週期乖離率/支撐壓力/缺口/週線共振/5日振幅（自動還原權息與修復異常尖刺） |
| `evaluate_fundamentals` | 階段 2：5 年營收/淨利 CAGR、成長韌性判定、毛利率趨勢、淨利現金含量、研發強度、估值分位與標準三行小結 |
| `evaluate_risk_radar` | 階段 5：四維風險雷達評分（支援個股與 ETF 模式、金融業負債率排除、合規一票否決、資料覆蓋率與低覆蓋 `⚪` 防誤判）與自洽檢核 |
| `generate_action_plan` | 階段 6：建議部位上限 % 與張數/股數換算、進場區間、`max(支撐×0.97, 進場−2×ATR)` 停損位、雙目標價與重評條件 |
| `analyze_tw_daytrading` | 台股當沖專管線：當沖適性 Gate、TWSE MIS 即時高低與五檔價差警示、決戰帶、`≤0.5×ATR` 日內停損、集中度警示（Gate 未過強制封鎖劇本） |
| `get_committee_guide` | 按需查詢紅線黑名單、六階段流程口徑與報告模板（減少初始 Context Window 佔用） |

內建 4 組 MCP Prompts：`deep_dive_stock`、`watchlist_health_check`、`portfolio_rebalance_plan`、`tw_daytrade_playbook`。

---

## 2. 本地啟動與測試

### 2.1 安裝依賴與執行測試

```bash
npm install
npm run typecheck
npm test
```

### 2.2 啟動本地 Cloudflare Worker

```bash
npm run dev
```

啟動後預設監聽 `http://localhost:8787`：
- MCP Streamable HTTP 端點：`http://localhost:8787/mcp`
- 健康檢查端點：`http://localhost:8787/health`

### 2.3 使用 MCP Inspector 連線測試

```bash
npx @modelcontextprotocol/inspector
```

於瀏覽器打開 Inspector 介面後設定：
1. **Transport Type**：選擇 `Streamable HTTP`
2. **URL**：輸入 `http://localhost:8787/mcp`（或部署後的 `https://invest-committee.<account>.workers.dev/mcp`）
3. **Authentication**：未設 `MCP_API_KEY` 時留空；若有設 Secret 則填 `Bearer <你的金鑰>`
4. 點擊 **Connect** → 切換至 **Tools** 分頁點擊 **List Tools**，確認列出 11 個工具並可執行測試。

---

## 3. 部署至 Cloudflare Workers

### 方式 A：本機 Wrangler CLI 部署

```bash
npx wrangler login
npm run deploy
```

### 方式 B：Cloudflare Workers Git 整合（免寫 CI 腳本）

1. 登入 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Import a repository**。
2. 選擇你的 GitHub repository（`invest-committee`）。
3. 設定建置與部署命令：
   - **Build command**：`npm run typecheck && npm test`
   - **Deploy command**：`npx wrangler deploy`
   - **Root directory**：`/`（自動讀取 `wrangler.jsonc`，Worker 名稱為 `invest-committee`）
4. 儲存後每次推送至 `main` 分支即自動部署。

### 方式 C：GitHub Actions 自動部署（已內建）

`.github/workflows/deploy-worker.yml` 會在每次 Push / PR 自動執行 `typecheck`、`vitest`、Python 指標測試與 `wrangler deploy --dry-run`。設定 `CLOUDFLARE_API_TOKEN` 與 `CLOUDFLARE_ACCOUNT_ID` Secret 後即可自動部署。

---

## 4. 部署後 `curl` 連線驗證

```bash
export BASE_URL="https://invest-committee.<your-subdomain>.workers.dev"
```

### 4.1 檢查服務健康狀態

```bash
curl -sS "$BASE_URL/health"
```

### 4.2 檢查 CORS Preflight

```bash
curl -i -X OPTIONS "$BASE_URL/mcp" \
  -H "Origin: https://gemini.google.com" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: content-type, accept, mcp-protocol-version"
```

### 4.3 MCP `initialize` 與 `tools/list`

```bash
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-06-18",
      "capabilities": {},
      "clientInfo": { "name": "curl-check", "version": "1.0.0" }
    }
  }'
```

---

## 5. Gemini 客戶端設定（自訂 MCP 連接器）

- **Server URL**：`https://invest-committee.<account>.workers.dev/mcp`
- **Transport**：Streamable HTTP
- **Authentication**：預設 `None`（若設定 `MCP_API_KEY` 則改填 `Authorization: Bearer <key>`）

---

## 6. 選用進階設定（配額、限流與驗證）

- **可選 Bearer Token 防護（零改碼即開即鎖）**：預設未設時為公開免驗證（`/health` 顯示 `"auth_mode": "none"`）。若想上鎖防止公開網址遭外部濫用，只需設定 Secret：
  ```bash
  npx wrangler secret put MCP_API_KEY
  ```
  設定後 `/health` 自動顯示 `"auth_mode": "bearer"`，未帶正確 `Authorization: Bearer <key>` 的 `/mcp` 請求會回傳 HTTP `401`。刪除該 Secret 即恢復免驗證。
- **FinMind 額度升級（選填）**：匿名使用每小時 300 次，若需提升至免費會員 600 次/hr：
  ```bash
  npx wrangler secret put FINMIND_TOKEN
  ```
- **公開端點限流（已內建）**：預設每 IP 每分鐘 `120` 次請求（可於 `wrangler.jsonc` 調整 `vars.RATE_LIMIT_RPM`，設 `"0"` 關閉）；超過回傳 HTTP `429` 與 `Retry-After` 標頭。
