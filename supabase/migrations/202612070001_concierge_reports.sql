-- Past concierge reports, kept on the server so they can be compared across weeks and
-- opened from any computer. Each person can only see and change their own reports.
create table if not exists public.concierge_reports (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  period_start date not null,
  period_end date not null,
  html text not null check (length(html) <= 200000),
  review jsonb not null default '[]'::jsonb,
  saved_at timestamptz not null default now(),
  unique (owner, period_start, period_end),
  check (period_end >= period_start)
);

alter table public.concierge_reports enable row level security;

create policy concierge_reports_select on public.concierge_reports for select to authenticated
  using (owner = auth.uid());
create policy concierge_reports_insert on public.concierge_reports for insert to authenticated
  with check (owner = auth.uid());
create policy concierge_reports_update on public.concierge_reports for update to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid());
create policy concierge_reports_delete on public.concierge_reports for delete to authenticated
  using (owner = auth.uid());
