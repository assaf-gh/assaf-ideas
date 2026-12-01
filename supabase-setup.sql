-- =====================================================================
--  راصد — إعداد قاعدة بيانات Supabase
--  شغّل هذا الملف مرة وحدة: Supabase ← SQL Editor ← New query ← الصق ← Run
-- =====================================================================

-- 1) المالك والمتحكم في النظام
create or replace function public.owner_email() returns text
language sql immutable as $$ select 'a.aljurbua@assaf.com'::text $$;

-- 2) جدول البيانات (كل سجل = مستند بمسار مثل ideas/abc أو subs/<user>/files/xyz)
create table if not exists public.docs (
  path        text primary key,
  parent      text not null,
  id          text not null,
  data        jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);
create index if not exists docs_parent_idx on public.docs(parent);

-- 3) دور المستخدم الحالي: owner / grader / full / employee / none / pending
create or replace function public.app_role() returns text
language sql stable security definer set search_path = public as $$
  select case
    when auth.uid() is null then 'none'
    when lower(coalesce(auth.jwt()->>'email','')) = lower(public.owner_email()) then 'owner'
    else coalesce((select d.data->>'role' from public.docs d
                   where d.path = 'members/' || lower(auth.jwt()->>'email')), 'pending')
  end
$$;

-- 4) صلاحيات القراءة والكتابة (الحماية على مستوى قاعدة البيانات نفسها)
grant select, insert, update, delete on public.docs to authenticated;
alter table public.docs enable row level security;

drop policy if exists docs_read on public.docs;
create policy docs_read on public.docs for select to authenticated using (
     public.app_role() = 'owner'
  or (public.app_role() in ('grader','full') and split_part(path,'/',1) in ('ideas','applied','employees'))
  or (public.app_role() = 'grader' and split_part(path,'/',1) in ('subs','drafts','seen'))
  or (public.app_role() = 'employee' and split_part(path,'/',1) = 'employees')
  or (split_part(path,'/',1) = 'subs' and split_part(path,'/',2) = auth.uid()::text
      and public.app_role() in ('employee','grader','full'))
  or path = 'roles/' || auth.uid()::text
);

drop policy if exists docs_insert on public.docs;
create policy docs_insert on public.docs for insert to authenticated with check (
     public.app_role() = 'owner'
  or (public.app_role() = 'grader' and split_part(path,'/',1) in ('ideas','applied','employees','subs','drafts'))
  or (public.app_role() = 'employee' and split_part(path,'/',1) = 'subs' and split_part(path,'/',2) = auth.uid()::text)
);

drop policy if exists docs_update on public.docs;
create policy docs_update on public.docs for update to authenticated using (
     public.app_role() = 'owner'
  or (public.app_role() = 'grader' and split_part(path,'/',1) in ('ideas','applied','employees','subs','drafts'))
  or (public.app_role() = 'employee' and split_part(path,'/',1) = 'subs' and split_part(path,'/',2) = auth.uid()::text
      and coalesce(data->>'status','') <> 'returned')
) with check (
     public.app_role() in ('owner','grader')
  or (public.app_role() = 'employee' and split_part(path,'/',1) = 'subs' and split_part(path,'/',2) = auth.uid()::text
      and coalesce(data->>'status','') <> 'returned')
);

drop policy if exists docs_delete on public.docs;
create policy docs_delete on public.docs for delete to authenticated using (
     public.app_role() = 'owner'
  or (public.app_role() = 'grader' and split_part(path,'/',1) in ('ideas','applied','employees','subs','drafts'))
  or (public.app_role() = 'employee' and split_part(path,'/',1) = 'subs' and split_part(path,'/',2) = auth.uid()::text
      and coalesce(data->>'status','') <> 'returned')
);

-- 5) عند الدخول: تسجيل الحساب وتطبيق الدور المحدد له من الدعوة
create or replace function public.claim_role() returns text
language plpgsql security definer set search_path = public as $$
declare
  e   text := lower(coalesce(auth.jwt()->>'email',''));
  uid text := auth.uid()::text;
  nm  text := coalesce(auth.jwt()->'user_metadata'->>'full_name', auth.jwt()->'user_metadata'->>'name', '');
  now_ms bigint := (extract(epoch from now())*1000)::bigint;
  r   text;
  m   jsonb;
begin
  if uid is null then return 'none'; end if;
  insert into docs(path,parent,id,data) values ('seen/'||uid,'seen',uid,
      jsonb_build_object('at',now_ms,'email',e,'name',nm))
    on conflict (path) do update set data = excluded.data, updated_at = now();
  if e = lower(owner_email()) then return 'owner'; end if;
  select data into m from docs where path = 'members/'||e;
  r := coalesce(m->>'role','pending');
  insert into docs(path,parent,id,data) values ('roles/'||uid,'roles',uid, jsonb_build_object('role',r))
    on conflict (path) do update set data = excluded.data, updated_at = now();
  if m is not null then
    update docs set data = data || jsonb_build_object('uid',uid,'lastAt',now_ms,'name',nm), updated_at = now()
      where path = 'members/'||e;
    if r = 'employee' and coalesce(m->>'employeeId','') <> '' then
      insert into docs(path,parent,id,data) values ('subs/'||uid,'subs',uid,
          jsonb_build_object('employeeId',m->>'employeeId','firstAt',now_ms,'lastAt',now_ms))
        on conflict (path) do update set data = docs.data || jsonb_build_object('employeeId',m->>'employeeId'), updated_at = now();
    end if;
  end if;
  return r;
end $$;
grant execute on function public.claim_role() to authenticated;

-- 6) لما المالك يغيّر دور شخص من الصلاحيات، يتطبق عليه مباشرة
create or replace function public.members_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare uid text; r text; emp text; e text;
begin
  if tg_op = 'DELETE' then
    e := old.id;
    select coalesce(old.data->>'uid', (select id::text from auth.users where lower(email) = e limit 1)) into uid;
    if uid is not null then
      update docs set data = jsonb_build_object('role','none'), updated_at = now() where path = 'roles/'||uid;
    end if;
    return old;
  end if;
  e := new.id;
  uid := coalesce(new.data->>'uid', (select id::text from auth.users where lower(email) = e limit 1));
  if uid is null then return new; end if;
  r := coalesce(new.data->>'role','pending');
  insert into docs(path,parent,id,data) values ('roles/'||uid,'roles',uid, jsonb_build_object('role',r))
    on conflict (path) do update set data = excluded.data, updated_at = now();
  emp := coalesce(new.data->>'employeeId','');
  if r = 'employee' and emp <> '' then
    insert into docs(path,parent,id,data) values ('subs/'||uid,'subs',uid, jsonb_build_object('employeeId',emp))
      on conflict (path) do update set data = docs.data || jsonb_build_object('employeeId',emp), updated_at = now();
  end if;
  return new;
end $$;
drop trigger if exists members_sync_trg on public.docs;
drop trigger if exists members_sync_del_trg on public.docs;
create trigger members_sync_trg after insert or update on public.docs
  for each row when (new.parent = 'members') execute function public.members_sync();
create trigger members_sync_del_trg after delete on public.docs
  for each row when (old.parent = 'members') execute function public.members_sync();

-- 7) التحديث المباشر (Realtime)
alter table public.docs replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;

-- 8) تخزين الصور وملفات PDF
insert into storage.buckets (id, name, public, file_size_limit)
values ('media','media', true, 20971520)
on conflict (id) do update set public = true, file_size_limit = 20971520;

drop policy if exists media_upload on storage.objects;
create policy media_upload on storage.objects for insert to authenticated with check (
  bucket_id = 'media' and public.app_role() in ('owner','grader','employee')
  and (storage.foldername(name))[1] = auth.uid()::text
);
drop policy if exists media_delete on storage.objects;
create policy media_delete on storage.objects for delete to authenticated using (
  bucket_id = 'media' and (owner = auth.uid() or public.app_role() = 'owner')
);
drop policy if exists media_owner_read on storage.objects;
create policy media_owner_read on storage.objects for select to authenticated using (
  bucket_id = 'media' and public.app_role() = 'owner'
);
drop policy if exists media_owner_update on storage.objects;
create policy media_owner_update on storage.objects for update to authenticated using (
  bucket_id = 'media' and public.app_role() = 'owner'
);

-- 9) التقرير المنشور للمدير (رابط للقراءة فقط بدون تسجيل دخول)
--    النسخ المنشورة تتخزن في docs تحت المسار published/<رمز طويل>، والقراءة والكتابة عليها للمالك فقط.
--    الزائر بدون حساب ما يقدر يقرأ الجدول مباشرة، يقدر بس يستدعي الدالتين تحت وهو يعرف الرمز كامل.
create or replace function public.get_published_report(p_token text) returns json
language sql stable security definer set search_path = public as $$
  select d.data::json from public.docs d
  where length(p_token) >= 32 and d.path = 'published/' || p_token
  limit 1
$$;
create or replace function public.get_published_report_text(p_token text) returns json
language sql stable security definer set search_path = public as $$
  select json_build_object('title', d.data->>'title', 'report', d.data->>'text') from public.docs d
  where length(p_token) >= 32 and d.path = 'published/' || p_token
  limit 1
$$;
revoke all on function public.get_published_report(text) from public;
revoke all on function public.get_published_report_text(text) from public;
grant execute on function public.get_published_report(text) to anon, authenticated;
grant execute on function public.get_published_report_text(text) to anon, authenticated;
