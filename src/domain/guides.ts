/**
 * On-demand concise committee methodology & red-line guides.
 * Keeps tool descriptions minimal while giving Gemini exact rules when needed.
 */

export type GuideTopic =
  | "workflow"
  | "red_lines"
  | "fundamental"
  | "consensus"
  | "technical"
  | "risk"
  | "action"
  | "daytrading"
  | "report_template";

export interface CommitteeGuideResult {
  topic: GuideTopic;
  title: string;
  rules: string[];
  recommended_tools: string[];
  output_format_hint: string;
}

const GUIDES: Record<GuideTopic, Omit<CommitteeGuideResult, "topic">> = {
  workflow: {
    title: "投資委員會六階段研究流程",
    rules: [
      "單股深度：依序執行 階段1(快照/行情) → 階段2(基本面) → 階段3(機構共識) → 階段4(技術指標) → 階段5(風險雷達) → 階段6(Bull/Bear對辯＋行動計畫)。",
      "單環節：僅執行使用者指定的階段並給精簡結論。",
      "自選股健檢：優先使用 batch_watchlist_check 單次並行處理最多 15 檔，直接取得燈號總表、技術與籌碼摘要。",
      "投資組合配置與再平衡：使用 analyze_portfolio_allocation 計算相關係數矩陣、夏普值/最大回撤、HRP 風險平價與只買不賣定投再平衡。",
      "台股當沖：命中「當沖/現沖/當沖劇本」時不進六階段，直接走 analyze_tw_daytrading。",
      "題材級選股（無具體代碼）不在本流程範圍，須先請使用者提供具體標的。",
    ],
    recommended_tools: [
      "batch_watchlist_check",
      "analyze_portfolio_allocation",
      "get_stock_snapshot",
      "calculate_technical_indicators",
      "evaluate_fundamentals",
      "evaluate_risk_radar",
      "generate_action_plan",
    ],
    output_format_hint: "繁體中文輸出，先結論卡後分節細節，文末必附資料來源清單與免責聲明。",
  },
  red_lines: {
    title: "紅線黑名單（每次輸出前強制自檢）",
    rules: [
      "1. 不編造數值：價格／財報／籌碼必須有來源，查無一律標「未獲取」，嚴禁憑記憶或模糊詞搪塞。",
      "2. 不下單、不代做買賣決策：必附「僅供研究參考，非投資建議，下單與盈虧自負」。",
      "3. 不猜代碼、不猜市場：代碼模糊或查無標的時追問確認，絕不自行替換標的。",
      "4. 指標不心算：所有技術指標一律取 calculate_technical_indicators 工具回傳值。",
      "5. 不整段照抄研報／新聞：須改寫總結並標註出處與日期。",
      "6. 不隱藏資料缺口：來源降級、資料過期或 K 線不足須在開頭明講。",
    ],
    recommended_tools: ["get_stock_snapshot", "calculate_technical_indicators"],
    output_format_hint: "若有任何欄位未獲取，必須集中列於「資料缺口與來源」區塊。",
  },
  fundamental: {
    title: "階段 2：基本面與成長品質口徑",
    rules: [
      "成長韌性：計算 5 年營收與淨利 CAGR 及正成長年數（>15% 且 ≥4 年＝持續穩定成長；>15% 且 ≤3 年＝週期性爆發；5-15% 且 ≥4 年＝穩健成長）。",
      "獲利品質：檢視近 8 季毛利率方向（連 3 季上升＝改善／下滑＝警戒）與淨利現金含量（≥1 健康、0.5-1 觀察、<0.5 警戒）。",
      "科技股加看研發收入比（>5% 具底蘊、>15% 高強度須注意回款）。",
      "估值位階：現值 PE 落於自身 5 年分位（<20% 低位、20-80% 中位、>80% 高位）並對照同業中位數與 PEG。",
      "台股必列最新月營收 YoY 與近 3 月累計 YoY。",
    ],
    recommended_tools: ["get_stock_snapshot", "evaluate_fundamentals"],
    output_format_hint: "固定三行小結：成長韌性／獲利品質／估值位階。",
  },
  consensus: {
    title: "階段 3：機構觀點與市場共識口徑",
    rules: [
      "蒐集分析師評級分佈、目標價（最高/最低/中位數/分歧度）與未來 2-3 年 EPS 修正方向。",
      "台股若無完整一致預期，以網搜公開券商觀點（須標註媒體取樣偏誤）搭配三大法人近 20 日買賣超作為實際資金代理。",
      "若賣方喊買但法人連續賣超，必須明確點出「觀點與資金背離」。",
      "目標價標準差／中位數 > 20% 時須標示「機構分歧大」。",
    ],
    recommended_tools: ["get_stock_snapshot"],
    output_format_hint: "固定三行小結：機構態度／目標價共識／盈利預測方向。",
  },
  technical: {
    title: "階段 4：資金籌碼與技術擇時口徑",
    rules: [
      "所有指標數值一律取 calculate_technical_indicators 輸出，禁止心算。",
      "禁止孤立解讀單一指標，須採「資金－趨勢－效率」三位一體綜合判定（例如：資金流入＋低乖離 bias_20<3%＝蓄勢吸籌；資金流出＋高乖離 bias_20>8%＝高位出貨警訊）。",
      "多週期共振一致時提高趨勢可信度；日線與週線矛盾時提示壓力或支撐風險。",
    ],
    recommended_tools: ["calculate_technical_indicators", "get_stock_snapshot"],
    output_format_hint: "固定三行小結：趨勢狀態／資金狀態／關鍵價位（支撐、壓力、ATR%）。",
  },
  risk: {
    title: "階段 5：四維風險雷達口徑",
    rules: [
      "預設權重：財務安全 0.30、運營效率 0.20、資金交易 0.30、合規紅線 0.20（支援指定 focus 維度 ×1.5，上限 0.50）。",
      "運營效率須先判業務模型：預收型看預收比，非預收型（硬體/半導體/製造）改看 FCF 利潤率或營業利益率；營收 YoY > 20% 時 CCC 上調一級。",
      "合規紅線採一票否決：近 12 月立案調查／處置股／下市審查 → 合規 0 分且總分上限 59（強制 🔴 高風險）。",
      "缺失指標一律按中性 50 分計並於輸出明細中列出。",
    ],
    recommended_tools: ["evaluate_risk_radar", "get_stock_snapshot"],
    output_format_hint: "輸出總分、燈號（🟢80-100 / 🟡60-79 / 🔴0-59）、四維得分、最重要風險 1-3 點與中性值清單。",
  },
  action: {
    title: "階段 6：投資委員會行動計畫口徑",
    rules: [
      "先做 Bull case vs Bear case 各 3 條（每條須引用前階段具體數據），結論須正面回應對方最強論點。",
      "建議部位上限 % = profile單一部位上限 × 風險係數 × 風險承受度係數，且絕不得超過 profile 上限。",
      "進場區間 = [最近強支撐, min(現價, 支撐×1.05)]；現價高於支撐逾 5% 標「等回檔」。",
      "停損位 = max(最近強支撐×0.97, 進場價 − 2×ATR)，取較高者先到先停。",
      "必附 5 條可驗證重評條件與免責聲明。",
    ],
    recommended_tools: ["generate_action_plan", "evaluate_risk_radar"],
    output_format_hint: "輸出標準行動計畫表：結論／建議部位上限／進場區間／停損位／目標價／重評條件。",
  },
  daytrading: {
    title: "§8 台股當沖模式口徑（限台股）",
    rules: [
      "第一步強制跑當沖適性 Gate（可現股當沖名單／暫停當沖預告／處置股）；未通過者只給觀察、嚴禁生成進出場劇本。",
      "決戰帶取最近強支撐/強壓力與未回補缺口邊界，站上或跌破須帶量確認。",
      "日內停損嚴於波段：≤ 0.5 × ATR，單日總虧損建議 ≤ 總資金 1%。",
      "必附能力邊界聲明（日K-based，不含分時/五檔/分點）與「市場有風險，當沖尤甚」。",
    ],
    recommended_tools: ["analyze_tw_daytrading", "calculate_technical_indicators"],
    output_format_hint: "台股紅漲綠跌語境；輸出波動流動性／技術決戰帶／多空雙劇本（Gate通過時）。",
  },
  report_template: {
    title: "投資委員會報告標準結構",
    rules: [
      "① 結論卡（一句話結論｜綜合評估｜風險燈號｜建議部位上限）",
      "② 公司快照（市場、現價漲跌、資料截至日）",
      "③ 基本面小結 ④ 機構共識小結 ⑤ 技術與資金小結",
      "⑥ 風險雷達（四維表＋最重要風險 1-3 點）",
      "⑦ Bull vs Bear 對辯（多空各 3 條具數據支撐）",
      "⑧ 行動計畫表（部位、進場、停損、目標、重評條件）",
      "⑨ 資料來源與時效（含降級與缺漏清單） ⑩ 免責聲明",
    ],
    recommended_tools: [
      "get_stock_snapshot",
      "calculate_technical_indicators",
      "evaluate_fundamentals",
      "evaluate_risk_radar",
      "generate_action_plan",
    ],
    output_format_hint: "數值精確至小數點後 2 位，缺資料標「未獲取」。",
  },
};

export function getCommitteeGuide(topic: GuideTopic): CommitteeGuideResult {
  return {
    topic,
    ...GUIDES[topic],
  };
}
