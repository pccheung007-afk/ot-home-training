# OT家居訓練 — Supabase 後端設定指南

俾 Pui 跟住做嘅一步步指南，唔需要識寫程式。成個過程大約 20–30 分鐘。
做完之後，將第 5 步嘅 **Project URL** 同 **publishable key** 交俾 Muse，
Muse 會接駁前端（家長版網頁）。

> ⚠️ 最重要一句：**service role key / secret key 同資料庫密碼，永遠唔好
> 貼俾任何人（包括 Muse）、唔好放入 GitHub、唔好寫入前端。**
> Muse 只需要 Project URL + publishable key，嗰兩樣本身就係設計俾前端公開用嘅。

---

## 0. 成個設計係點運作（睇一次就明）

```
治療師 (Pui) ──電郵帳戶登入──► 管理自己嘅小朋友、發訓練碼、睇報告
家長手機 ──匿名登入 + 輸入訓練碼──► Edge Function 喺伺服器驗證訓練碼
                                   └─ 成功先連結到自己小朋友，之後只睇到自己嗰個
試玩模式 ──純前端──► 唔登入、唔寫任何紀錄
```

- 小朋友只存**暱稱 + 年級（K1/K2/K3）**，唔收集全名、出生日期、學校。
  暱稱請用花名，唔好用真名；備註欄都唔好填可識別資料。
- 訓練碼格式 `XXXX-XXXX-XXXX`，資料庫只存加密 hash，連治療師都查唔返明文。
  發碼嗰陣要即刻抄低 / 傳俾家長；唔見咗就發過個新嘅。
- 家長連結 30 日到期，到期重新入訓練碼就得；訓練碼本身預設 90 日到期，
  你可以隨時撤銷（例如個案完結、訓練碼外洩）。
- 每個家庭互相隔離：家長 A 點改網址 / 參數都睇唔到家長 B 嘅小朋友，
  因為資料庫層面有 Row Level Security（RLS）把關，唔係靠前端遮住。

同目錄檔案：

| 檔案 | 用途 |
|---|---|
| `schema.sql` | 資料表 + 安全規則 + 報告/匯出/刪除功能，貼去 SQL Editor 執行 |
| `functions/redeem-code/index.ts` | 驗證訓練碼嘅 Edge Function，貼去 Dashboard 部署 |
| `SETUP.md` | 本指南 |

---

## 1. 開 Supabase 項目

1. 去 [supabase.com](https://supabase.com) 用電郵或 GitHub 登入（免費）。
2. 撳 **New project**。
3. 填寫：
   - **Name**：`ot-home-training`（隨意，家長唔會見到）
   - **Database Password**：用密碼管理器產生一個長密碼，**儲存好**。
     呢個密碼之後好少用，但唔見咗會好麻煩；唔好貼俾任何人。
   - **Region**：揀 **Southeast Asia (Singapore)**，離香港最近、速度最好。
   - **Plan**：Free（免費版限制見第 7 步，正式俾家長用之前要再決定）。
4. 撳 **Create new project**，等 1–2 分鐘項目準備好。

## 2. 貼上資料庫設計（schema.sql）

1. 左邊選單撳 **SQL Editor** → **New query**。
2. 開啟 `schema.sql`，全選複製，貼入編輯器。
3. 撳 **Run**（或 Ctrl/Cmd + Enter）。
4. 成功會顯示 `Success. No rows returned` 之類訊息。
   - 如果出錯，將錯誤訊息截圖 / 複製俾 Muse，唔好自己亂改。
   - 呢份 SQL 可以重複執行，重貼一次唔會刪資料。
5. （可選檢查）再開一個 New query，貼以下一句執行，
   所有表嘅 `rowsecurity` 都應該係 `true`：

   ```sql
   select tablename, rowsecurity from pg_tables
   where schemaname = 'public' order by tablename;
   ```

## 3. 開 Auth 設定 + 建立治療師帳戶

### 3a. 開啟匿名登入（家長用）

1. 左邊選單 **Authentication** → **Sign In / Providers**（或 **Settings**，
   Supabase 介面偶爾改名，搵「Anonymous」字樣）。
2. 開啟 **Allow anonymous sign-ins**。
   - 家長唔需要註冊電郵；系統會喺家長手機自動建立一個匿名帳戶，
     輸入訓練碼成功後先連結到小朋友。未連結之前，個帳戶乜都睇唔到。
3. **唔好關閉「Allow new users to sign up」。**
   關閉註冊有機會連家長匿名登入一齊封死。放心：就算有人自己註冊電郵帳戶，
   冇你手動授權（下一步）就冇任何權限，睇唔到任何小朋友資料。
4. Email provider 保持開啟，**Confirm email** 建議開啟（防濫用註冊）。

### 3b. 建立你嘅治療師帳戶

1. **Authentication** → **Users** → **Add user** → **Create new user**。
2. 填你嘅電郵 + 一個強密碼（同資料庫密碼唔同），
   勾選 **Auto Confirm User**（如果有呢個選項）。
3. 撳建立。

### 3c. 授權呢個帳戶做治療師（關鍵一步）

新帳戶預設冇任何權限，要執行以下 SQL 先變治療師：

1. **SQL Editor** → **New query**，貼以下內容，
   將電郵改成你啱啱建立帳戶嘅電郵：

   ```sql
   insert into public.profiles (id, role, display_name)
   select u.id, 'therapist', '治療師'
   from auth.users u
   where u.email = '你嘅電郵@example.com'
   on conflict (id) do update set role = 'therapist', is_active = true;
   ```

2. 撳 **Run**。應該顯示成功、影響 1 行。
   - 如果顯示影響 0 行，即係電郵打錯或帳戶未建立，檢查後再試。
3. 檢查授權成功：

   ```sql
   select p.role, p.is_active, u.email
   from public.profiles p join auth.users u on u.id = p.id;
   ```

   應該見到你嘅電郵、`therapist`、`true`。

> 將來如果有第二位治療師，重複 3b + 3c 即可；
> 每位治療師只睇到自己管理嘅小朋友。

## 4. 部署訓練碼驗證功能（Edge Function）

呢一步唔可以慳：訓練碼驗證必須喺伺服器做，先至唔會俾人逐個試碼。

1. 左邊選單 **Edge Functions** → **Create a new function**
   （或 **Deploy a new function** → **Via Editor**）。
2. Function 名稱填：`redeem-code`（一字不差）。
3. 將編輯器入面嘅範例程式碼全部刪走，貼上
   `functions/redeem-code/index.ts` 嘅全部內容。
4. 撳 **Deploy**，等部署完成。
5. 部署後檢查設定：
   - **Verify JWT** 保持**開啟**（家長匿名登入後會有 JWT，唔影響使用）。
   - **Secrets**（Edge Functions → Secrets，或項目 Settings → Edge Functions）：
     新增一個 secret：
     - 名稱：`ALLOWED_ORIGINS`
     - 值：`https://pccheung007-afk.github.io`
       （家長版網頁嘅網域；之後如果轉自訂網域，要再加）
   - `SUPABASE_URL`、`SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_ROLE_KEY`
     係系統自動提供俾 Edge Function 嘅，**唔使填、唔好抄出嚟**。

## 5. 拎 URL + publishable key 俾 Muse

1. 左邊選單 **Settings**（齒輪）→ **API**（或 **API Keys**）。
2. 複製兩樣嘢俾 Muse：
   - **Project URL**，例如 `https://xxxxxxxx.supabase.co`
   - **Publishable key**（以 `sb_publishable_` 開頭；
     舊介面可能叫 **anon / public key**，係同一樣嘢）
3. 再次提醒：同頁仲有 **secret key / service_role key**，
   嗰個**唔好**複製、唔好貼俾 Muse、唔好放入任何檔案。
   Publishable key 本身公開冇問題，因為所有資料都由 RLS 把關；
   secret key 就等於萬能鑰匙，洩漏咗要即刻喺 Dashboard 重設。

交俾 Muse 時，順便講埋：第 2–4 步係咪全部成功、有冇邊步出錯訊息。

## 6. 測試清單（前端接駁完成後逐項試）

用兩個「假家庭」試，唔好一開始就用真個案：

- [ ] 治療師電郵登入後撳頂部「治療師雲端管理」，成功建立小朋友 A（暱稱「測試甲」、K2）同小朋友 B（「測試乙」、K3），並為每位剔選治療目標同指派活動（Level／每週次數）後儲存
- [ ] 為 A、B 各發一個訓練碼，抄低（離開畫面後查唔返明文，屬正常）
- [ ] 用無痕視窗 / 另一部手機開家長版，入 A 嘅訓練碼 → 只見到「測試甲」
- [ ] 另一部裝置入 B 嘅訓練碼 → 只見到「測試乙」
- [ ] **隔離測試**：家長 A 嘅裝置無論點操作（包括改網址參數，如適用）
      都睇唔到「測試乙」嘅任何資料（請 Muse 幫手做一次技術驗證）
- [ ] 入錯訓練碼：錯誤訊息係「訓練碼不正確或已過期」，唔會話你知邊度錯
- [ ] 連續入錯 5 次 → 被鎖 15 分鐘，期間入啱都唔俾入
- [ ] 試玩模式玩一局 → 治療師後台**冇**新增任何紀錄
- [ ] 家長 A 完成一個遊戲 → 紀錄出現、金幣增加；同一局重傳唔會重複派金幣
- [ ] 商店買物品 → 金幣正確扣除；金幣唔夠買唔到
- [ ] 每週報告：次數、時間、準確率、按範疇統計正確
- [ ] 匯出小朋友 A 資料 → 檔案內容齊全，冇 B 嘅資料
- [ ] 撤銷 A 嘅訓練碼 → 家長 A 裝置即時入唔到；重新發碼後入新碼先入得返
- [ ] 刪除「測試乙」檔案（要入暱稱確認）→ B 嘅紀錄、訓練碼全部消失
- [ ] 家長連結到期（30 日）或治療師撤銷連結後，要重新入訓練碼

## 7. 免費版警告（正式俾家長用之前必讀）

- **自動暫停**：免費項目大約 **1 星期冇活動就會被暫停**，
  家長會入唔到，要你去 Dashboard 手動恢復（Restore）。
  假期前後尤其容易中招。
- **冇自動備份**：免費版冇每日自動備份 / 時間點還原。
  資料刪錯或出事，可能救唔返。
  - 過渡做法：每星期用治療師後台匯出一次，或叫 Muse 幫你做手動備份；
    匯出檔案要放喺安全位置（入面有訓練紀錄，唔好亂傳）。
- **建議**：俾真家長長期用之前，認真考慮升級 Pro 版
  （唔會暫停、有每日備份）。幾時升級由你決定，
  但唔好喺免費版上面累積幾個月真個案紀錄先發現冇備份。
- 匿名帳戶會隨家長裝置增加而累積（每部裝置一個），
  屬於正常現象；長期使用後可叫 Muse 幫手清理冇連結嘅舊匿名帳戶。

## 8. 日常使用守則

- 訓練碼經私人渠道俾家長（例如當面 / 私人訊息），唔好公開貼出。
- 一個家庭一個碼就夠（爸爸媽媽裝置都入同一個碼）；
  想分開管理就發兩個碼，各自加標籤（例如「媽媽手機」）。
- 個案完結或懷疑訓練碼外洩：即刻喺後台撤銷個碼（會同時踢走已登入裝置），
  需要時再發新碼。
- 暱稱用花名；備註唔好寫全名、學校、出生日期等可識別資料。
  呢個系統嘅設計前提係「就算資料外洩，都唔應該認得出係邊個小朋友」。
- 刪除小朋友檔案之前先匯出備份；刪除係永久嘅，冇得復原。

## 9. 出問題點算

| 症狀 | 可能原因 / 處理 |
|---|---|
| SQL 執行出錯 | 複製完整錯誤訊息俾 Muse；唔好刪走出錯嗰段再試 |
| 治療師登入後乜都做唔到 | 多數係第 3c 步未做或電郵打錯，執行檢查 SQL 確認 |
| 家長入啱訓練碼都失敗 | 檢查匿名登入係咪已開啟（3a）、Edge Function 係咪已部署（第 4 步）、訓練碼係咪已到期/被撤銷 |
| 家長入碼話嘗試太多 | 失敗鎖定中，等 15 分鐘；唔好叫家長不停試 |
| 成個家長版入唔到 | 免費項目可能被暫停，去 Dashboard 撳 Restore；長遠考慮 Pro 版 |
| 懷疑 secret key 外洩 | 即刻去 Settings → API 重設 secret key，並通知 Muse |

## 10. 未驗證事項（誠實清單）

- 本設計未喺真 Supabase 項目上執行過；Dashboard 介面文字可能同本指南
  有少少出入（Supabase 經常更新介面），搵唔到選項就截圖問 Muse。
- 「關閉公開註冊會唔會封埋匿名登入」未實測，所以指南建議唔好關閉註冊，
  靠 profiles 授權把關；如將來想關閉，要先喺測試項目驗證家長登入不受影響。
- 前端接駁未做：匿名登入 → 呼叫 redeem-code → 讀取指派/提交紀錄、
  試玩模式唔寫紀錄、離線補傳（用 client_record_id 防重複）等，
  要等 Muse 拎到 URL + publishable key 後實作同測試。
- 商店物品目錄（shop_items）未入資料，等前端商店定案後一併加入；
  schema.sql 尾段有範例。
- 匯出暫時係 JSON 格式，前端可再轉 CSV；大量紀錄匯出未做分頁，
  以 K1–K3 家居訓練嘅紀錄量，短期內唔會係問題。
