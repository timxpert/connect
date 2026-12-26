-- Posts with up to 10 photos. media_url stays the first photo, so older screens still work.
-- Safe to run more than once.
alter table public.posts add column if not exists images text[];

alter table public.posts drop constraint if exists posts_images_max;
alter table public.posts add constraint posts_images_max
  check (images is null or cardinality(images) <= 10);

-- posts_feed again, so the feed includes the new photos column
drop view if exists public.posts_feed;
create view public.posts_feed with (security_invoker = true) as
  select p.*,
         to_jsonb(a.*) as author,
         (select count(*) from public.likes l where l.post_id = p.id)::int    as likes,
         (select count(*) from public.comments c where c.post_id = p.id)::int as comments,
         exists (select 1 from public.likes l where l.post_id = p.id and l.user_id = auth.uid())         as liked,
         exists (select 1 from public.bookmarks b where b.post_id = p.id and b.user_id = auth.uid())     as saved,
         coalesce(public.are_connected(auth.uid(), p.author_id), false)                                  as by_connection
  from public.posts p
  join public.profiles a on a.id = p.author_id;
grant select on public.posts_feed to anon, authenticated;

notify pgrst, 'reload schema';
