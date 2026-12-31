-- STAGING ONLY. No triggers or changes to combat, saves or rewards.
begin;
create schema if not exists territory_private;
create table territory_private.midnight_2027 (
 singleton boolean primary key default true check (singleton),
 enabled boolean not null default false,
 opens timestamptz not null default '2027-01-01 00:00 Europe/Kyiv',
 closes timestamptz not null default '2027-01-08 00:00 Europe/Kyiv',
 check (closes >= opens + interval '168 hours')
);
insert into territory_private.midnight_2027 default values;
-- One immutable M0 contribution. Player identity and the stage are the claim key.
create table territory_private.midnight_2027_pass (
 player_id uuid primary key references public.players(id),
 event_id uuid unique not null default gen_random_uuid(),
 won_at timestamptz not null
);
alter table territory_private.midnight_2027 enable row level security;
alter table territory_private.midnight_2027_pass enable row level security;
revoke all on territory_private.midnight_2027,territory_private.midnight_2027_pass
 from public,anon,authenticated,service_role;

-- The Edge verifier alone passes a victory. No caller-supplied clock, rewards or score.
create function public.midnight_2027_pass(p_player uuid,p_victory boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 cfg territory_private.midnight_2027%rowtype;
 stamp timestamptz;
 mine uuid;
 active boolean;
begin
 -- A view or a defeat reads committed state without competing with saves.
 -- Only a winning claim must serialize against disabling the season or a ban.
 if p_victory then
  select * into strict cfg from territory_private.midnight_2027 for share;
 else
  select * into strict cfg from territory_private.midnight_2027;
 end if;
 if not cfg.enabled then return jsonb_build_object('visible',false); end if;
 if p_victory then
  perform 1 from public.players where id=p_player and not coalesce(banned,false) for share;
 else
  perform 1 from public.players where id=p_player and not coalesce(banned,false);
 end if;
 if not found then
  raise exception 'player_required' using errcode='42501';
 end if;
 stamp:=clock_timestamp();
 active:=stamp>=cfg.opens and stamp<cfg.closes;
 if active and p_victory then
  insert into territory_private.midnight_2027_pass(player_id,won_at)
   values(p_player,stamp) on conflict(player_id) do nothing;
 end if;
 select event_id into mine from territory_private.midnight_2027_pass where player_id=p_player;
 return jsonb_build_object('visible',true,'active',active,'now',floor(extract(epoch from stamp)*1000),
  'opens',floor(extract(epoch from cfg.opens)*1000),'closes',floor(extract(epoch from cfg.closes)*1000),
  'receipt',mine,'defenders',(select count(*) from territory_private.midnight_2027_pass));
end $$;
revoke all on function public.midnight_2027_pass(uuid,boolean) from public,anon,authenticated;
grant execute on function public.midnight_2027_pass(uuid,boolean) to service_role;
commit;
