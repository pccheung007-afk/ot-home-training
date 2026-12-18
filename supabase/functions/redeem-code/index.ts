// ============================================================================
// OT家居訓練 — redeem-code Edge Function
//
// 作用：家長輸入訓練碼之後，喺伺服器端驗證，成功先建立 parent_links 連結。
// 點解要 Edge Function：純 SQL / 前端查表驗證訓練碼會俾人逐個試碼、
// 枚舉其他小朋友。呢度用 service role（只存在於 Edge Function 環境，
// 永遠唔入前端）查 hash，配合失敗次數鎖定同統一錯誤訊息。
//
// 前端流程：
//   1. supabase.auth.signInAnonymously()  （拎受限 session）
//   2. supabase.functions.invoke('redeem-code', { body: { code } })
//      （SDK 會自動帶上 session JWT；本 function 保持 verify_jwt 開啟）
//   3. 成功後用 get_my_children() RPC / RLS 讀自己小朋友資料。
//
// 環境變數：
//   SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY
//     — Supabase 自動注入，唔使自己填，更加唔好抄去前端。
//   ALLOWED_ORIGINS（建議設定）— 逗號分隔，例如
//     https://pccheung007-afk.github.io
//   IP_HASH_SALT（可選）— 任意長隨機字串；唔設定就用 service role key 做鹽。
// ============================================================================

import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const IP_HASH_SALT = Deno.env.get("IP_HASH_SALT") ?? SERVICE_ROLE_KEY;
const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// 失敗鎖定：15 分鐘內，同一 IP 或同一匿名帳戶失敗 5 次就暫停兌換。
const MAX_FAILURES = 5;
const WINDOW_MINUTES = 15;
// 家長連結有效期（日）。到期後重新入訓練碼即可續期。
const LINK_DAYS = 30;

const GENERIC_ERROR = "訓練碼不正確或已過期，請檢查後再試。";

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed =
    ALLOWED_ORIGINS.length === 0 ||
    (origin !== null && ALLOWED_ORIGINS.includes(origin));
  return {
    "Access-Control-Allow-Origin": allowed && origin ? origin : "null",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function jsonResponse(
  body: unknown,
  status: number,
  origin: string | null,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// 同 schema.sql issue_training_code() 對應：
// 大寫、去分隔符；容忍抄錯 O→0、I/L→1（Crockford 慣例）。
function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (!/^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{12}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders(origin) });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, origin);
  }
  if (
    ALLOWED_ORIGINS.length > 0 &&
    (origin === null || !ALLOWED_ORIGINS.includes(origin))
  ) {
    return jsonResponse({ error: GENERIC_ERROR }, 403, origin);
  }

  // 1) 必須有登入 session（家長匿名登入或治療師帳戶都可以）。
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return jsonResponse({ error: "請先登入再輸入訓練碼。" }, 401, origin);
  }
  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: userData, error: userError } = await userClient.auth.getUser();
  const user = userData?.user;
  if (userError || !user) {
    return jsonResponse({ error: "登入已過期，請重新整理頁面再試。" }, 401, origin);
  }

  // 2) 讀取並正規化訓練碼。格式唔啱都用同一句錯誤，唔俾任何提示。
  let body: { code?: unknown; device_label?: unknown };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: GENERIC_ERROR }, 400, origin);
  }
  const code = normalizeCode(body.code);
  const deviceLabel =
    typeof body.device_label === "string"
      ? body.device_label.slice(0, 50)
      : null;

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 3) 失敗鎖定檢查（IP 只存 hash）。
  const forwardedFor = req.headers.get("x-forwarded-for") ?? "";
  const clientIp = forwardedFor.split(",")[0]?.trim() || "unknown";
  const ipHash = await sha256Hex(`${clientIp}:${IP_HASH_SALT}`);
  const windowStart = new Date(
    Date.now() - WINDOW_MINUTES * 60 * 1000,
  ).toISOString();

  const { count: ipFailures } = await admin
    .from("redeem_attempts")
    .select("id", { count: "exact", head: true })
    .eq("ip_hash", ipHash)
    .eq("success", false)
    .gte("attempted_at", windowStart);
  const { count: userFailures } = await admin
    .from("redeem_attempts")
    .select("id", { count: "exact", head: true })
    .eq("auth_user_id", user.id)
    .eq("success", false)
    .gte("attempted_at", windowStart);

  if ((ipFailures ?? 0) >= MAX_FAILURES || (userFailures ?? 0) >= MAX_FAILURES) {
    // 鎖定期間唔再記錄嘗試，避免鎖定時間無限延長。
    return jsonResponse(
      { error: "嘗試次數太多，請等 15 分鐘後再試，或聯絡治療師。" },
      429,
      origin,
    );
  }

  const recordAttempt = async (success: boolean) => {
    await admin.from("redeem_attempts").insert({
      ip_hash: ipHash,
      auth_user_id: user.id,
      success,
    });
    // 順手清理 30 日前嘅嘗試紀錄，唔使另外設定排程。
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
      .toISOString();
    await admin.from("redeem_attempts").delete().lt("attempted_at", cutoff);
  };

  if (!code) {
    await recordAttempt(false);
    return jsonResponse({ error: GENERIC_ERROR }, 400, origin);
  }

  // 4) 用 hash 查訓練碼（同 schema.sql 嘅 SHA-256 hex 一致）。
  const codeHash = await sha256Hex(code);
  const { data: trainingCode } = await admin
    .from("training_codes")
    .select("id, child_id, expires_at, revoked_at, use_count")
    .eq("code_hash", codeHash)
    .maybeSingle();

  const now = new Date();
  if (
    !trainingCode ||
    trainingCode.revoked_at !== null ||
    new Date(trainingCode.expires_at) <= now
  ) {
    await recordAttempt(false);
    return jsonResponse({ error: GENERIC_ERROR }, 400, origin);
  }

  // 5) 小朋友檔案必須生效中。
  const { data: child } = await admin
    .from("children")
    .select("id, nickname, grade, is_active")
    .eq("id", trainingCode.child_id)
    .maybeSingle();
  if (!child || !child.is_active) {
    await recordAttempt(false);
    return jsonResponse({ error: GENERIC_ERROR }, 400, origin);
  }

  // 6) 建立 / 續期家長連結。之後所有存取都靠 RLS 以 auth.uid() 判斷，
  //    呢個匿名帳戶只會睇到呢個小朋友，睇唔到其他家庭。
  const linkExpiresAt = new Date(
    now.getTime() + LINK_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const { error: linkError } = await admin.from("parent_links").upsert(
    {
      child_id: child.id,
      auth_user_id: user.id,
      training_code_id: trainingCode.id,
      device_label: deviceLabel,
      expires_at: linkExpiresAt,
      revoked_at: null,
      last_seen_at: now.toISOString(),
    },
    { onConflict: "child_id,auth_user_id" },
  );
  if (linkError) {
    console.error("parent_links upsert failed:", linkError.message);
    return jsonResponse(
      { error: "系統暫時未能處理，請稍後再試。" },
      500,
      origin,
    );
  }

  await admin
    .from("training_codes")
    .update({
      use_count: (trainingCode.use_count ?? 0) + 1,
      last_used_at: now.toISOString(),
    })
    .eq("id", trainingCode.id);

  await recordAttempt(true);

  // 只回傳呢個小朋友嘅基本資料，唔回傳任何其他家庭資訊。
  return jsonResponse(
    {
      ok: true,
      child_id: child.id,
      nickname: child.nickname,
      grade: child.grade,
      link_expires_at: linkExpiresAt,
    },
    200,
    origin,
  );
});
