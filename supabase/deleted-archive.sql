-- Keep a private copy of every message deleted for everyone, before its words are wiped.
-- Only the Grand Sensei can read the copies (here in Supabase, or signed in to Connect).
-- Messages deleted before you run this can't be brought back.
-- Safe to run more than once.

create table if not exists public.deleted_messages (
  id          bigint generated always as identity primary key,
  source      text not null check (source in ('chat', 'group')),
  message_id  uuid not null,
  chat_id     uuid,            -- the private chat (conversations.id) or the group (groups.id); empty = main community
  sender_id   uuid references public.profiles (id) on delete set null,
  kind        text,
  body        text,
  media_path  text,            -- the photo, video, voice note or file, still in Storage
  file_name   text,
  sent_at     timestamptz,
  deleted_at  timestamptz not null default now(),
  deleted_by  uuid,            -- who pressed delete (in the group, the team can delete others' messages)
  original    jsonb not null   -- the whole message as it was
);
create index if not exists deleted_messages_when_idx on public.deleted_messages (deleted_at desc);

alter table public.deleted_messages enable row level security;
revoke all on public.deleted_messages from anon, authenticated;
grant select on public.deleted_messages to authenticated;
drop policy if exists deleted_messages_sensei on public.deleted_messages;
create policy deleted_messages_sensei on public.deleted_messages for select to authenticated
  using (public.is_sensei(auth.uid()));

-- the copy is taken the moment a message is marked deleted
create or replace function public.keep_deleted_message() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  o jsonb := to_jsonb(old);
begin
  if old.deleted_at is null and new.deleted_at is not null then
    insert into public.deleted_messages (source, message_id, chat_id, sender_id, kind, body, media_path, file_name, sent_at, deleted_at, deleted_by, original)
    values (
      case when tg_table_name = 'messages' then 'chat' else 'group' end,
      old.id,
      coalesce((o ->> 'conversation_id')::uuid, (o ->> 'group_id')::uuid),
      old.sender_id,
      o ->> 'kind',
      o ->> 'body',
      o ->> 'media_path',
      o ->> 'file_name',
      (o ->> 'created_at')::timestamptz,
      new.deleted_at,
      auth.uid(),
      o
    );
  end if;
  return new;
end $$;

drop trigger if exists keep_deleted on public.messages;
create trigger keep_deleted before update of deleted_at on public.messages
  for each row execute function public.keep_deleted_message();

drop trigger if exists keep_deleted on public.group_messages;
create trigger keep_deleted before update of deleted_at on public.group_messages
  for each row execute function public.keep_deleted_message();

-- easy reading: newest first, with names
create or replace view public.deleted_messages_list with (security_invoker = true) as
select d.deleted_at,
       d.source,
       s.name as sender,
       nullif(b.name, s.name) as deleted_by,
       d.kind,
       d.body,
       d.file_name,
       d.media_path,
       d.sent_at,
       d.chat_id
from public.deleted_messages d
left join public.profiles s on s.id = d.sender_id
left join public.profiles b on b.id = d.deleted_by
order by d.deleted_at desc;
grant select on public.deleted_messages_list to authenticated;

-- To read them, run:
--   select * from public.deleted_messages_list limit 100;
