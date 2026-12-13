-- Shift logs starred for the concierge report's Notable Topics. Kept on the server so stars
-- survive browser data being cleared and show on every computer. Only the owner sees theirs.
create table if not exists public.concierge_report_stars (
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  log_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (owner, log_id)
);

alter table public.concierge_report_stars enable row level security;

create policy concierge_report_stars_select on public.concierge_report_stars for select to authenticated
  using (owner = auth.uid());
create policy concierge_report_stars_insert on public.concierge_report_stars for insert to authenticated
  with check (owner = auth.uid());
create policy concierge_report_stars_delete on public.concierge_report_stars for delete to authenticated
  using (owner = auth.uid());
