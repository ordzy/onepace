alter table public.user_progress
  add column if not exists duration double precision;
