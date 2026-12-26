-- Posts with up to 10 photos. media_url stays the first photo, so older screens still work.
-- Safe to run more than once.
alter table public.posts add column if not exists images text[];

alter table public.posts drop constraint if exists posts_images_max;
alter table public.posts add constraint posts_images_max
  check (images is null or cardinality(images) <= 10);
