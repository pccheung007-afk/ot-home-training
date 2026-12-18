-- ============================================================================
-- OT家居訓練 (OT Play) — Supabase 後端 schema
-- 香港 K1–K3 家居訓練：31 個遊戲 + 14 個家居活動，Level 1–5
--
-- 使用方法：Supabase Dashboard → SQL Editor → 貼上全檔 → Run。
-- 本檔設計為可重複執行（idempotent）：重貼一次不會刪資料，
-- 但 policy / function / view 會以本檔版本為準重新建立。
--
-- 安全設計總覽（重要，先讀）：
--   1. 治療師：Supabase Auth 電郵帳戶 + public.profiles 入面 role='therapist'
--      先算治療師。自己註冊一個電郵帳戶並不會自動得到任何權限。
--   2. 家長：用訓練碼登入。前端「絕對唔可以直接查 training_codes 表」
--      去驗證訓練碼——咁做等於俾人逐個試碼、枚舉其他小朋友。
--      正確流程（見 functions/redeem-code/index.ts）：
--        a. 前端先做 Supabase 匿名登入 (signInAnonymously)，拎一個受限 session；
--        b. 前端將訓練碼交俾 Edge Function redeem-code；
--        c. Edge Function（喺伺服器端、用 service role）將訓練碼 hash 後
--           同 training_codes.code_hash 比對，檢查到期 / 撤銷 / 失敗次數鎖定；
--        d. 成功先喺 parent_links 建立「呢個匿名帳戶 ↔ 呢個小朋友」嘅連結，
--           連結 30 日到期，之後所有讀寫都靠 RLS 以 auth.uid() 判斷。
--      純 SQL 做唔到「驗證訓練碼後發出受限 session」呢一步，所以必須有
--      Edge Function；本檔只負責資料表、RLS 同 RPC。
--   3. 訓練碼只儲存 SHA-256 hash，唔存明文。明文只喺 issue_training_code()
--      發出嗰一刻回傳一次，之後任何人都查唔返（包括治療師）。
--      訓練碼係 12 個字元、Crockford Base32（32 個符號），即 60-bit 隨機量，
--      就算 hash 外洩都唔可行暴力破解；再加埋到期、撤銷同失敗鎖定。
--   4. 小朋友只存暱稱 + 年級 (K1/K2/K3)。唔收集全名、出生日期、學校。
--      暱稱同備註欄位都唔好填真名或其他可識別資料。
--   5. 所有表開啟 RLS；未登入嘅 anon role 冇任何表權限。
--      試玩模式純前端運行，唔寫任何紀錄（前端責任，見 SETUP.md）。
--   6. 前端只可以放 Project URL + publishable key。
--      service role / secret key 同資料庫密碼永遠唔可以入前端或 GitHub。
-- ============================================================================

-- pgcrypto：只用嚟產生訓練碼嘅隨機 bytes (gen_random_bytes)。
-- Supabase 慣例將 extension 放喺 extensions schema。
create extension if not exists pgcrypto with schema extensions;

-- private schema：放 RLS helper function，唔會經 PostgREST API 暴露。
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- ============================================================================
-- 資料表
-- ============================================================================

-- 治療師檔案。id 對應 Supabase Auth 用戶。
-- 只有 role='therapist' 且 is_active 先有治療師權限；
-- 新行要由管理員喺 SQL Editor 手動加入（見 SETUP.md 步驟 3），
-- 唔設自動 trigger，避免任何人註冊完就變治療師。
create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  role         text not null default 'therapist' check (role = 'therapist'),
  display_name text check (display_name is null or char_length(display_name) between 1 and 50),
  is_active    boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- 小朋友：只存暱稱 + 年級。therapist_id 係負責治療師。
create table if not exists public.children (
  id           uuid primary key default gen_random_uuid(),
  therapist_id uuid not null references public.profiles (id) on delete restrict,
  nickname     text not null check (char_length(btrim(nickname)) between 1 and 20),
  grade        text not null check (grade in ('K1', 'K2', 'K3')),
  -- 治療目標代號清單（例如前端 GOALS 索引），只存代號，唔存自由文字評估。
  goals        jsonb not null default '[]'::jsonb
                 check (jsonb_typeof(goals) = 'array' and pg_column_size(goals) < 2048),
  is_active    boolean not null default true,
  archived_at  timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check ((is_active and archived_at is null) or (not is_active))
);
create index if not exists children_therapist_idx on public.children (therapist_id);

-- 治療師私人備註：家長完全睇唔到（獨立表 + 獨立 policy）。
-- 仍然唔好填全名 / 出生日期 / 學校等可識別資料。
create table if not exists public.child_private_notes (
  id           uuid primary key default gen_random_uuid(),
  child_id     uuid not null references public.children (id) on delete cascade,
  therapist_id uuid not null references public.profiles (id) on delete restrict,
  note         text not null check (char_length(note) between 1 and 2000),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists child_private_notes_child_idx
  on public.child_private_notes (child_id, created_at desc);

-- 訓練碼：只存 hash。一個小朋友可以有多個碼（例如爸爸、媽媽各一個），
-- 每個碼可獨立到期 / 撤銷。code_hint 只係尾兩字，方便治療師分辨邊個碼，
-- 唔足以還原訓練碼。
create table if not exists public.training_codes (
  id           uuid primary key default gen_random_uuid(),
  child_id     uuid not null references public.children (id) on delete cascade,
  code_hash    text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  code_hint    text not null check (char_length(code_hint) = 2),
  label        text check (label is null or char_length(label) <= 50),
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  use_count    integer not null default 0 check (use_count >= 0),
  last_used_at timestamptz,
  created_by   uuid references public.profiles (id) on delete set null,
  created_at   timestamptz not null default now()
);
create index if not exists training_codes_child_idx on public.training_codes (child_id);

-- 家長連結：訓練碼驗證成功後，由 Edge Function (service role) 建立。
-- auth_user_id 通常係家長裝置上嘅匿名 Auth 帳戶。
-- 連結有到期日（預設 30 日），到期後家長重新入訓練碼即可續期；
-- 治療師亦可隨時撤銷（revoked_at）。
create table if not exists public.parent_links (
  id               uuid primary key default gen_random_uuid(),
  child_id         uuid not null references public.children (id) on delete cascade,
  auth_user_id     uuid not null references auth.users (id) on delete cascade,
  training_code_id uuid references public.training_codes (id) on delete set null,
  device_label     text check (device_label is null or char_length(device_label) <= 50),
  expires_at       timestamptz not null,
  revoked_at       timestamptz,
  last_seen_at     timestamptz,
  created_at       timestamptz not null default now(),
  unique (child_id, auth_user_id)
);
create index if not exists parent_links_auth_idx on public.parent_links (auth_user_id);
create index if not exists parent_links_child_idx on public.parent_links (child_id);

-- 每週功課指派：邊個活動、目標 Level、每週幾次。
create table if not exists public.assignments (
  id                uuid primary key default gen_random_uuid(),
  child_id          uuid not null references public.children (id) on delete cascade,
  activity_id       text not null check (activity_id ~ '^[a-z][a-z0-9_-]{1,31}$'),
  domain            text not null check (char_length(domain) between 1 and 80),
  target_level      integer not null default 1 check (target_level between 1 and 5),
  sessions_per_week integer not null default 3 check (sessions_per_week between 1 and 14),
  sort_order        integer not null default 0,
  starts_on         date,
  ends_on           date,
  is_active         boolean not null default true,
  created_by        uuid references public.profiles (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (ends_on is null or starts_on is null or ends_on >= starts_on)
);
-- 同一小朋友、同一活動，同時只可以有一個生效中嘅指派。
create unique index if not exists assignments_one_active_idx
  on public.assignments (child_id, activity_id) where is_active;
create index if not exists assignments_child_idx on public.assignments (child_id, is_active);

-- 訓練紀錄。client_record_id 由前端產生 UUID，
-- (child_id, client_record_id) 唯一，令離線重傳 / 重複提交唔會重複入帳。
-- 只可以經 submit_training_record() RPC 寫入（見下），唔俾直接 INSERT。
create table if not exists public.training_records (
  id                uuid primary key default gen_random_uuid(),
  child_id          uuid not null references public.children (id) on delete cascade,
  assignment_id     uuid references public.assignments (id) on delete set null,
  activity_id       text not null check (activity_id ~ '^[a-z][a-z0-9_-]{1,31}$'),
  domain            text not null check (char_length(domain) between 1 and 80),
  level_start       integer not null check (level_start between 1 and 5),
  level_end         integer not null check (level_end between 1 and 5),
  duration_sec      integer not null check (duration_sec between 0 and 7200),
  accuracy          numeric(5, 2) check (accuracy is null or accuracy between 0 and 100),
  hints_used        integer not null default 0 check (hints_used between 0 and 999),
  completed         boolean not null default true,
  coins_awarded     integer not null default 0 check (coins_awarded between 0 and 50),
  detail            jsonb not null default '{}'::jsonb
                      check (jsonb_typeof(detail) = 'object' and pg_column_size(detail) < 8192),
  completed_at      timestamptz not null default now(),
  client_record_id  uuid not null,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  unique (child_id, client_record_id)
);
create index if not exists training_records_child_time_idx
  on public.training_records (child_id, completed_at desc);
create index if not exists training_records_child_domain_idx
  on public.training_records (child_id, domain, completed_at desc);

-- 小朋友狀態：金幣、角色、商店已擁有 / 已裝備、各活動目前 Level。
-- 只可以經 RPC 修改（submit / purchase / equip / set_character / adjust_coins），
-- 唔俾前端直接 UPDATE，避免家長端任意改金幣。
create table if not exists public.child_state (
  child_id        uuid primary key references public.children (id) on delete cascade,
  coins           integer not null default 0 check (coins >= 0),
  character_type  text not null default 'superhero'
                    check (character_type in ('superhero', 'princess')),
  character_config jsonb not null default '{}'::jsonb
                    check (jsonb_typeof(character_config) = 'object'
                           and pg_column_size(character_config) < 4096),
  owned_items     text[] not null default '{}',
  equipped_items  jsonb not null default '{}'::jsonb
                    check (jsonb_typeof(equipped_items) = 'object'),
  activity_levels jsonb not null default '{}'::jsonb
                    check (jsonb_typeof(activity_levels) = 'object'),
  version         integer not null default 1 check (version >= 1),
  updated_by      uuid references auth.users (id) on delete set null,
  updated_at      timestamptz not null default now()
);

-- 商店目錄：價錢以伺服器呢張表為準，前端傳嚟嘅價錢一律唔信。
-- character_scope 區分超級英雄 / 公主專屬或通用。
create table if not exists public.shop_items (
  id              text primary key check (id ~ '^[a-z][a-z0-9_-]{1,63}$'),
  name            text not null check (char_length(name) between 1 and 50),
  category        text not null check (char_length(category) between 1 and 30),
  price_coins     integer not null check (price_coins between 0 and 100000),
  character_scope text not null default 'any'
                    check (character_scope in ('any', 'superhero', 'princess')),
  sort_order      integer not null default 0,
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- 訓練碼兌換嘗試紀錄：只供 Edge Function (service role) 用嚟做失敗鎖定。
-- IP 只存 hash，唔存原始 IP。authenticated / anon 冇任何權限。
create table if not exists public.redeem_attempts (
  id           uuid primary key default gen_random_uuid(),
  ip_hash      text not null,
  auth_user_id uuid references auth.users (id) on delete set null,
  success      boolean not null,
  attempted_at timestamptz not null default now()
);
create index if not exists redeem_attempts_ip_time_idx
  on public.redeem_attempts (ip_hash, attempted_at desc);
create index if not exists redeem_attempts_user_time_idx
  on public.redeem_attempts (auth_user_id, attempted_at desc);

-- 稽核紀錄：發碼、撤銷、匯出、刪除、調整金幣等敏感動作。
-- details 唔好放暱稱以外嘅可識別資料；刪除小朋友後 child_id 會變 null。
create table if not exists public.audit_events (
  id         uuid primary key default gen_random_uuid(),
  actor_id   uuid references auth.users (id) on delete set null,
  child_id   uuid references public.children (id) on delete set null,
  action     text not null check (char_length(action) between 1 and 50),
  details    jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now()
);
create index if not exists audit_events_actor_time_idx
  on public.audit_events (actor_id, created_at desc);

-- ============================================================================
-- Helper functions（private schema，security definer 避免 RLS 遞迴）
-- ============================================================================

create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at before update on public.profiles
  for each row execute function private.set_updated_at();
drop trigger if exists children_set_updated_at on public.children;
create trigger children_set_updated_at before update on public.children
  for each row execute function private.set_updated_at();
drop trigger if exists child_private_notes_set_updated_at on public.child_private_notes;
create trigger child_private_notes_set_updated_at before update on public.child_private_notes
  for each row execute function private.set_updated_at();
drop trigger if exists assignments_set_updated_at on public.assignments;
create trigger assignments_set_updated_at before update on public.assignments
  for each row execute function private.set_updated_at();
drop trigger if exists shop_items_set_updated_at on public.shop_items;
create trigger shop_items_set_updated_at before update on public.shop_items
  for each row execute function private.set_updated_at();

-- 新增小朋友時自動建立 child_state 行。
create or replace function private.create_child_state()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.child_state (child_id) values (new.id)
  on conflict (child_id) do nothing;
  return new;
end;
$$;

drop trigger if exists children_create_state on public.children;
create trigger children_create_state after insert on public.children
  for each row execute function private.create_child_state();

-- 目前登入者係咪生效中嘅治療師。
create or replace function private.is_therapist()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'therapist' and p.is_active
  );
$$;

-- 目前登入者係咪呢個小朋友嘅負責治療師。
create or replace function private.is_child_therapist(p_child_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.children c
    join public.profiles p on p.id = c.therapist_id
    where c.id = p_child_id
      and c.therapist_id = auth.uid()
      and p.role = 'therapist' and p.is_active
  );
$$;

-- 目前登入者係咪經訓練碼連結、且連結未到期未撤銷嘅家長。
create or replace function private.is_linked_parent(p_child_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.parent_links l
    where l.child_id = p_child_id
      and l.auth_user_id = auth.uid()
      and l.revoked_at is null
      and l.expires_at > now()
  );
$$;

-- 可以存取呢個小朋友嘅資料：負責治療師 或 已連結家長。
create or replace function private.can_access_child(p_child_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_child_therapist(p_child_id)
      or private.is_linked_parent(p_child_id);
$$;

-- 稽核紀錄（只供 RPC 內部呼叫，唔開放俾前端直接寫）。
create or replace function private.log_audit(p_action text, p_child_id uuid, p_details jsonb)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_events (actor_id, child_id, action, details)
  values (auth.uid(), p_child_id, p_action, coalesce(p_details, '{}'::jsonb));
$$;

revoke all on function private.set_updated_at() from public, anon, authenticated;
revoke all on function private.create_child_state() from public, anon, authenticated;
revoke all on function private.log_audit(text, uuid, jsonb) from public, anon, authenticated;
revoke all on function private.is_therapist() from public, anon;
revoke all on function private.is_child_therapist(uuid) from public, anon;
revoke all on function private.is_linked_parent(uuid) from public, anon;
revoke all on function private.can_access_child(uuid) from public, anon;
grant execute on function private.is_therapist() to authenticated;
grant execute on function private.is_child_therapist(uuid) to authenticated;
grant execute on function private.is_linked_parent(uuid) to authenticated;
grant execute on function private.can_access_child(uuid) to authenticated;

-- ============================================================================
-- Row Level Security：全表開啟
-- ============================================================================

alter table public.profiles            enable row level security;
alter table public.children            enable row level security;
alter table public.child_private_notes enable row level security;
alter table public.training_codes      enable row level security;
alter table public.parent_links        enable row level security;
alter table public.assignments         enable row level security;
alter table public.training_records    enable row level security;
alter table public.child_state         enable row level security;
alter table public.shop_items          enable row level security;
alter table public.redeem_attempts     enable row level security;
alter table public.audit_events        enable row level security;

-- profiles：只睇到 / 改到自己嗰行；改名以外嘅欄位靠 column grant 鎖住（見下）。
-- 新增治療師行唔經 API，只經 SQL Editor（service role / postgres）。
drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select to authenticated using (id = auth.uid());
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- children：負責治療師或已連結家長可讀；只有負責治療師可改。
-- 新增 / 刪除只經 RPC（create_child / delete_child），唔開直接 insert/delete policy。
drop policy if exists children_select_access on public.children;
create policy children_select_access on public.children
  for select to authenticated using (private.can_access_child(id));
drop policy if exists children_update_therapist on public.children;
create policy children_update_therapist on public.children
  for update to authenticated
  using (private.is_child_therapist(id))
  with check (private.is_child_therapist(id) and therapist_id = auth.uid());

-- 私人備註：只有負責治療師。
drop policy if exists child_private_notes_all_therapist on public.child_private_notes;
create policy child_private_notes_all_therapist on public.child_private_notes
  for all to authenticated
  using (private.is_child_therapist(child_id))
  with check (private.is_child_therapist(child_id) and therapist_id = auth.uid());

-- training_codes：只有負責治療師可讀（而且 column grant 唔俾讀 code_hash）。
-- 家長 / anon 完全冇 policy，即係查唔到任何行——訓練碼驗證只喺 Edge Function 做。
drop policy if exists training_codes_select_therapist on public.training_codes;
create policy training_codes_select_therapist on public.training_codes
  for select to authenticated using (private.is_child_therapist(child_id));

-- parent_links：治療師睇自己小朋友嘅連結；家長只睇自己嗰啲連結。
-- 建立 / 撤銷經 Edge Function 或 RPC，唔開直接寫入 policy。
drop policy if exists parent_links_select on public.parent_links;
create policy parent_links_select on public.parent_links
  for select to authenticated
  using (auth_user_id = auth.uid() or private.is_child_therapist(child_id));

-- assignments：可存取者可讀；只有負責治療師可增刪改。
drop policy if exists assignments_select_access on public.assignments;
create policy assignments_select_access on public.assignments
  for select to authenticated using (private.can_access_child(child_id));
drop policy if exists assignments_insert_therapist on public.assignments;
create policy assignments_insert_therapist on public.assignments
  for insert to authenticated
  with check (private.is_child_therapist(child_id) and created_by = auth.uid());
drop policy if exists assignments_update_therapist on public.assignments;
create policy assignments_update_therapist on public.assignments
  for update to authenticated
  using (private.is_child_therapist(child_id))
  with check (private.is_child_therapist(child_id));
drop policy if exists assignments_delete_therapist on public.assignments;
create policy assignments_delete_therapist on public.assignments
  for delete to authenticated using (private.is_child_therapist(child_id));

-- training_records：可存取者可讀；只有負責治療師可刪（修正誤入紀錄）。
-- 寫入只經 submit_training_record() RPC，唔開 insert/update policy。
drop policy if exists training_records_select_access on public.training_records;
create policy training_records_select_access on public.training_records
  for select to authenticated using (private.can_access_child(child_id));
drop policy if exists training_records_delete_therapist on public.training_records;
create policy training_records_delete_therapist on public.training_records
  for delete to authenticated using (private.is_child_therapist(child_id));

-- child_state：可存取者可讀；寫入只經 RPC。
drop policy if exists child_state_select_access on public.child_state;
create policy child_state_select_access on public.child_state
  for select to authenticated using (private.can_access_child(child_id));

-- shop_items：登入者可讀生效中商品；治療師可管理目錄
-- （多治療師共用同一目錄；如需分開，之後再加 therapist_id 欄位）。
drop policy if exists shop_items_select on public.shop_items;
create policy shop_items_select on public.shop_items
  for select to authenticated using (is_active or private.is_therapist());
drop policy if exists shop_items_write_therapist on public.shop_items;
create policy shop_items_write_therapist on public.shop_items
  for all to authenticated
  using (private.is_therapist()) with check (private.is_therapist());

-- redeem_attempts：故意唔開任何 policy。只有 service role（Edge Function）存取到。
-- audit_events：治療師只睇自己嘅稽核紀錄。
drop policy if exists audit_events_select_own on public.audit_events;
create policy audit_events_select_own on public.audit_events
  for select to authenticated using (actor_id = auth.uid() and private.is_therapist());

-- ============================================================================
-- 權限收緊：先全部收回，再逐項俾最小權限
-- （Supabase 預設會俾 anon / authenticated 幾多權限，必須明確收回。）
-- ============================================================================

revoke all on table public.profiles            from public, anon, authenticated;
revoke all on table public.children            from public, anon, authenticated;
revoke all on table public.child_private_notes from public, anon, authenticated;
revoke all on table public.training_codes      from public, anon, authenticated;
revoke all on table public.parent_links        from public, anon, authenticated;
revoke all on table public.assignments         from public, anon, authenticated;
revoke all on table public.training_records    from public, anon, authenticated;
revoke all on table public.child_state         from public, anon, authenticated;
revoke all on table public.shop_items          from public, anon, authenticated;
revoke all on table public.redeem_attempts     from public, anon, authenticated;
revoke all on table public.audit_events        from public, anon, authenticated;

grant select on table public.profiles to authenticated;
grant update (display_name) on table public.profiles to authenticated;

grant select on table public.children to authenticated;
grant update (nickname, grade, goals, is_active, archived_at) on table public.children to authenticated;

grant select, insert, update, delete on table public.child_private_notes to authenticated;

-- 注意：唔俾 code_hash 欄位，治療師經 API 都讀唔到 hash。
grant select (id, child_id, code_hint, label, expires_at, revoked_at,
              use_count, last_used_at, created_by, created_at)
  on table public.training_codes to authenticated;

grant select on table public.parent_links to authenticated;
grant select, insert, update, delete on table public.assignments to authenticated;
grant select, delete on table public.training_records to authenticated;
grant select on table public.child_state to authenticated;
grant select, insert, update, delete on table public.shop_items to authenticated;
grant select on table public.audit_events to authenticated;
-- redeem_attempts：唔俾任何 grant。

-- 之後新建嘅表 / function 預設唔好自動開放（只影響將來物件）。
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

-- ============================================================================
-- RPC：小朋友建立 / 訓練碼發出與撤銷 / 家長連結管理
-- 全部 security definer + search_path=''，函數內逐項檢查權限。
-- 只俾 authenticated 執行；anon 唔可以叫任何 RPC。
-- ============================================================================

-- 治療師建立小朋友（只填暱稱 + 年級）。回傳 child_id。
create or replace function public.create_child(p_nickname text, p_grade text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_child_id uuid;
begin
  if not private.is_therapist() then
    raise exception '只有治療師可以建立小朋友檔案' using errcode = '42501';
  end if;
  if p_grade not in ('K1', 'K2', 'K3') then
    raise exception '年級只可以係 K1 / K2 / K3';
  end if;
  if char_length(btrim(coalesce(p_nickname, ''))) not between 1 and 20 then
    raise exception '暱稱長度要 1–20 字（唔好填全名）';
  end if;

  insert into public.children (therapist_id, nickname, grade)
  values (auth.uid(), btrim(p_nickname), p_grade)
  returning id into v_child_id;

  perform private.log_audit('create_child', v_child_id,
    jsonb_build_object('grade', p_grade));
  return v_child_id;
end;
$$;

-- 發出訓練碼。明文只喺呢度回傳一次，資料庫只存 SHA-256 hash。
-- 格式 XXXX-XXXX-XXXX（12 字元 Crockford Base32，60-bit 隨機量）。
-- p_revoke_existing=true 時，同時撤銷呢個小朋友所有舊碼（換碼情境）。
create or replace function public.issue_training_code(
  p_child_id uuid,
  p_label text default null,
  p_expires_days integer default 90,
  p_revoke_existing boolean default false
)
returns table (out_training_code text, out_code_id uuid, out_expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- Crockford Base32：唔用 I / L / O / U，減少抄錯。
  v_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_raw text;
  v_hash text;
  v_bytes bytea;
  v_i integer;
  v_attempt integer;
  v_code_id uuid;
  v_expires timestamptz;
begin
  if not private.is_child_therapist(p_child_id) then
    raise exception '只有負責治療師可以發出訓練碼' using errcode = '42501';
  end if;
  if p_expires_days not between 1 and 365 then
    raise exception '訓練碼有效期要 1–365 日';
  end if;
  if exists (select 1 from public.children c
             where c.id = p_child_id and not c.is_active) then
    raise exception '呢個小朋友檔案已停用，唔可以發碼';
  end if;

  if p_revoke_existing then
    update public.training_codes tc
    set revoked_at = now()
    where tc.child_id = p_child_id and tc.revoked_at is null;
  end if;

  v_expires := now() + make_interval(days => p_expires_days);

  -- 32 個符號啱啱整除 256，byte % 32 冇偏差；撞 hash 機會極低，重試 5 次。
  for v_attempt in 1..5 loop
    v_bytes := extensions.gen_random_bytes(12);
    v_raw := '';
    for v_i in 0..11 loop
      v_raw := v_raw || substr(v_alphabet, (get_byte(v_bytes, v_i) % 32) + 1, 1);
    end loop;
    -- Edge Function 必須用同一方法 hash：SHA-256(UTF-8 大寫、無分隔符嘅碼) 嘅 hex。
    v_hash := encode(sha256(convert_to(v_raw, 'UTF8')), 'hex');
    begin
      insert into public.training_codes
        (child_id, code_hash, code_hint, label, expires_at, created_by)
      values
        (p_child_id, v_hash, right(v_raw, 2),
         nullif(btrim(coalesce(p_label, '')), ''), v_expires, auth.uid())
      returning id into v_code_id;
      exit;
    exception when unique_violation then
      v_code_id := null;
    end;
  end loop;
  if v_code_id is null then
    raise exception '產生訓練碼失敗，請再試一次';
  end if;

  perform private.log_audit('issue_training_code', p_child_id,
    jsonb_build_object('code_id', v_code_id, 'expires_at', v_expires,
                       'revoked_existing', p_revoke_existing));

  out_training_code := substr(v_raw, 1, 4) || '-' || substr(v_raw, 5, 4)
                       || '-' || substr(v_raw, 9, 4);
  out_code_id := v_code_id;
  out_expires_at := v_expires;
  return next;
end;
$$;

-- 撤銷訓練碼。預設同時撤銷經呢個碼建立嘅家長連結（即時踢走已登入裝置）。
create or replace function public.revoke_training_code(
  p_code_id uuid,
  p_revoke_links boolean default true
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_child_id uuid;
begin
  select tc.child_id into v_child_id
  from public.training_codes tc where tc.id = p_code_id;
  if v_child_id is null or not private.is_child_therapist(v_child_id) then
    raise exception '搵唔到訓練碼，或者你唔係負責治療師' using errcode = '42501';
  end if;

  update public.training_codes tc
  set revoked_at = coalesce(tc.revoked_at, now())
  where tc.id = p_code_id;

  if p_revoke_links then
    update public.parent_links l
    set revoked_at = coalesce(l.revoked_at, now())
    where l.training_code_id = p_code_id and l.revoked_at is null;
  end if;

  perform private.log_audit('revoke_training_code', v_child_id,
    jsonb_build_object('code_id', p_code_id, 'revoked_links', p_revoke_links));
  return true;
end;
$$;

-- 治療師撤銷某個家長裝置連結（訓練碼本身唔受影響）。
create or replace function public.revoke_parent_link(p_link_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_child_id uuid;
begin
  select l.child_id into v_child_id
  from public.parent_links l where l.id = p_link_id;
  if v_child_id is null or not private.is_child_therapist(v_child_id) then
    raise exception '搵唔到家長連結，或者你唔係負責治療師' using errcode = '42501';
  end if;

  update public.parent_links l
  set revoked_at = coalesce(l.revoked_at, now())
  where l.id = p_link_id;

  perform private.log_audit('revoke_parent_link', v_child_id,
    jsonb_build_object('link_id', p_link_id));
  return true;
end;
$$;

-- 家長主動解除自己呢部裝置嘅連結（例如換手機前登出）。
create or replace function public.unlink_my_device(p_child_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.parent_links l
  where l.child_id = p_child_id and l.auth_user_id = auth.uid();
  return found;
end;
$$;

-- 前端登入後第一步：列出我存取到嘅小朋友（治療師=自己管理嘅；家長=已連結嘅）。
create or replace function public.get_my_children()
returns table (
  out_child_id uuid,
  out_nickname text,
  out_grade text,
  out_access_role text,
  out_coins integer,
  out_character_type text,
  out_is_active boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select c.id, c.nickname, c.grade,
         case when c.therapist_id = auth.uid() then 'therapist' else 'parent' end,
         coalesce(s.coins, 0), coalesce(s.character_type, 'superhero'),
         c.is_active
  from public.children c
  left join public.child_state s on s.child_id = c.id
  where private.can_access_child(c.id)
  order by c.created_at;
$$;

-- ============================================================================
-- RPC：提交訓練紀錄 / 金幣 / 商店 / 角色
-- 金幣規則喺伺服器執行：每筆最多 50、每日（香港時間）最多 300、
-- 未完成唔派金幣、重複 client_record_id 唔重複派。
-- ============================================================================

create or replace function public.submit_training_record(
  p_child_id uuid,
  p_client_record_id uuid,
  p_activity_id text,
  p_domain text,
  p_level_start integer,
  p_level_end integer,
  p_duration_sec integer,
  p_accuracy numeric default null,
  p_hints_used integer default 0,
  p_completed boolean default true,
  p_coins_earned integer default 0,
  p_assignment_id uuid default null,
  p_completed_at timestamptz default now(),
  p_detail jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_record_id uuid;
  v_today_coins integer;
  v_awarded integer := 0;
  v_balance integer;
  v_hk_date date;
begin
  if not private.can_access_child(p_child_id) then
    raise exception '你冇權為呢個小朋友提交紀錄' using errcode = '42501';
  end if;
  if p_client_record_id is null then
    raise exception 'client_record_id 唔可以空';
  end if;
  if p_activity_id !~ '^[a-z][a-z0-9_-]{1,31}$' then
    raise exception 'activity_id 格式唔正確';
  end if;
  if char_length(coalesce(p_domain, '')) not between 1 and 80 then
    raise exception 'domain 唔可以空';
  end if;
  if p_level_start not between 1 and 5 or p_level_end not between 1 and 5 then
    raise exception 'Level 只可以係 1–5';
  end if;
  if p_duration_sec not between 0 and 7200 then
    raise exception 'duration_sec 超出合理範圍';
  end if;
  if p_accuracy is not null and p_accuracy not between 0 and 100 then
    raise exception 'accuracy 只可以係 0–100';
  end if;
  if coalesce(p_hints_used, 0) not between 0 and 999 then
    raise exception 'hints_used 超出合理範圍';
  end if;
  -- 容許裝置時鐘少少偏差同離線補傳（最多 180 日前），但唔俾填未來時間刷紀錄。
  if p_completed_at > now() + interval '5 minutes'
     or p_completed_at < now() - interval '180 days' then
    raise exception 'completed_at 超出合理範圍';
  end if;
  if jsonb_typeof(coalesce(p_detail, '{}'::jsonb)) <> 'object' then
    raise exception 'detail 要係 JSON object';
  end if;
  if exists (select 1 from public.children c
             where c.id = p_child_id and not c.is_active) then
    raise exception '呢個小朋友檔案已停用，唔可以提交新紀錄';
  end if;
  if p_assignment_id is not null and not exists (
    select 1 from public.assignments a
    where a.id = p_assignment_id and a.child_id = p_child_id
  ) then
    raise exception 'assignment 唔屬於呢個小朋友';
  end if;

  -- 金幣上限（伺服器決定，唔信前端數字）。
  if coalesce(p_completed, true) then
    v_hk_date := (p_completed_at at time zone 'Asia/Hong_Kong')::date;
    select coalesce(sum(r.coins_awarded), 0) into v_today_coins
    from public.training_records r
    where r.child_id = p_child_id
      and (r.completed_at at time zone 'Asia/Hong_Kong')::date = v_hk_date;
    v_awarded := least(greatest(coalesce(p_coins_earned, 0), 0), 50,
                       greatest(300 - v_today_coins, 0));
  end if;

  insert into public.training_records (
    child_id, assignment_id, activity_id, domain,
    level_start, level_end, duration_sec, accuracy, hints_used,
    completed, coins_awarded, detail, completed_at,
    client_record_id, created_by
  ) values (
    p_child_id, p_assignment_id, p_activity_id, p_domain,
    p_level_start, p_level_end, p_duration_sec, p_accuracy,
    coalesce(p_hints_used, 0), coalesce(p_completed, true), v_awarded,
    coalesce(p_detail, '{}'::jsonb), p_completed_at,
    p_client_record_id, auth.uid()
  )
  on conflict (child_id, client_record_id) do nothing
  returning id into v_record_id;

  if v_record_id is null then
    -- 重複提交：回傳原有紀錄，唔重複派金幣、唔改 Level。
    select r.id, r.coins_awarded into v_record_id, v_awarded
    from public.training_records r
    where r.child_id = p_child_id and r.client_record_id = p_client_record_id;
    select s.coins into v_balance from public.child_state s where s.child_id = p_child_id;
    return jsonb_build_object(
      'record_id', v_record_id, 'inserted', false,
      'coins_awarded', v_awarded, 'coins_balance', coalesce(v_balance, 0));
  end if;

  insert into public.child_state (child_id) values (p_child_id)
  on conflict (child_id) do nothing;

  update public.child_state s
  set coins = s.coins + v_awarded,
      activity_levels = jsonb_set(s.activity_levels,
                                  array[p_activity_id],
                                  to_jsonb(p_level_end), true),
      version = s.version + 1,
      updated_by = auth.uid(),
      updated_at = now()
  where s.child_id = p_child_id
  returning s.coins into v_balance;

  return jsonb_build_object(
    'record_id', v_record_id, 'inserted', true,
    'coins_awarded', v_awarded, 'coins_balance', coalesce(v_balance, 0));
end;
$$;

-- 買商店物品：價錢查 shop_items，唔信前端；扣金幣同入袋喺同一交易完成。
create or replace function public.purchase_shop_item(p_child_id uuid, p_item_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item public.shop_items%rowtype;
  v_state public.child_state%rowtype;
begin
  if not private.can_access_child(p_child_id) then
    raise exception '你冇權存取呢個小朋友嘅狀態' using errcode = '42501';
  end if;
  select i.* into v_item from public.shop_items i
  where i.id = p_item_id and i.is_active;
  if not found then
    raise exception '商店冇呢件物品';
  end if;

  insert into public.child_state (child_id) values (p_child_id)
  on conflict (child_id) do nothing;
  select s.* into v_state from public.child_state s
  where s.child_id = p_child_id for update;

  if v_item.character_scope <> 'any'
     and v_item.character_scope <> v_state.character_type then
    raise exception '呢件物品唔適合目前角色';
  end if;
  if p_item_id = any (v_state.owned_items) then
    raise exception '已經擁有呢件物品';
  end if;
  if v_state.coins < v_item.price_coins then
    raise exception '金幣唔夠';
  end if;

  update public.child_state s
  set coins = s.coins - v_item.price_coins,
      owned_items = array_append(s.owned_items, p_item_id),
      version = s.version + 1,
      updated_by = auth.uid(),
      updated_at = now()
  where s.child_id = p_child_id
  returning s.* into v_state;

  return to_jsonb(v_state);
end;
$$;

-- 裝備 / 卸下物品。p_item_id 傳 null 即卸下該 category。
create or replace function public.equip_item(
  p_child_id uuid, p_category text, p_item_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item public.shop_items%rowtype;
  v_state public.child_state%rowtype;
begin
  if not private.can_access_child(p_child_id) then
    raise exception '你冇權存取呢個小朋友嘅狀態' using errcode = '42501';
  end if;
  if char_length(coalesce(p_category, '')) not between 1 and 30 then
    raise exception 'category 唔正確';
  end if;

  insert into public.child_state (child_id) values (p_child_id)
  on conflict (child_id) do nothing;
  select s.* into v_state from public.child_state s
  where s.child_id = p_child_id for update;

  if p_item_id is null then
    update public.child_state s
    set equipped_items = s.equipped_items - p_category,
        version = s.version + 1, updated_by = auth.uid(), updated_at = now()
    where s.child_id = p_child_id
    returning s.* into v_state;
    return to_jsonb(v_state);
  end if;

  select i.* into v_item from public.shop_items i where i.id = p_item_id;
  if not found or v_item.category <> p_category then
    raise exception '物品同 category 唔對應';
  end if;
  if not (p_item_id = any (v_state.owned_items)) then
    raise exception '未擁有呢件物品，唔可以裝備';
  end if;
  if v_item.character_scope <> 'any'
     and v_item.character_scope <> v_state.character_type then
    raise exception '呢件物品唔適合目前角色';
  end if;

  update public.child_state s
  set equipped_items = jsonb_set(s.equipped_items, array[p_category],
                                 to_jsonb(p_item_id), true),
      version = s.version + 1, updated_by = auth.uid(), updated_at = now()
  where s.child_id = p_child_id
  returning s.* into v_state;
  return to_jsonb(v_state);
end;
$$;

-- 轉角色（超級英雄 / 公主）同外觀設定。轉角色後唔啱用嘅裝備會自動卸下。
create or replace function public.set_character(
  p_child_id uuid, p_character_type text, p_character_config jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.child_state%rowtype;
begin
  if not private.can_access_child(p_child_id) then
    raise exception '你冇權存取呢個小朋友嘅狀態' using errcode = '42501';
  end if;
  if p_character_type not in ('superhero', 'princess') then
    raise exception 'character_type 只可以係 superhero / princess';
  end if;
  if jsonb_typeof(coalesce(p_character_config, '{}'::jsonb)) <> 'object' then
    raise exception 'character_config 要係 JSON object';
  end if;

  insert into public.child_state (child_id) values (p_child_id)
  on conflict (child_id) do nothing;

  update public.child_state s
  set character_type = p_character_type,
      character_config = coalesce(p_character_config, '{}'::jsonb),
      equipped_items = coalesce((
        select jsonb_object_agg(e.key, e.value)
        from jsonb_each(s.equipped_items) e
        join public.shop_items i on i.id = e.value #>> '{}'
        where i.character_scope in ('any', p_character_type)
      ), '{}'::jsonb),
      version = s.version + 1,
      updated_by = auth.uid(),
      updated_at = now()
  where s.child_id = p_child_id
  returning s.* into v_state;
  return to_jsonb(v_state);
end;
$$;

-- 治療師手動調整金幣（例如補償 / 修正），有稽核紀錄，餘額唔會低過 0。
create or replace function public.adjust_coins(
  p_child_id uuid, p_delta integer, p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.child_state%rowtype;
begin
  if not private.is_child_therapist(p_child_id) then
    raise exception '只有負責治療師可以調整金幣' using errcode = '42501';
  end if;
  if p_delta not between -10000 and 10000 or p_delta = 0 then
    raise exception '調整幅度要喺 -10000 至 10000 之間且唔可以係 0';
  end if;

  insert into public.child_state (child_id) values (p_child_id)
  on conflict (child_id) do nothing;
  update public.child_state s
  set coins = greatest(s.coins + p_delta, 0),
      version = s.version + 1, updated_by = auth.uid(), updated_at = now()
  where s.child_id = p_child_id
  returning s.* into v_state;

  perform private.log_audit('adjust_coins', p_child_id,
    jsonb_build_object('delta', p_delta, 'balance', v_state.coins,
                       'reason', left(coalesce(p_reason, ''), 200)));
  return to_jsonb(v_state);
end;
$$;

-- ============================================================================
-- 每週報告 view（security_invoker：以查詢者身分行，RLS 照常生效）
-- 週界以香港時間星期一為起點。
-- ============================================================================

create or replace view public.weekly_child_summary
with (security_invoker = true) as
select
  r.child_id,
  date_trunc('week', r.completed_at at time zone 'Asia/Hong_Kong')::date as week_start,
  count(*)::integer as sessions,
  count(*) filter (where r.completed)::integer as completed_sessions,
  coalesce(sum(r.duration_sec), 0)::integer as total_duration_sec,
  round(avg(r.accuracy), 1) as avg_accuracy,
  coalesce(sum(r.hints_used), 0)::integer as total_hints,
  coalesce(sum(r.coins_awarded), 0)::integer as coins_awarded,
  count(distinct (r.completed_at at time zone 'Asia/Hong_Kong')::date)::integer as active_days,
  max(r.completed_at) as last_completed_at
from public.training_records r
group by r.child_id,
         date_trunc('week', r.completed_at at time zone 'Asia/Hong_Kong')::date;

create or replace view public.weekly_domain_summary
with (security_invoker = true) as
select
  r.child_id,
  date_trunc('week', r.completed_at at time zone 'Asia/Hong_Kong')::date as week_start,
  r.domain,
  count(*)::integer as sessions,
  coalesce(sum(r.duration_sec), 0)::integer as total_duration_sec,
  round(avg(r.accuracy), 1) as avg_accuracy,
  coalesce(sum(r.hints_used), 0)::integer as total_hints,
  max(r.level_end) as highest_level_end
from public.training_records r
group by r.child_id,
         date_trunc('week', r.completed_at at time zone 'Asia/Hong_Kong')::date,
         r.domain;

revoke all on table public.weekly_child_summary from public, anon, authenticated;
revoke all on table public.weekly_domain_summary from public, anon, authenticated;
grant select on table public.weekly_child_summary to authenticated;
grant select on table public.weekly_domain_summary to authenticated;

-- ============================================================================
-- RPC：每週報告 / 匯出 / 刪除
-- ============================================================================

-- 一次過拎某週報告：總覽 + 按 domain + 按活動 + 指派完成進度。
-- p_week_start 唔傳就係今週（香港時間）；傳任何一日會自動對齊嗰週星期一。
create or replace function public.get_weekly_report(
  p_child_id uuid, p_week_start date default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_week_start date;
  v_from timestamptz;
  v_to timestamptz;
  v_result jsonb;
begin
  if not private.can_access_child(p_child_id) then
    raise exception '你冇權睇呢個小朋友嘅報告' using errcode = '42501';
  end if;

  v_week_start := date_trunc('week',
    coalesce(p_week_start, (now() at time zone 'Asia/Hong_Kong')::date)::timestamp)::date;
  v_from := v_week_start::timestamp at time zone 'Asia/Hong_Kong';
  v_to := (v_week_start + 7)::timestamp at time zone 'Asia/Hong_Kong';

  select jsonb_build_object(
    'child_id', p_child_id,
    'week_start', v_week_start,
    'week_end', v_week_start + 6,
    'totals', (
      select jsonb_build_object(
        'sessions', count(*),
        'completed_sessions', count(*) filter (where r.completed),
        'total_duration_sec', coalesce(sum(r.duration_sec), 0),
        'avg_accuracy', round(avg(r.accuracy), 1),
        'total_hints', coalesce(sum(r.hints_used), 0),
        'coins_awarded', coalesce(sum(r.coins_awarded), 0),
        'active_days', count(distinct (r.completed_at at time zone 'Asia/Hong_Kong')::date),
        'last_completed_at', max(r.completed_at)
      )
      from public.training_records r
      where r.child_id = p_child_id
        and r.completed_at >= v_from and r.completed_at < v_to
    ),
    'by_domain', coalesce((
      select jsonb_agg(to_jsonb(d) order by d.sessions desc)
      from (
        select r.domain,
               count(*)::integer as sessions,
               coalesce(sum(r.duration_sec), 0)::integer as total_duration_sec,
               round(avg(r.accuracy), 1) as avg_accuracy,
               coalesce(sum(r.hints_used), 0)::integer as total_hints,
               max(r.level_end) as highest_level_end
        from public.training_records r
        where r.child_id = p_child_id
          and r.completed_at >= v_from and r.completed_at < v_to
        group by r.domain
      ) d
    ), '[]'::jsonb),
    'by_activity', coalesce((
      select jsonb_agg(to_jsonb(a) order by a.sessions desc)
      from (
        select r.activity_id, r.domain,
               count(*)::integer as sessions,
               coalesce(sum(r.duration_sec), 0)::integer as total_duration_sec,
               round(avg(r.accuracy), 1) as avg_accuracy,
               max(r.level_end) as highest_level_end,
               max(r.completed_at) as last_completed_at
        from public.training_records r
        where r.child_id = p_child_id
          and r.completed_at >= v_from and r.completed_at < v_to
        group by r.activity_id, r.domain
      ) a
    ), '[]'::jsonb),
    'assignment_progress', coalesce((
      select jsonb_agg(to_jsonb(p) order by p.sort_order)
      from (
        select a.id as assignment_id, a.activity_id, a.domain,
               a.target_level, a.sessions_per_week, a.sort_order,
               count(r.id) filter (where r.completed)::integer as done_sessions
        from public.assignments a
        left join public.training_records r
          on r.child_id = a.child_id
         and r.activity_id = a.activity_id
         and r.completed_at >= v_from and r.completed_at < v_to
        where a.child_id = p_child_id and a.is_active
        group by a.id, a.activity_id, a.domain, a.target_level,
                 a.sessions_per_week, a.sort_order
      ) p
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

-- 匯出一個小朋友嘅全部資料做 JSON（前端可再轉 CSV / 下載）。
-- 家長匯出唔包含治療師私人備註、訓練碼 hash、其他家長帳戶資料。
create or replace function public.export_child_data(p_child_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_therapist boolean;
  v_result jsonb;
begin
  if not private.can_access_child(p_child_id) then
    raise exception '你冇權匯出呢個小朋友嘅資料' using errcode = '42501';
  end if;
  v_is_therapist := private.is_child_therapist(p_child_id);

  select jsonb_build_object(
    'exported_at', now(),
    'child', (
      select jsonb_build_object(
        'id', c.id, 'nickname', c.nickname, 'grade', c.grade, 'goals', c.goals,
        'is_active', c.is_active, 'created_at', c.created_at)
      from public.children c where c.id = p_child_id
    ),
    'state', (
      select to_jsonb(s) - 'updated_by'
      from public.child_state s where s.child_id = p_child_id
    ),
    'assignments', coalesce((
      select jsonb_agg(to_jsonb(a) - 'created_by' order by a.sort_order, a.created_at)
      from public.assignments a where a.child_id = p_child_id
    ), '[]'::jsonb),
    'training_records', coalesce((
      select jsonb_agg(to_jsonb(r) - 'created_by' order by r.completed_at)
      from public.training_records r where r.child_id = p_child_id
    ), '[]'::jsonb),
    'private_notes', case when v_is_therapist then coalesce((
      select jsonb_agg(to_jsonb(n) - 'therapist_id' order by n.created_at)
      from public.child_private_notes n where n.child_id = p_child_id
    ), '[]'::jsonb) else '[]'::jsonb end
  ) into v_result;

  perform private.log_audit('export_child_data', p_child_id,
    jsonb_build_object('as_therapist', v_is_therapist));
  return v_result;
end;
$$;

-- 永久刪除小朋友檔案（連紀錄、指派、狀態、訓練碼、家長連結一齊刪，cascade）。
-- 要輸入暱稱確認，避免撳錯。刪咗冇得復原——刪除前請先匯出備份。
create or replace function public.delete_child(
  p_child_id uuid, p_confirm_nickname text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_nickname text;
  v_grade text;
begin
  if not private.is_child_therapist(p_child_id) then
    raise exception '只有負責治療師可以刪除小朋友檔案' using errcode = '42501';
  end if;
  select c.nickname, c.grade into v_nickname, v_grade
  from public.children c where c.id = p_child_id;
  if v_nickname is null then
    raise exception '搵唔到呢個小朋友檔案';
  end if;
  if btrim(coalesce(p_confirm_nickname, '')) <> v_nickname then
    raise exception '確認暱稱唔正確，未有刪除任何資料';
  end if;

  delete from public.children c where c.id = p_child_id;

  -- 稽核只留低「刪過一個檔案」呢件事，唔留暱稱（真正刪除）。
  perform private.log_audit('delete_child', null,
    jsonb_build_object('grade', v_grade));
  return true;
end;
$$;

-- ============================================================================
-- RPC 執行權限：只俾 authenticated，收回 public / anon
-- ============================================================================

revoke all on function public.create_child(text, text) from public, anon;
revoke all on function public.issue_training_code(uuid, text, integer, boolean) from public, anon;
revoke all on function public.revoke_training_code(uuid, boolean) from public, anon;
revoke all on function public.revoke_parent_link(uuid) from public, anon;
revoke all on function public.unlink_my_device(uuid) from public, anon;
revoke all on function public.get_my_children() from public, anon;
revoke all on function public.submit_training_record(
  uuid, uuid, text, text, integer, integer, integer, numeric, integer,
  boolean, integer, uuid, timestamptz, jsonb) from public, anon;
revoke all on function public.purchase_shop_item(uuid, text) from public, anon;
revoke all on function public.equip_item(uuid, text, text) from public, anon;
revoke all on function public.set_character(uuid, text, jsonb) from public, anon;
revoke all on function public.adjust_coins(uuid, integer, text) from public, anon;
revoke all on function public.get_weekly_report(uuid, date) from public, anon;
revoke all on function public.export_child_data(uuid) from public, anon;
revoke all on function public.delete_child(uuid, text) from public, anon;

grant execute on function public.create_child(text, text) to authenticated;
grant execute on function public.issue_training_code(uuid, text, integer, boolean) to authenticated;
grant execute on function public.revoke_training_code(uuid, boolean) to authenticated;
grant execute on function public.revoke_parent_link(uuid) to authenticated;
grant execute on function public.unlink_my_device(uuid) to authenticated;
grant execute on function public.get_my_children() to authenticated;
grant execute on function public.submit_training_record(
  uuid, uuid, text, text, integer, integer, integer, numeric, integer,
  boolean, integer, uuid, timestamptz, jsonb) to authenticated;
grant execute on function public.purchase_shop_item(uuid, text) to authenticated;
grant execute on function public.equip_item(uuid, text, text) to authenticated;
grant execute on function public.set_character(uuid, text, jsonb) to authenticated;
grant execute on function public.adjust_coins(uuid, integer, text) to authenticated;
grant execute on function public.get_weekly_report(uuid, date) to authenticated;
grant execute on function public.export_child_data(uuid) to authenticated;
grant execute on function public.delete_child(uuid, text) to authenticated;

-- ============================================================================
-- 商店目錄範例（預設唔執行；前端商店定案後，由治療師帳戶或 SQL Editor 加入）
-- ============================================================================
-- insert into public.shop_items (id, name, category, price_coins, character_scope, sort_order)
-- values
--   ('cape_red',    '紅色披風', 'cape',   100, 'superhero', 10),
--   ('shield_gold', '金色盾牌', 'shield', 200, 'superhero', 20),
--   ('crown_gold',  '金色皇冠', 'crown',  150, 'princess',  10),
--   ('wand_star',   '星星魔法棒', 'wand', 200, 'princess',  20)
-- on conflict (id) do nothing;

-- ============================================================================
-- 治療師帳戶啟用（喺 Dashboard 建立 Auth 用戶之後，喺 SQL Editor 執行一次，
-- 將電郵改成治療師電郵；詳見 SETUP.md 步驟 3。唔好喺呢度寫密碼。）
-- ============================================================================
-- insert into public.profiles (id, role, display_name)
-- select u.id, 'therapist', '治療師'
-- from auth.users u
-- where u.email = 'therapist@example.com'
-- on conflict (id) do update set role = 'therapist', is_active = true;

-- ============================================================================
-- 驗證查詢（執行 schema 後可逐句貼嚟檢查）
-- ============================================================================
-- 1) 所有表都應該 rowsecurity = true：
-- select tablename, rowsecurity from pg_tables
-- where schemaname = 'public' order by tablename;
--
-- 2) anon 唔應該有任何表權限（應該回傳 0 行）：
-- select table_name, privilege_type from information_schema.role_table_grants
-- where table_schema = 'public' and grantee = 'anon';
--
-- 3) 治療師檔案係咪已建立：
-- select p.id, p.role, p.is_active, u.email
-- from public.profiles p join auth.users u on u.id = p.id;

-- 商店目錄種子（同前端 SHOP_ITEMS 一致；價錢以此表為準）
insert into public.shop_items (id, name, category, price_coins, character_scope, sort_order) values
  ('hero-classic', '紅藍超人戰衣', 'clothes', 20, 'superhero', 0),
  ('hero-lightning', '閃電超人裝備', 'clothes', 40, 'superhero', 1),
  ('hero-flame', '火焰超人戰甲', 'clothes', 60, 'superhero', 2),
  ('hero-galaxy', '銀河超人戰衣', 'clothes', 80, 'superhero', 3),
  ('hero-gold', '黃金超人戰甲', 'clothes', 120, 'superhero', 4),
  ('dress-pink', '粉紅公主裙', 'clothes', 20, 'princess', 5),
  ('dress-sky', '天藍夢幻公主裙', 'clothes', 40, 'princess', 6),
  ('dress-violet', '紫羅蘭舞會裙', 'clothes', 60, 'princess', 7),
  ('dress-rainbow', '彩虹公主裙', 'clothes', 80, 'princess', 8),
  ('dress-gold', '金光皇室公主裙', 'clothes', 120, 'princess', 9),
  ('hair-short', '清爽短髮', 'hair', 20, 'any', 10),
  ('hair-pony', '長長馬尾', 'hair', 30, 'any', 11),
  ('hair-mask', '超人眼罩', 'hair', 30, 'any', 12),
  ('hair-curly', '捲捲曲髮', 'hair', 50, 'any', 13),
  ('hair-crown', '公主皇冠', 'hair', 50, 'any', 14),
  ('hair-star', '星星髮箍', 'hair', 70, 'any', 15),
  ('pet-cat', '小貓咪', 'pet', 60, 'any', 16),
  ('pet-dog', '小狗狗', 'pet', 80, 'any', 17),
  ('pet-rabbit', '兔兔', 'pet', 100, 'any', 18),
  ('pet-unicorn', '獨角獸', 'pet', 150, 'any', 19),
  ('tool-brush', '魔法畫筆', 'tool', 20, 'any', 20),
  ('tool-wand', '公主魔法棒', 'tool', 30, 'any', 21),
  ('tool-balloon', '彩色氣球', 'tool', 40, 'any', 22),
  ('tool-shield', '超人盾牌', 'tool', 50, 'any', 23),
  ('tool-ball', '迷你足球', 'tool', 60, 'any', 24),
  ('tool-bell', '音樂鈴鐺', 'tool', 90, 'any', 25)
on conflict (id) do update set name=excluded.name, category=excluded.category, price_coins=excluded.price_coins, character_scope=excluded.character_scope, sort_order=excluded.sort_order, is_active=true;

-- 夢想車庫 + 夢幻城堡獎勵種子（同前端 GARAGE_CARS / CASTLE_RESIDENTS 一致）
insert into public.shop_items (id, name, category, price_coins, character_scope, sort_order) values
  ('car-f1', 'F1 賽車', 'garage', 250, 'any', 100),
  ('car-red-supercar', '紅色經典超跑', 'garage', 220, 'any', 101),
  ('car-yellow-supercar', '黃色超跑', 'garage', 180, 'any', 102),
  ('car-blue-sports', '湖水綠超跑', 'garage', 150, 'any', 103),
  ('car-luxury-sedan', '豪華房車', 'garage', 120, 'any', 104),
  ('car-white-ev', '白色電動車', 'garage', 100, 'any', 105),
  ('car-fire', '消防車', 'garage', 90, 'any', 106),
  ('car-police', '警車', 'garage', 80, 'any', 107),
  ('car-ambulance', '救護車', 'garage', 80, 'any', 108),
  ('car-bus2', '香港雙層巴士', 'garage', 70, 'any', 109),
  ('car-tram', '叮叮電車', 'garage', 60, 'any', 110),
  ('car-bus1', '香港單層巴士', 'garage', 50, 'any', 111),
  ('car-icecream', '雪糕車', 'garage', 40, 'any', 112),
  ('car-minibus', '香港紅頂小巴', 'garage', 30, 'any', 113),
  ('car-taxi', '香港紅色的士', 'garage', 20, 'any', 114),
  ('car-junk', '紅帆船', 'garage', 90, 'any', 115),
  ('ice-princess', '冰雪公主', 'castle', 100, 'any', 200),
  ('sunshine-princess', '陽光公主', 'castle', 90, 'any', 201),
  ('apple-princess', '蘋果公主', 'castle', 50, 'any', 202),
  ('starlight-princess', '星光公主', 'castle', 60, 'any', 203),
  ('rose-princess', '玫瑰公主', 'castle', 60, 'any', 204),
  ('ocean-princess', '海洋公主', 'castle', 70, 'any', 205),
  ('story-princess', '書香公主', 'castle', 70, 'any', 206),
  ('desert-princess', '沙漠公主', 'castle', 60, 'any', 207),
  ('forest-princess', '森林公主', 'castle', 50, 'any', 208),
  ('courage-princess', '勇氣公主', 'castle', 60, 'any', 209),
  ('lotus-princess', '荷花公主', 'castle', 60, 'any', 210),
  ('lantern-princess', '天燈公主', 'castle', 80, 'any', 211),
  ('archery-princess', '弓箭公主', 'castle', 60, 'any', 212),
  ('sailing-princess', '航海公主', 'castle', 70, 'any', 213),
  ('guardian-princess', '守護公主', 'castle', 70, 'any', 214),
  ('cat-friend', '貓咪朋友', 'castle', 40, 'any', 215),
  ('pink-bunny', '粉紅兔兔', 'castle', 40, 'any', 216),
  ('starry-bunny', '星夜兔兔', 'castle', 50, 'any', 217),
  ('cloud-puppy', '雲朵小狗', 'castle', 50, 'any', 218),
  ('caramel-puppy', '焦糖小狗', 'castle', 40, 'any', 219),
  ('frog-friend', '青蛙朋友', 'castle', 30, 'any', 220),
  ('penguin-friend', '企鵝朋友', 'castle', 30, 'any', 221),
  ('star-twins', '星星雙子', 'castle', 60, 'any', 222)
on conflict (id) do update set name=excluded.name, category=excluded.category, price_coins=excluded.price_coins, character_scope=excluded.character_scope, sort_order=excluded.sort_order, is_active=true;
