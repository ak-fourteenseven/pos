# 餐飲店本地 POS 系統

專為餐飲門店設計的輕量級 POS（銷售終端）系統。**無需雲端伺服器**，所有資料與業務邏輯均在本地運行：斷網可用、資料隱私性高、無持續雲端訂閱成本。

## 技術架構

| 層級 | 選用 |
| --- | --- |
| 本地資料庫 | SQLite（Node 內建 `node:sqlite`，零原生編譯依賴），資料檔案 `server/data/pos.db` |
| 服務端 | Node.js + Express REST API（埠號 3001） |
| 前端 SPA | Vue 3 + Vite（埠號 **5173**）——登入後首頁可進入收銀台或後台管理 |
| 共用層 | `shared/`（api 封裝、stores、工具、Modal、登入頁、全域樣式），以 `@shared` alias 引用 |
| 圖表 / 匯出 | 自繪 SVG 圖表 + SheetJS（Excel）/ CSV 匯出 |

> 文檔建議的 Tauri/Electron 桌面殼可在本專案基礎上直接套用（前端已支援 `vite build` 後由服務端託管 `dist`）。

## 快速開始

```bash
# 1. 安裝依賴（首次）
npm run setup

# 2. 啟動服務端 + 前端 SPA（開發模式）
npm run dev
# 服務端 API  http://localhost:3001
# 前端 SPA    http://localhost:5173
```

登入後進入**首頁儀表板**：

| 入口 | 路徑 | 說明 |
| --- | --- | --- |
| 收銀台 | `/pos`、`/tables` | 點餐、結帳、桌台；店長／收銀員皆可 |
| 後台管理 | `/admin/*` | 報表與所有設定；**僅店長**可見並可進入 |

測試帳號（初始密碼皆為 `123456`）：`admin`（店長）、`cashier` / `cashier2`（收銀員）。

## 點餐主流程（下單送廚 → 結賬）

```
點餐（套餐向導 / 一般菜品）  →  🥘 下單（送廚房）  →  顧客用餐  →  💰 結賬
       購物車                      標記送廚 + 彈出廚房單                收款、小票
                                   （後廚 / 水吧分區，可列印）
```

1. **點餐**：加入購物車，此時明細為「未送廚」。
2. **下單（送廚房）**：把未送廚明細標記送廚，訂單進入「已送廚」，桌台變為「製作中」，同時彈出廚房單（後廚 / 水吧分區）供列印。
3. **加菜**：送廚後仍可加菜，新明細為「未送廚」，再按一次「下單」即送「加菜追加」單。
4. **結賬**：必須先送廚才能結賬（未送廚時「結賬」按鈕禁用）；快餐／外帶同樣先下單再結賬。
5. **退菜權限**：未送廚明細可自由退；**已送廚明細需店長權限**（避免廚房已動工），且不可直接改數量。

## 功能模組

- **收銀台**（`client/` SPA）：分類切換 / 菜品網格（售罄標記）、購物車（數量、備註、規格、送廚狀態）、折扣/抹零/服務費、多種支付方式（現金找零計算機）、開台/換桌/併桌、桌台狀態視覺化（空閒/點餐中/製作中/待清/預訂）、退菜、作廢訂單、今日訂單查詢、廚房單與結帳小票預覽。
- **套餐向導點餐**（粉麵餐店模式，見 [docs/點餐流程設計.md](docs/點餐流程設計.md)）：
  - 湯底套餐 5 步向導：湯底 → 麵類（烏冬 +$2）→ 辣度（清湯自動跳過）→ 配料多選（$7/$8/$9/$11 階梯）→ 飲品
  - 湯餃套餐 3 步向導：類型 → 餡料 → 飲品
  - 小食口味彈窗（辣度/風味）
  - **可隨時取消退出**：取消按鈕 / 右上角 ✕ / ESC / 點背景四種方式皆可離開，取消不會把商品加入購物車
  - **飲品時段計價引擎**：下午茶全免、午/晚市熱飲免費、凍飲固定 +$3（即收 $3，非原價+$3；時段可在後台自訂，價格由後端覆核）
  - 小票雙視圖：顧客收銀單（含時段優惠明細）/ 廚房單（後廚 + 水吧分區）
- **後台管理**（同一 SPA 的 `/admin/*`，僅店長）：菜品管理（分類/規格/條碼/emoji/顏色/上下架）、桌台管理（區域/容納人數/狀態）、支付方式設定（啟用停用/手續費率）、員工與權限（收銀員/店長、重設密碼）、門店資訊設定、時段設定（飲品計價規則）。
- **報表統計**：日結單、月報表（每日趨勢）、菜品銷量排行 + ABC 分析、支付方式佔比、時段分佈、營業日報表，支援匯出 CSV / Excel。
- **營業日**：進入收銀台前需開市（輸入錢箱現金）；收銀台可日結並依支付方式彙總；訂單帶 `business_date`。
- **系統維護**：一鍵備份（自訂資料夾或伺服器預備份目錄）、下載資料庫、還原備份、資料庫資訊。

## UAT 打包（Windows 單一執行檔）

```bash
npm install        # 安裝打包依賴（esbuild / postject）
npm run build:uat
```

產出 `pos-uat/` 資料夾（約 91MB，已加入 .gitignore 不入庫）：

```
pos-uat/
├── pos.exe        # 單一執行檔：內含 Node 運行時 + 服務端 + 全部依賴
├── public/client  # 前端 SPA（http://localhost:3001）
├── 啟動POS.bat    # 一鍵啟動並自動開瀏覽器
├── README-UAT.txt # 部署說明
└── data/          # SQLite 資料庫（首次運行自動建立，隨資料夾整包遷移）
```

*   打包流程（`scripts/package-uat.mjs`）：前端構建 → **esbuild** 把服務端與依賴打包為單檔 bundle → **Node SEA** 把 bundle 注入 `node.exe` 生成 `pos.exe`（SEA fuse 哨兵從二進位自動偵測，相容 Node 20/22/24）。
*   運行時無需安裝 Node；資料庫落在 exe 同層 `data/`（可用 `POS_DATA_DIR` 覆蓋），換埠在 bat 內加 `set PORT=8080`。
*   服務端支援開發模式靜態託管（`client/dist`）與打包模式（exe 同層 `public/client`）。

## 目錄結構

```
POS-dev/
├── package.json          # 一鍵啟動/安裝腳本（server + client）
├── docs/                 # 點餐流程與業務邏輯設計文檔
├── server/               # 本地服務端（REST API + 送廚/結賬狀態機）
│   ├── src/db.js         #   SQLite schema + 種子資料（含套餐選項組/時段）
│   ├── src/index.js      #   REST API + 飲品時段計價引擎
│   ├── src/print/        #   本機列印（Windows/CUPS；.env 印表機名；HTML→PDF）
│   ├── .env.example      #   OPEN_DRAWER_PRINTER_NAME / PRINTER_NAME
│   └── data/pos.db       #   本地資料庫（運行後生成）
├── shared/               # 共用層（@shared alias）
│   ├── api.js            #   API 封裝（自動帶登入身份頭部）
│   ├── stores/           #   auth / catalog / businessDay / toast
│   ├── utils/            #   格式化、飲品時段計價
│   ├── components/       #   Modal
│   ├── views/            #   登入頁
│   └── style.css         #   Tailwind 全域樣式（含列印廚房單樣式）
├── client/               # 前端 SPA（5173）：首頁 + 收銀台 + 後台
│   └── src/
│       ├── views/        #   首頁、收銀台、桌台、後台各頁
│       ├── components/   #   套餐嚮導、飲品彈窗、廚房單、圖表
│       ├── stores/       #   Pinia：pos（購物車 / 送廚 / 結賬）
│       └── layouts/      #   PosLayout / AdminLayout
└── tests/e2e/            # Playwright 端對端測試
```

## 端對端測試

需要服務端（3001）與前端 SPA（5173）同時啟動，另需 Chromium（`playwright-core` 不會自動下載瀏覽器）：

```bash
npm i -D playwright-core
npx playwright install chromium   # 或設定環境變數 PW_CHROME_PATH 指定瀏覽器路徑
npm run test:e2e
# 若埠號不同，可用 POS_E2E_BASE / POS_E2E_API 指定
```

| 腳本 | 覆蓋範圍 |
| --- | --- |
| `tests/e2e/wizard-close.test.js` | 套餐嚮導四種關閉方式（取消 / ✕ / ESC / 點背景）、關閉後購物車不誤加、可重新開啟並完成下單 |
| `tests/e2e/submit-flow.test.js` | 送廚 → 結賬主流程、廚房單內容、加菜追加、桌台狀態流轉、送廚後退菜權限、未送廚不可結賬 |
| `tests/e2e/admin.test.js` | 首頁儀表板、收銀台導航隔離、後台權限（收銀員不可進）、後台各頁面、時段設定 |

## 注意事項

- 本機應用透過登入頭部傳遞身份，適合單店內網使用；如需對外開放請另加認證層。
- 首次啟動會自動建立資料庫並寫入示範資料（18 個菜品、12 張桌台、3 個員工）。
- 刪除 `server/data/pos.db` 即可重置為初始示範資料。
