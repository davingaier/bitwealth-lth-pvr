-- 2026-11-27 — exchange_accounts.status = 'key_invalid'
--
-- ef_deposit_scan flags an own-key (API-model) exchange account 'key_invalid' when VALR rejects its key (401 /
-- code -93) and skips it on later scans (customer 56 produced 160 identical error alerts in a week). The flag is
-- cleared automatically when a new key is stored (lth_pvr.store_customer_valr_api_keys sets api_key_verified_at).

create or replace function public.trg_exchange_accounts_key_restored()
returns trigger
language plpgsql
set search_path = public, extensions
as $$
begin
  if new.status = 'key_invalid'
     and new.api_key_verified_at is distinct from old.api_key_verified_at
     and new.api_key_verified_at is not null then
    new.status := 'active';
    new.notes  := null;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_exchange_accounts_key_restored on public.exchange_accounts;
create trigger trg_exchange_accounts_key_restored
  before update of api_key_verified_at on public.exchange_accounts
  for each row execute function public.trg_exchange_accounts_key_restored();

comment on column public.exchange_accounts.status is
  'active | key_invalid (own-key account whose VALR key was rejected; set by ef_deposit_scan, cleared by trg_exchange_accounts_key_restored when a new key is stored)';

-- Customer 56 (Pieter Heydenreich, API model, status=deposit): key has returned 401 on every scan since 2026-11-20.
update public.exchange_accounts
   set status = 'key_invalid',
       notes  = 'VALR key rejected (401) on every deposit scan since 2026-11-20 — client must supply a new API key'
 where exchange_account_id = '74c1c5e5-1450-4658-9042-6646f60d7d90' and status = 'active';
