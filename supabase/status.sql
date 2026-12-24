-- Status: the Grand Sensei's photos, videos and text that disappear after 24 hours.
-- Only the Grand Sensei posts. Anyone signed in can watch, like and react.
-- Replies go to the Grand Sensei's chat (normal messages).
-- Safe to run more than once.

-- (also in nov25.sql) people banned from the group don't see status either
create or replace function public.banned_from_group(uid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.group_removed r where r.user_id = uid and r.banned)
$$;
grant execute on function public.banned_from_group(uuid) to anon, authenticated;

create table if not exists public.statuses (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  kind text not null check (kind in ('image', 'video', 'text')),
  media_url text,
  body text not null default '' check (char_length(body) <= 700),
  bg text check (bg is null or bg ~ '^#[0-9a-fA-F]{6}$'),
  duration real,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '24 hours',
  check (kind = 'text' and char_length(btrim(body)) > 0 or kind <> 'text' and media_url is not null)
);
-- text statuses: the font
alter table public.statuses add column if not exists font text check (font is null or font ~ '^[a-z]{2,12}$');
create index if not exists statuses_expires_idx on public.statuses (expires_at);

create table if not exists public.status_views (
  status_id uuid not null references public.statuses(id) on delete cascade,
  user_id uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  seen_at timestamptz not null default now(),
  liked boolean not null default false,
  reaction text check (reaction is null or char_length(reaction) <= 16),
  primary key (status_id, user_id)
);

alter table public.statuses enable row level security;
alter table public.status_views enable row level security;

-- watching: signed in, not banned from the group, and not older than 24 hours
drop policy if exists statuses_read on public.statuses;
create policy statuses_read on public.statuses for select to authenticated
  using (expires_at > now() and (author_id = auth.uid() or not public.banned_from_group(auth.uid())));

drop policy if exists statuses_post on public.statuses;
create policy statuses_post on public.statuses for insert to authenticated
  with check (author_id = auth.uid() and public.is_sensei(auth.uid()) and expires_at <= now() + interval '24 hours 1 minute');

drop policy if exists statuses_delete on public.statuses;
create policy statuses_delete on public.statuses for delete to authenticated
  using (author_id = auth.uid());

-- your own view (with your like and reaction); the poster sees everyone's
drop policy if exists status_views_read on public.status_views;
create policy status_views_read on public.status_views for select to authenticated
  using (user_id = auth.uid() or exists (select 1 from public.statuses s where s.id = status_id and s.author_id = auth.uid()));

drop policy if exists status_views_add on public.status_views;
create policy status_views_add on public.status_views for insert to authenticated
  with check (user_id = auth.uid() and exists (select 1 from public.statuses s where s.id = status_id and s.expires_at > now()));

drop policy if exists status_views_change on public.status_views;
create policy status_views_change on public.status_views for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

grant select, insert, delete on public.statuses to authenticated;
grant select, insert, update on public.status_views to authenticated;

-- old statuses are removed for good each time a new one is posted
create or replace function public.statuses_cleanup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from public.statuses where expires_at < now() - interval '1 hour';
  return new;
end $$;
drop trigger if exists statuses_cleanup on public.statuses;
create trigger statuses_cleanup after insert on public.statuses
  for each statement execute function public.statuses_cleanup();
