/* OT家居訓練 — 跨裝置同步層 (Step 2)
   - 未設定 Supabase（config.js 空）=> 清楚顯示「示範模式」，唔假裝同步。
   - 家長：訓練碼登入。流程：Supabase 匿名登入 -> Edge Function redeem-code
     驗證訓練碼（hash、到期、防暴力嘗試喺伺服器做）-> 建立 parent_links ->
     之後所有讀寫經 RLS，只睇到自己小朋友。
   - 治療師：Supabase Auth email 登入，可睇自己小朋友、匯出 CSV/JSON、每週報告。
   - 離線：紀錄先入本機佇列（localStorage 只做佇列，唔係同步），上線自動補傳。
   - 試玩模式：完全唔寫紀錄、唔派金幣（沿用原有 preview 邏輯）。
   前端只用 publishable/anon key；service-role key 永遠唔入前端。 */
(function () {
  "use strict";
  var CFG = window.OT_CONFIG || {};
  var CONFIGURED = !!(CFG.supabaseUrl && CFG.supabaseAnonKey);
  var QUEUE_KEY = "ot_sync_queue_v1";
  var SESSION_KEY = "ot_sync_session_v1";
  var session = null;      // {access_token, refresh_token, user_id, role, child_id, code}
  var syncState = CONFIGURED ? "未登入" : "示範模式（未接雲端，紀錄唔會同步）";

  function $(id) { return document.getElementById(id); }
  function escHtml(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }

  /* ---------- banner ---------- */
  function banner() {
    var b = $("ot-sync-banner");
    if (!b) {
      b = document.createElement("div");
      b.id = "ot-sync-banner";
      b.setAttribute("role", "status");
      b.style.cssText = "position:sticky;top:0;z-index:9999;display:flex;gap:.5rem;align-items:center;justify-content:center;flex-wrap:wrap;padding:.45rem .6rem;font-size:.92rem;font-weight:600;text-align:center";
      document.body.insertBefore(b, document.body.firstChild);
    }
    var demo = !CONFIGURED;
    b.style.background = demo ? "#fef3c7" : "#dcfce7";
    b.style.color = demo ? "#92400e" : "#166534";
    var who = session ? (session.role === "therapist" ? "治療師已登入" : "家長已登入") : "";
    b.innerHTML = "<span>" + (demo ? "🧪 示範模式：未接雲端資料庫，紀錄只喺呢部機，唔會同步俾治療師" : "☁️ OT家居訓練雲端版" + (who ? "｜" + who : "") + "｜" + escHtml(syncState)) + "</span>"
      + (demo ? '<button id="ot-therapist-manage" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:2px solid #b45309;background:#fff;color:#92400e;font-weight:700">治療師雲端管理（示範模式未可用）</button>' : "")
      + (CONFIGURED && !session ? '<button id="ot-parent-login" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:0;background:#16a34a;color:#fff;font-weight:700">家長訓練碼登入</button>'
        + '<button id="ot-therapist-login" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:2px solid #16a34a;background:#fff;color:#166534;font-weight:700">治療師登入</button>' : "")
      + (session ? '<button id="ot-sync-now" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:0;background:#16a34a;color:#fff;font-weight:700">立即同步</button>'
        + (session.role === "therapist" ? '<button id="ot-therapist-manage" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:0;background:#166534;color:#fff;font-weight:700">治療師雲端管理</button>'
          + '<button id="ot-export" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:2px solid #16a34a;background:#fff;color:#166534;font-weight:700">匯出/報告</button>' : "")
        + '<button id="ot-logout" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:0;background:#e5e7eb;color:#374151;font-weight:700">登出雲端</button>' : "");
    var pl = $("ot-parent-login"); if (pl) pl.onclick = parentLogin;
    var tl = $("ot-therapist-login"); if (tl) tl.onclick = therapistLogin;
    var sn = $("ot-sync-now"); if (sn) sn.onclick = function () { flushQueue(true); };
    var ex = $("ot-export"); if (ex) ex.onclick = therapistExport;
    var mg = $("ot-therapist-manage"); if (mg) mg.onclick = openTherapistPanel;
    var lo = $("ot-logout"); if (lo) lo.onclick = function () { session = null; try { localStorage.removeItem(SESSION_KEY); } catch (e) {} syncState = "未登入"; banner(); };
  }
  function setSync(s) { syncState = s; banner(); }

  /* ---------- Supabase REST helpers ---------- */
  function api(path, opts) {
    opts = opts || {};
    var headers = { "apikey": CFG.supabaseAnonKey, "Content-Type": "application/json" };
    if (session && session.access_token) headers["Authorization"] = "Bearer " + session.access_token;
    else headers["Authorization"] = "Bearer " + CFG.supabaseAnonKey;
    Object.assign(headers, opts.headers || {});
    return fetch(CFG.supabaseUrl.replace(/\/$/, "") + path, { method: opts.method || "GET", headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (r) { return r.text().then(function (t) { var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) {} if (!r.ok) throw new Error((j && (j.message || j.error_description || j.error)) || ("HTTP " + r.status)); return j; }); });
  }
  function saveSession() { try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch (e) {} }
  function loadSession() { try { var s = JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); if (s && s.access_token) session = s; } catch (e) {} }

  /* ---------- 家長訓練碼登入 ---------- */
  function parentLogin() {
    var code = window.prompt("請輸入治療師俾你嘅訓練碼（例：XXXX-XXXX-XXXX）");
    if (!code) return;
    setSync("登入中…");
    // 1) 匿名登入，拎一個受 RLS 管束嘅身分
    api("/auth/v1/signup", { method: "POST", body: {} }).then(function (auth) {
      session = { access_token: auth.access_token, refresh_token: auth.refresh_token, user_id: auth.user && auth.user.id, role: "parent" };
      // 2) Edge Function 驗證訓練碼（hash/到期/防暴力嘗試喺伺服器）
      return api("/functions/v1/redeem-code", { method: "POST", body: { code: code.trim() } });
    }).then(function (res) {
      if (!res || !res.child_id) throw new Error("訓練碼唔正確或已到期");
      session.child_id = res.child_id; session.code = code.trim().toUpperCase();
      saveSession();
      return hydrateChild();
    }).then(function () {
      setSync("已同步 ✓");
      flushQueue(false);
    }).catch(function (e) {
      session = null; setSync("登入失敗：" + e.message);
      window.alert("登入失敗：" + e.message + "\n請檢查訓練碼，或聯絡治療師。");
    });
  }

  /* 將雲端小朋友資料載入原有 app 狀態，沿用全部遊戲/商店/角色邏輯 */
  function hydrateChild() {
    var cid = session.child_id;
    return Promise.all([
      api("/rest/v1/children?id=eq." + cid + "&select=*"),
      api("/rest/v1/assignments?child_id=eq." + cid + "&is_active=eq.true&select=*"),
      api("/rest/v1/child_state?child_id=eq." + cid + "&select=*"),
      api("/rest/v1/training_records?child_id=eq." + cid + "&order=completed_at.desc&limit=300&select=*")
    ]).then(function (r) {
      var child = r[0][0]; if (!child) throw new Error("搵唔到小朋友檔案");
      var st = (typeof newStudent === "function") ? newStudent(child.nickname, child.grade || "K1") : { name: child.nickname, level: child.grade || "K1" };
      st.goals = child.goals || st.goals;
      st.week = (r[1] || []).map(function (a) { return a.activity_id; });
      st.levels = {}; st.durations = {};
      (r[1] || []).forEach(function (a) { st.levels[a.activity_id] = "Level " + (a.target_level || 1); });
      var cs = r[2][0] || {};
      st.coins = cs.coins || 0; st.stars = 0;
      if (cs.character_config && Object.keys(cs.character_config).length) st.character = cs.character_config;
      if (cs.owned_items) st.character.owned = cs.owned_items;
      if (cs.equipped_items) st.character.equipped = cs.equipped_items;
      st.done = {}; st.coinLog = [];
      (r[3] || []).forEach(function (rec) { st.done[rec.activity_id] = true; });
      if (typeof S !== "undefined" && S.students) {
        S.students[session.code] = st;
        S.records = (r[3] || []).map(function (rec) { return { t: Date.parse(rec.completed_at), date: String(rec.completed_at).slice(0, 10), code: session.code, name: child.nickname, aid: rec.activity_id, activity: (rec.detail && rec.detail.activity_name) || rec.activity_id, goal: rec.domain || "", detail: (rec.detail && rec.detail.text) || "已完成任務" }; });
        if (typeof save === "function") save();
      }
      if (typeof loginChild === "function") loginChild(session.code);
      if (typeof render === "function") render();
    });
  }

  /* ---------- 治療師登入 + 匯出/報告 ---------- */
  function therapistLogin() {
    var email = window.prompt("治療師電郵"); if (!email) return;
    var pw = window.prompt("密碼"); if (!pw) return;
    setSync("登入中…");
    api("/auth/v1/token?grant_type=password", { method: "POST", body: { email: email.trim(), password: pw } })
      .then(function (auth) {
        session = { access_token: auth.access_token, refresh_token: auth.refresh_token, user_id: auth.user && auth.user.id, role: "therapist" };
        saveSession(); setSync("治療師已登入 ✓"); openTherapistPanel();
      }).catch(function (e) { session = null; setSync("登入失敗"); window.alert("治療師登入失敗：" + e.message); });
  }
  /* ---------- 治療師雲端管理 UI ----------
     只喺治療師 email 登入後先真正運作；示範模式清楚標示未可用，唔假裝成功。
     RPC（schema.sql 確認）：create_child(p_nickname,p_grade) 回傳 uuid；
     issue_training_code(p_child_id,p_label,p_expires_days,p_revoke_existing)
     回傳 [{out_training_code,out_code_id,out_expires_at}]，明文只顯示一次；
     revoke_training_code(p_code_id,p_revoke_links)。
     指派活動：assignments 表直接 insert/update（RLS：只有負責治療師，
     created_by 必須係自己）。goals：PATCH children（grant update goals）。 */
  var panelData = { children: [], assignments: [], codes: [], records: [], states: {}, selectedId: null, issuedCode: null };
  function actList() { return (typeof ACTS !== "undefined" && Array.isArray(ACTS)) ? ACTS : []; }
  function goalList() { return (typeof GOALS !== "undefined" && Array.isArray(GOALS)) ? GOALS : []; }
  function actName(id) { var a = actList().filter(function (x) { return x.id === id; })[0]; return a ? (a.icon + " " + a.name) : id; }
  function panelCss() {
    if ($("ot-panel-css")) return;
    var s = document.createElement("style"); s.id = "ot-panel-css";
    s.textContent = "#ot-therapist-panel{position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.55);overflow:auto;padding:12px}"
      + "#ot-therapist-panel .card{background:#fff;color:#1f2937;max-width:760px;margin:0 auto;border-radius:16px;padding:18px;font-size:16px;line-height:1.6}"
      + "#ot-therapist-panel h2{margin:.2em 0}#ot-therapist-panel h3{margin:1.1em 0 .4em}"
      + "#ot-therapist-panel button{min-height:48px;padding:.55rem 1rem;border-radius:12px;border:0;background:#16a34a;color:#fff;font-weight:700;font-size:16px;cursor:pointer}"
      + "#ot-therapist-panel button.secondary{background:#fff;color:#166534;border:2px solid #16a34a}"
      + "#ot-therapist-panel button.danger{background:#dc2626}#ot-therapist-panel button.grey{background:#e5e7eb;color:#374151}"
      + "#ot-therapist-panel input[type=text],#ot-therapist-panel select{min-height:48px;padding:.5rem;border:2px solid #d1d5db;border-radius:10px;font-size:16px;width:100%;box-sizing:border-box}"
      + "#ot-therapist-panel label{display:block;margin:.5rem 0}#ot-therapist-panel .row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}"
      + "#ot-therapist-panel .chk{display:flex;gap:.5rem;align-items:center;padding:.45rem .5rem;border:1px solid #e5e7eb;border-radius:10px;margin:.3rem 0}"
      + "#ot-therapist-panel .chk input[type=checkbox]{width:24px;height:24px;flex:0 0 auto}"
      + "#ot-therapist-panel .chk select{width:auto;min-height:44px}"
      + "#ot-therapist-panel .warn{background:#fef3c7;color:#92400e;border-radius:10px;padding:.7rem;font-weight:600}"
      + "#ot-therapist-panel .code{font-size:30px;letter-spacing:2px;font-weight:800;text-align:center;background:#dcfce7;border-radius:12px;padding:14px;word-break:break-all}"
      + "#ot-therapist-panel .kid{width:100%;text-align:left;background:#f0fdf4;color:#14532d;border:2px solid #bbf7d0;margin:.3rem 0}"
      + "#ot-therapist-panel .kid.sel{border-color:#16a34a;background:#dcfce7}"
      + "#ot-therapist-panel .muted{color:#6b7280;font-size:.92em}";
    document.head.appendChild(s);
  }
  function closePanel() { var p = $("ot-therapist-panel"); if (p) p.remove(); panelData.issuedCode = null; }
  function openTherapistPanel() {
    panelCss(); closePanel();
    var p = document.createElement("div"); p.id = "ot-therapist-panel";
    p.setAttribute("role", "dialog"); p.setAttribute("aria-label", "治療師雲端管理");
    document.body.appendChild(p);
    if (!CONFIGURED) {
      p.innerHTML = '<div class="card"><h2>🩺 治療師雲端管理</h2>'
        + '<p class="warn">🧪 而家係示範模式：未接 Supabase 雲端資料庫，呢個管理功能未可用。新增小朋友、指派活動同發訓練碼都唔會生效，亦唔會儲存任何資料。</p>'
        + '<p>接好雲端（填 config.js）並以治療師電郵登入之後，呢度可以：新增小朋友（只用暱稱）、指派 40 個活動（26 款遊戲 + 14 款家居活動）、產生／撤銷家長訓練碼、睇紀錄摘要。</p>'
        + '<div class="row"><button class="grey" id="ot-panel-close">關閉</button></div></div>';
      $("ot-panel-close").onclick = closePanel; return;
    }
    if (!session || session.role !== "therapist") {
      p.innerHTML = '<div class="card"><h2>🩺 治療師雲端管理</h2><p class="warn">請先用治療師電郵登入，先可以管理小朋友同訓練碼。</p>'
        + '<div class="row"><button id="ot-panel-login">治療師登入</button><button class="grey" id="ot-panel-close">關閉</button></div></div>';
      $("ot-panel-close").onclick = closePanel;
      $("ot-panel-login").onclick = function () { closePanel(); therapistLogin(); };
      return;
    }
    renderPanel("載入中…");
    loadPanelData().then(function () { renderPanel(""); })
      .catch(function (e) { renderPanel("載入失敗：" + e.message + "（確認治療師帳戶已授權，見 SETUP.md 第 3c 步）"); });
  }
  function loadPanelData() {
    return Promise.all([
      api("/rest/v1/children?select=*&order=created_at.asc"),
      api("/rest/v1/assignments?is_active=eq.true&select=*&order=sort_order.asc"),
      api("/rest/v1/training_codes?select=id,child_id,code_hint,label,expires_at,revoked_at,use_count,last_used_at,created_at&order=created_at.desc"),
      api("/rest/v1/training_records?select=*&order=completed_at.desc&limit=2000"),
      api("/rest/v1/child_state?select=child_id,coins")
    ]).then(function (r) {
      panelData.children = r[0] || []; panelData.assignments = r[1] || [];
      panelData.codes = r[2] || []; panelData.records = r[3] || [];
      panelData.states = {}; (r[4] || []).forEach(function (s) { panelData.states[s.child_id] = s; });
      if (!panelData.children.some(function (k) { return k.id === panelData.selectedId; }))
        panelData.selectedId = panelData.children.length ? panelData.children[0].id : null;
    });
  }
  function childSummary(kid) {
    var mine = panelData.records.filter(function (x) { return x.child_id === kid.id; });
    var weekAgo = Date.now() - 7 * 864e5;
    var week = mine.filter(function (x) { return Date.parse(x.completed_at) >= weekAgo; });
    var acc = mine.filter(function (x) { return x.accuracy != null; });
    return {
      total: mine.length, week: week.length,
      mins: Math.round(mine.reduce(function (s, x) { return s + (x.duration_sec || 0); }, 0) / 60),
      hints: mine.reduce(function (s, x) { return s + (x.hints_used || 0); }, 0),
      avgAcc: acc.length ? Math.round(acc.reduce(function (s, x) { return s + Number(x.accuracy); }, 0) / acc.length) : null,
      last: mine.length ? String(mine[0].completed_at).slice(0, 10) : "未有",
      coins: (panelData.states[kid.id] || {}).coins || 0, recent: mine.slice(0, 10)
    };
  }
  function goalChecks(prefix, selected) {
    var sel = {}; (selected || []).forEach(function (g) { sel[g] = true; });
    return goalList().map(function (g) {
      return '<label class="chk"><input type="checkbox" class="' + prefix + '" value="' + escHtml(g.id) + '"' + (sel[g.id] ? " checked" : "") + '><span>' + escHtml(g.zh) + ' <span class="muted">' + escHtml(g.en) + '</span></span></label>';
    }).join("");
  }
  function checkedVals(cls) {
    return Array.prototype.map.call(document.querySelectorAll("." + cls + ":checked"), function (el) { return el.value; });
  }
  function renderPanel(msg) {
    var p = $("ot-therapist-panel"); if (!p) return;
    var kids = panelData.children;
    var kid = kids.filter(function (k) { return k.id === panelData.selectedId; })[0] || null;
    var html = '<div class="card"><div class="row" style="justify-content:space-between"><h2>🩺 治療師雲端管理</h2>'
      + '<button class="grey" id="ot-panel-close">關閉</button></div>'
      + (msg ? '<p class="warn">' + escHtml(msg) + "</p>" : "")
      + "<h3>➕ 新增小朋友</h3>"
      + '<label>暱稱（唔好填全名）<input type="text" id="ot-new-nick" maxlength="20" placeholder="例：小明"></label>'
      + '<label>年級<select id="ot-new-grade"><option>K1</option><option selected>K2</option><option>K3</option></select></label>'
      + "<p><strong>治療目標</strong>（可多選）</p>" + goalChecks("ot-new-goal", [])
      + '<div class="row"><button id="ot-add-child">新增小朋友</button></div>'
      + "<h3>👧 小朋友列表（" + kids.length + "）</h3>"
      + (kids.length ? kids.map(function (k) {
          var s = childSummary(k);
          return '<button class="kid' + (kid && k.id === kid.id ? " sel" : "") + '" data-kid="' + escHtml(k.id) + '">'
            + escHtml(k.nickname) + "（" + escHtml(k.grade) + "）｜今週 " + s.week + " 次｜總共 " + s.total + " 次｜金幣 " + s.coins + "</button>";
        }).join("") : '<p class="muted">未有小朋友，先喺上面新增。</p>');
    if (kid) {
      var sum = childSummary(kid);
      var mine = {}; panelData.assignments.filter(function (a) { return a.child_id === kid.id; })
        .forEach(function (a) { mine[a.activity_id] = a; });
      var codes = panelData.codes.filter(function (c) { return c.child_id === kid.id; });
      html += "<h3>📋 " + escHtml(kid.nickname) + "（" + escHtml(kid.grade) + "）紀錄摘要</h3>"
        + "<p>總完成 " + sum.total + " 次｜今週 " + sum.week + " 次｜總時長約 " + sum.mins + " 分鐘｜用提示 " + sum.hints + " 次"
        + (sum.avgAcc != null ? "｜平均準確率 " + sum.avgAcc + "%" : "") + "｜最近訓練 " + escHtml(sum.last) + "｜金幣 " + sum.coins + "</p>"
        + (sum.recent.length ? "<ul>" + sum.recent.map(function (x) {
            return "<li>" + escHtml(String(x.completed_at).slice(0, 10)) + " " + escHtml(actName(x.activity_id)) + " Level " + escHtml(x.level_end || "") + (x.accuracy != null ? "｜" + escHtml(x.accuracy) + "%" : "") + "｜提示 " + escHtml(x.hints_used || 0) + " 次</li>";
          }).join("") + "</ul>" : '<p class="muted">未有訓練紀錄。</p>')
        + "<h3>🎯 治療目標</h3>" + goalChecks("ot-kid-goal", kid.goals || [])
        + '<div class="row"><button class="secondary" id="ot-save-goals">儲存目標</button></div>'
        + "<h3>📌 指派活動（剔選 + Level，每週次數）</h3>"
        + actList().map(function (a) {
            var cur = mine[a.id];
            var lvOpts = [1, 2, 3, 4, 5].map(function (n) { return '<option value="' + n + '"' + (cur && cur.target_level === n ? " selected" : "") + ">Level " + n + "</option>"; }).join("");
            var wkOpts = [1, 2, 3, 5, 7].map(function (n) { return '<option value="' + n + '"' + (cur ? (cur.sessions_per_week === n ? " selected" : "") : (n === 3 ? " selected" : "")) + ">每週 " + n + " 次</option>"; }).join("");
            return '<label class="chk"><input type="checkbox" class="ot-assign" value="' + escHtml(a.id) + '"' + (cur ? " checked" : "") + ">"
              + "<span style=\"flex:1\">" + escHtml(a.icon + " " + a.name) + ' <span class="muted">' + (a.type === "home" ? "家居活動" : "遊戲") + "</span></span>"
              + '<select class="ot-assign-lv" data-act="' + escHtml(a.id) + '">' + lvOpts + "</select>"
              + '<select class="ot-assign-wk" data-act="' + escHtml(a.id) + '">' + wkOpts + "</select></label>";
          }).join("")
        + '<div class="row"><button id="ot-save-assign">儲存指派</button></div>'
        + "<h3>🔑 家長訓練碼</h3>"
        + (panelData.issuedCode
            ? '<p class="warn">⚠️ 訓練碼只會顯示呢一次，資料庫只存 hash，之後查唔返。請即刻抄低俾家長，唔好公開張貼或傳俾其他人。</p>'
              + '<p class="code">' + escHtml(panelData.issuedCode) + "</p>"
              + '<div class="row"><button class="secondary" id="ot-copy-code">複製訓練碼</button>'
              + '<button class="grey" id="ot-hide-code">抄好，隱藏</button></div>'
            : "")
        + '<label>備註（例：媽媽）<input type="text" id="ot-code-label" maxlength="50"></label>'
        + '<label>有效期<select id="ot-code-days"><option value="30">30 日</option><option value="90" selected>90 日</option><option value="180">180 日</option></select></label>'
        + '<label class="chk"><input type="checkbox" id="ot-code-revoke-old"><span>同時撤銷舊訓練碼（換碼時用）</span></label>'
        + '<div class="row"><button id="ot-issue-code">產生訓練碼</button></div>'
        + (codes.length ? codes.map(function (c) {
            var dead = !!c.revoked_at || Date.parse(c.expires_at) < Date.now();
            return '<div class="chk"><span style="flex:1">尾號 ••' + escHtml(c.code_hint)
              + (c.label ? "｜" + escHtml(c.label) : "") + "｜到期 " + escHtml(String(c.expires_at).slice(0, 10))
              + "｜用過 " + escHtml(c.use_count || 0) + " 次" + (c.revoked_at ? "｜<strong>已撤銷</strong>" : (dead ? "｜<strong>已到期</strong>" : "｜生效中")) + "</span>"
              + (dead ? "" : '<button class="danger" data-revoke="' + escHtml(c.id) + '">撤銷</button>') + "</div>";
          }).join("") : '<p class="muted">未有訓練碼。</p>');
    }
    html += "</div>";
    p.innerHTML = html;
    $("ot-panel-close").onclick = closePanel;
    Array.prototype.forEach.call(p.querySelectorAll("[data-kid]"), function (b) {
      b.onclick = function () { panelData.selectedId = b.getAttribute("data-kid"); panelData.issuedCode = null; renderPanel(""); };
    });
    $("ot-add-child").onclick = function () {
      var nick = $("ot-new-nick").value.trim(), grade = $("ot-new-grade").value, goals = checkedVals("ot-new-goal");
      if (!nick) { window.alert("請填暱稱（唔好填全名）"); return; }
      renderPanel("新增中…");
      api("/rest/v1/rpc/create_child", { method: "POST", body: { p_nickname: nick, p_grade: grade } })
        .then(function (id) {
          panelData.selectedId = id;
          if (!goals.length) return null;
          return api("/rest/v1/children?id=eq." + id, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: { goals: goals } });
        })
        .then(function () { return loadPanelData(); })
        .then(function () { renderPanel("已新增「" + nick + "」。下一步：指派活動，再產生訓練碼俾家長。"); })
        .catch(function (e) { renderPanel("新增失敗：" + e.message); });
    };
    if (!kid) return;
    $("ot-save-goals").onclick = function () {
      api("/rest/v1/children?id=eq." + kid.id, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: { goals: checkedVals("ot-kid-goal") } })
        .then(function () { return loadPanelData(); })
        .then(function () { renderPanel("治療目標已儲存 ✓"); })
        .catch(function (e) { renderPanel("儲存目標失敗：" + e.message); });
    };
    $("ot-save-assign").onclick = function () {
      var chosen = {};
      Array.prototype.forEach.call(document.querySelectorAll(".ot-assign:checked"), function (el) { chosen[el.value] = true; });
      var lv = {}, wk = {};
      Array.prototype.forEach.call(document.querySelectorAll(".ot-assign-lv"), function (el) { lv[el.getAttribute("data-act")] = parseInt(el.value, 10); });
      Array.prototype.forEach.call(document.querySelectorAll(".ot-assign-wk"), function (el) { wk[el.getAttribute("data-act")] = parseInt(el.value, 10); });
      var existing = {}; panelData.assignments.filter(function (a) { return a.child_id === kid.id; })
        .forEach(function (a) { existing[a.activity_id] = a; });
      var ops = [];
      actList().forEach(function (a, i) {
        var cur = existing[a.id];
        if (chosen[a.id] && !cur) ops.push(api("/rest/v1/assignments", { method: "POST", headers: { Prefer: "return=minimal" },
          body: { child_id: kid.id, activity_id: a.id, domain: a.goal || "general", target_level: lv[a.id] || 1, sessions_per_week: wk[a.id] || 3, sort_order: i, created_by: session.user_id, is_active: true } }));
        else if (chosen[a.id] && cur && (cur.target_level !== lv[a.id] || cur.sessions_per_week !== wk[a.id]))
          ops.push(api("/rest/v1/assignments?id=eq." + cur.id, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: { target_level: lv[a.id], sessions_per_week: wk[a.id], sort_order: i } }));
        else if (!chosen[a.id] && cur)
          ops.push(api("/rest/v1/assignments?id=eq." + cur.id, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: { is_active: false } }));
      });
      renderPanel("儲存指派中…");
      Promise.all(ops).then(function () { return loadPanelData(); })
        .then(function () { renderPanel("指派已儲存 ✓（家長下次登入會見到新功課）"); })
        .catch(function (e) { loadPanelData().then(function () { renderPanel("儲存指派失敗：" + e.message); }); });
    };
    $("ot-issue-code").onclick = function () {
      api("/rest/v1/rpc/issue_training_code", { method: "POST", body: {
        p_child_id: kid.id, p_label: $("ot-code-label").value.trim() || null,
        p_expires_days: parseInt($("ot-code-days").value, 10) || 90,
        p_revoke_existing: $("ot-code-revoke-old").checked } })
        .then(function (r) {
          var row = Array.isArray(r) ? r[0] : r;
          if (!row || !row.out_training_code) throw new Error("伺服器冇回傳訓練碼");
          panelData.issuedCode = row.out_training_code;
          return loadPanelData();
        })
        .then(function () { renderPanel("訓練碼已產生，只顯示一次，請即刻抄低。"); })
        .catch(function (e) { renderPanel("產生訓練碼失敗：" + e.message); });
    };
    var cp = $("ot-copy-code");
    if (cp) cp.onclick = function () {
      if (navigator.clipboard && panelData.issuedCode) navigator.clipboard.writeText(panelData.issuedCode)
        .then(function () { window.alert("已複製。貼俾家長時注意私隱，唔好公開。"); });
    };
    var hd = $("ot-hide-code");
    if (hd) hd.onclick = function () { panelData.issuedCode = null; renderPanel(""); };
    Array.prototype.forEach.call(p.querySelectorAll("[data-revoke]"), function (b) {
      b.onclick = function () {
        if (!window.confirm("確定撤銷呢個訓練碼？用緊呢個碼登入嘅家長裝置會即時被登出。")) return;
        api("/rest/v1/rpc/revoke_training_code", { method: "POST", body: { p_code_id: b.getAttribute("data-revoke"), p_revoke_links: true } })
          .then(function () { return loadPanelData(); })
          .then(function () { renderPanel("訓練碼已撤銷 ✓"); })
          .catch(function (e) { renderPanel("撤銷失敗：" + e.message); });
      };
    });
  }
  function download(name, text, type) {
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: type || "text/plain;charset=utf-8" }));
    a.download = name; a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }
  function therapistExport() {
    Promise.all([
      api("/rest/v1/children?select=*&order=created_at.asc"),
      api("/rest/v1/training_records?select=*&order=completed_at.desc&limit=5000")
    ]).then(function (r) {
      var kids = {}; (r[0] || []).forEach(function (k) { kids[k.id] = k.nickname; });
      var rows = (r[1] || []).map(function (x) { return [kids[x.child_id] || "", x.completed_at, x.activity_id, (x.detail&&x.detail.activity_name)||"", x.domain || "", x.level_start || "", x.level_end || "", x.duration_sec || "", x.accuracy == null ? "" : x.accuracy, x.hints_used || 0, (x.detail&&x.detail.text)||""]; });
      var csv = "﻿暱稱,完成時間,活動ID,活動,範疇,起始Level,結束Level,時長(秒),準確率,提示次數,詳情\n" + rows.map(function (row) { return row.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(","); }).join("\n");
      download("ot-home-training-records.csv", csv, "text/csv;charset=utf-8");
      download("ot-home-training-backup.json", JSON.stringify({ exported_at: new Date().toISOString(), children: r[0], records: r[1] }, null, 2), "application/json");
      // 每週報告（列印）
      var weekAgo = Date.now() - 7 * 864e5;
      var html = "<h1>OT家居訓練 — 每週報告</h1><p>" + new Date().toLocaleDateString("zh-HK") + "</p>";
      (r[0] || []).forEach(function (k) {
        var mine = (r[1] || []).filter(function (x) { return x.child_id === k.id && Date.parse(x.completed_at) >= weekAgo; });
        var mins = Math.round(mine.reduce(function (s, x) { return s + (x.duration_sec || 0); }, 0) / 60);
        var hints = mine.reduce(function (s, x) { return s + (x.hints_used || 0); }, 0);
        html += "<h2>" + escHtml(k.nickname) + "（" + escHtml(k.grade || "") + "）</h2><p>今週完成 " + mine.length + " 次訓練，合共約 " + mins + " 分鐘，用提示 " + hints + " 次。</p>"
          + (mine.length ? "<ul>" + mine.slice(0, 20).map(function (x) { return "<li>" + escHtml(String(x.completed_at).slice(0, 10)) + " " + escHtml((x.detail&&x.detail.activity_name)||x.activity_id) + " Level " + escHtml(x.level_end || "") + "</li>"; }).join("") + "</ul>" : "<p>今週未有紀錄，可以溫馨提示家長。</p>")
          + "<p>家居延伸建議：將今週訓練技能放入日常生活小任務，每日 5 分鐘，成功就具體讚賞。</p>";
      });
      var w = window.open("", "_blank"); if (w) { w.document.write("<html lang='zh-Hant'><head><meta charset='utf-8'><title>每週報告</title><style>body{font-family:sans-serif;padding:24px;line-height:1.7}h2{margin-top:28px}</style></head><body>" + html + "<script>window.print()<\/script></body></html>"); w.document.close(); }
    }).catch(function (e) { window.alert("匯出失敗：" + e.message); });
  }

  /* ---------- 離線佇列 ---------- */
  function queue() { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch (e) { return []; } }
  function setQueue(q) { try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch (e) {} }
  function enqueue(item) { var q = queue(); q.push(item); setQueue(q); flushQueue(false); }
  function flushQueue(manual) {
    if (!CONFIGURED || !session || session.role !== "parent") { if (manual) setSync(CONFIGURED ? "未登入，紀錄喺本機佇列" : syncState); return; }
    var q = queue(); if (!q.length) { setSync("已同步 ✓"); return; }
    setSync("同步中…（" + q.length + " 筆）");
    var item = q[0];
    var req = item.type === "record"
      ? api("/rest/v1/rpc/submit_training_record", { method: "POST", body: item.payload })
      : item.type === "purchase"
        ? api("/rest/v1/rpc/purchase_shop_item", { method: "POST", body: { p_child_id: session.child_id, p_item_id: item.item_id } })
        : item.type === "equip"
          ? api("/rest/v1/rpc/equip_item", { method: "POST", body: { p_child_id: session.child_id, p_category: item.category, p_item_id: item.item_id } })
          : api("/rest/v1/rpc/set_character", { method: "POST", body: item.payload });
    req.then(function () { var q2 = queue(); q2.shift(); setQueue(q2); flushQueue(false); })
      .catch(function () { setSync("離線：有 " + queue().length + " 筆紀錄等上傳"); });
  }
  window.addEventListener("online", function () { flushQueue(false); });

  /* ---------- 掛鈎原有 app（唔改遊戲內容） ---------- */
  function hook() {
    if (typeof recordComplete === "function") {
      var origRecord = recordComplete;
      recordComplete = function (act, detail, preview, elapsed, lv, rounds) {
        var out = origRecord.apply(this, arguments);
        if (!preview && CONFIGURED && session && session.role === "parent" && session.child_id) {
          var lvl = Math.min(5, Math.max(1, parseInt(lv, 10) || 1));
          var hintM = String(detail || "").match(/提示\s*(\d+)\s*次/);
          var accM = String(detail || "").match(/(\d+(?:\.\d+)?)\s*%/);
          enqueue({ type: "record", payload: {
            p_child_id: session.child_id, p_activity_id: act.id,
            p_domain: act.goal || "general", p_level_start: lvl, p_level_end: lvl,
            p_duration_sec: Math.min(7200, Math.round(elapsed || 0)),
            p_accuracy: accM ? Math.min(100, parseFloat(accM[1])) : null,
            p_hints_used: hintM ? parseInt(hintM[1], 10) : 0,
            p_completed: true, p_coins_earned: 10,
            p_completed_at: new Date().toISOString(),
            p_detail: { activity_name: act.name, text: String(detail || ""), rounds: rounds || 1 },
            p_client_record_id: (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16); })
          }});
        }
        return out;
      };
    }
    if (typeof window.buyItem === "function") {
      var origBuy = window.buyItem;
      window.buyItem = function (code, itemId) { var out = origBuy.apply(this, arguments); if (out && out.ok && CONFIGURED && session && session.role === "parent") enqueue({ type: "purchase", item_id: itemId }); return out; };
    }
    if (typeof window.buyReward === "function") {
      var origBuyReward = window.buyReward;
      window.buyReward = function (code, kind, id) { var out = origBuyReward.apply(this, arguments); if (out && out.ok && CONFIGURED && session && session.role === "parent") enqueue({ type: "purchase", item_id: id }); return out; };
    }
    if (typeof window.equipItem === "function") {
      var origEquip = window.equipItem;
      window.equipItem = function (code, itemId) { var out = origEquip.apply(this, arguments); if (out && CONFIGURED && session && session.role === "parent") { var it = (typeof SHOP_ITEM === "function") ? SHOP_ITEM(itemId) : null; enqueue({ type: "equip", item_id: itemId, category: (it && (it.slot || it.cat)) || "clothes" }); } return out; };
    }
  }
  function pushState() {
    try {
      var st = (typeof S !== "undefined" && session && S.students[session.code]) || null;
      if (!st) return;
      enqueue({ type: "character", payload: { p_child_id: session.child_id, p_character_type: (st.character && st.character.gender === "girl") ? "princess" : "superhero", p_character_config: st.character || {} } });
    } catch (e) {}
  }

  loadSession();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { banner(); hook(); });
  else { banner(); hook(); }
  if (CONFIGURED && session && session.role === "parent" && session.child_id) {
    hydrateChild().then(function () { setSync("已同步 ✓"); flushQueue(false); }).catch(function () { setSync("離線：用緊本機資料"); });
  }
  window.OTSync = { configured: CONFIGURED, flush: function () { flushQueue(true); }, queueLength: function () { return queue().length; } };
})();
