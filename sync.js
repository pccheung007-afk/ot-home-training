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
      + (CONFIGURED && !session ? '<button id="ot-parent-login" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:0;background:#16a34a;color:#fff;font-weight:700">家長訓練碼登入</button>'
        + '<button id="ot-therapist-login" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:2px solid #16a34a;background:#fff;color:#166534;font-weight:700">治療師登入</button>' : "")
      + (session ? '<button id="ot-sync-now" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:0;background:#16a34a;color:#fff;font-weight:700">立即同步</button>'
        + (session.role === "therapist" ? '<button id="ot-export" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:2px solid #16a34a;background:#fff;color:#166534;font-weight:700">匯出/報告</button>' : "")
        + '<button id="ot-logout" style="min-height:40px;padding:.3rem .8rem;border-radius:999px;border:0;background:#e5e7eb;color:#374151;font-weight:700">登出雲端</button>' : "");
    var pl = $("ot-parent-login"); if (pl) pl.onclick = parentLogin;
    var tl = $("ot-therapist-login"); if (tl) tl.onclick = therapistLogin;
    var sn = $("ot-sync-now"); if (sn) sn.onclick = function () { flushQueue(true); };
    var ex = $("ot-export"); if (ex) ex.onclick = therapistExport;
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
        saveSession(); setSync("治療師已登入 ✓");
      }).catch(function (e) { session = null; setSync("登入失敗"); window.alert("治療師登入失敗：" + e.message); });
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
