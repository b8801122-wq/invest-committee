# Cloudflare Workers 遠端 MCP Server 部署與驗證指南

本專案已整合為可部署於 **Cloudflare Workers** 的遠端 MCP Server，採用標準 **Streamable HTTP** 傳輸協定，對外暴露單一端點：

```text
https://<worker-name>.<account>.workers.dev/mcp
```

預設不啟用 Bearer Token 或 OAuth 驗證，方便直接掛載至 Gemini 自訂連接器與 MCP Inspector 測試。

---

## 1. 提供的 MCP Tools（9 個核心工具）

所有工具皆具備精簡描述、完整 Zod `inputSchema` 與 `outputSchema`，並同時回傳 `structuredContent` 與純文字 JSON：

| 工具名稱 | 功能說明 |
|---|---|
| `get_stock_snapshot` | 自動市場路由（台/美/港/A股）並抓取 Yahoo Finance v8、TWSE OpenAPI/T86、**FinMind v4（台股財報三表、5年 PE 分位、5年配息、融資券與上櫃 `.TWO` 退回源）**與美股 SEC EDGAR XBRL 財報 |
| `batch_watchlist_check` | 單次並行健檢最多 15 檔自選股（共用 TWSE/SEC 資料表降低 subrequest），一次回傳行情、法人/SEC 財報、技術摘要、風險燈號與持倉重評狀態 |
| `analyze_portfolio_allocation` | 組合量化配置與再平衡：相關係數矩陣、夏普值/Sortino/最大回撤/95% VaR & CVaR、風險貢獻度、HRP 階層風險平價 / ERC 等風險權重，以及「只買不賣」定投再平衡試算 |
| `calculate_technical_indicators` | 完整移植 `scripts/indicators.py`，實算 MA/EMA/MACD/RSI/BOLL/KDJ/ATR/多週期乖離率/支撐壓力/缺口/週線共振/5日振幅（可傳 `symbol` 自動抓日K或傳入自訂 `historical`） |
| `evaluate_fundamentals` | 階段 2：5 年營收/淨利 CAGR、成長韌性判定、毛利率趨勢、淨利現金含量、研發強度、估值分位與標準三行小結 |
| `evaluate_risk_radar` | 階段 5：四維風險雷達評分（支援個股與 ETF 模式、合規一票否決、資料覆蓋率與低覆蓋 `⚪` 防誤判）與自洽檢核 |
| `generate_action_plan` | 階段 6：建議部位上限 % 與張數/股數換算、進場區間、`max(支撐×0.97, 進場−2×ATR)` 停損位、雙目標價與重評條件 |
| `analyze_tw_daytrading` | 台股當沖專管線：當沖適性 Gate、決戰帶、`≤0.5×ATR` 日內停損、集中度警示（Gate 未過自動封鎖劇本） |
| `get_committee_guide` | 按需查詢紅線黑名單、六階段流程口徑與報告模板（減少初始 Context Window 佔用） |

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

在另一個終端機啟動官方 MCP Inspector：

```bash
npx @modelcontextprotocol/inspector
```

於瀏覽器打開 Inspector 介面後設定：
1. **Transport Type**：選擇 `Streamable HTTP`
2. **URL**：輸入 `http://localhost:8787/mcp`（或部署後的 `https://<worker-name>.<account>.workers.dev/mcp`）
3. **Authentication**：留空（本服務目前免驗證）
4. 點擊 **Connect** → 切換至 **Tools** 分頁點擊 **List Tools**，確認列出 7 個工具並可執行測試（例如呼叫 `get_committee_guide` 傳入 `{"topic": "red_lines"}` 或呼叫 `calculate_technical_indicators` 傳入 `{"symbol": "2330"}`）。

---

## 3. 部署至 Cloudflare Workers

### 方式 A：本機 Wrangler CLI 部署

```bash
npx wrangler login
npm run deploy
```

部署成功後終端會印出你的遠端網址，例如：
`https://invest-committee-mcp.<your-subdomain>.workers.dev`
對應 MCP 端點即為：
`https://invest-committee-mcp.<your-subdomain>.workers.dev/mcp`

### 方式 B：Cloudflare Workers Git 整合（免寫 CI 腳本）

1. 登入 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Import a repository**。
2. 選擇你的 GitHub repository（`invest-committee`）。
3. 設定建置與部署命令：
   - **Build command**：`npm run typecheck && npm test`
   - **Deploy command**：`npx wrangler deploy`
   - **Root directory**：`/`（保持專案根目錄，會自動讀取 `wrangler.jsonc`）
4. 儲存後每次推送至 `main` 分支即自動部署，PR 也會自動產生預覽網址。

### 方式 C：GitHub Actions 自動部署（已內建）

本專案已包含 `.github/workflows/deploy-worker.yml`，會在每次 Push / PR 自動執行 `typecheck`、`vitest`、Python 指標測試與 `wrangler deploy --dry-run`。

若要啟用 `main` 分支自動部署，在 GitHub Repository 的 **Settings → Secrets and variables → Actions** 新增兩個 Secret：
- `CLOUDFLARE_API_TOKEN`（需具備 *Edit Cloudflare Workers* 權限）
- `CLOUDFLARE_ACCOUNT_ID`（Cloudflare Dashboard 右側欄可複製）

---

## 4. 部署後 `curl` 連線驗證

將以下 `MCP_URL` 換成你的實際網址（本機測試可先用 `http://localhost:8787`）：

```bash
export BASE_URL="https://invest-committee-mcp.<your-subdomain>.workers.dev"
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

### 4.3 MCP `initialize` 交握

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

### 4.4 MCP `tools/list` 列出工具與 Schema

```bash
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/list",
    "params": {}
  }'
```

### 4.5 MCP `tools/call` 實測呼叫工具

```bash
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": {
      "name": "generate_action_plan",
      "arguments": {
        "stock_code": "2330",
        "market": "TW",
        "current_price": 1000,
        "risk_score": 78,
        "total_capital": 2000000,
        "nearest_strong_support": 960,
        "nearest_strong_resistance": 1080,
        "atr": 25
      }
    }
  }'
```

---

## 5. Gemini 客戶端設定（自訂 MCP 連接器）

在支援遠端 MCP（Streamable HTTP）的 Gemini 客戶端或代理設定中填入：
- **Server URL**：`https://<worker-name>.<account>.workers.dev/mcp`
- **Transport**：Streamable HTTP
- **Authentication**：None（無驗證）

若使用自訂網域或從特定瀏覽器網域呼叫，可在 `wrangler.jsonc` 的 `vars.ALLOWED_ORIGIN_HOSTNAMES` 加入來源網域（逗號分隔），修改後執行 `npm run cf-typegen && npm run deploy` 即可生效。

---

## 6. 選用進階設定（配額、限流與驗證）

- **FinMind 額度升級（選填）**：匿名使用每小時 300 次，若需提升至免費會員 600 次/hr，可透過 Wrangler Secret 設定：
  ```bash
  npx wrangler secret put FINMIND_TOKEN
  ```
- **公開端點限流（已內建）**：預設每 IP 每分鐘 `120` 次請求（可於 `wrangler.jsonc` 調整 `vars.RATE_LIMIT_RPM`，設 `"0"` 關閉）；超過回傳 HTTP `429` 與 `Retry-After` 標頭。若需跨全球節點嚴格限流，建議搭配 Cloudflare Dashboard 的 WAF Rate Limiting Rules。
- **內建 MCP Prompts（4 組）**：`deep_dive_stock`、`watchlist_health_check`、`portfolio_rebalance_plan`、`tw_daytrade_playbook`，支援 Prompt 模板的客戶端可直接一鍵觸發標準流程。
- **未來升級驗證（選用）**：目前依需求預設無驗證；若之後需要保護端點，只需在 `src/index.ts` 的 `/mcp` 分支前加入 Bearer Token 檢查（使用 `wrangler secret put MCP_API_TOKEN` 儲存密鑰並採定時安全比對），或以 `@cloudflare/workers-oauth-provider` 包覆即可，無需更動任何工具實作。
