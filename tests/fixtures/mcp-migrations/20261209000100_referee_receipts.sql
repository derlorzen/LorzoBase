-- V2-only private reimbursement ledger. Do not expose private tables through the Data API.
begin;
create table private.hp_referee_receipts(
 id uuid primary key default gen_random_uuid(), club_id text not null references public.clubs(id),
 match_id text not null, team_id text not null, claimant_id text not null,
 slot smallint not null check(slot in(1,2,3)), kind text not null check(kind in('digital','upload')),
 referee_name text not null check(length(referee_name) between 2 and 160),
 claimant_name text not null check(length(claimant_name) between 2 and 160),
 amount_cents integer not null check(amount_cents between 1 and 100000),
 iban text not null check(iban ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$'),
 evidence_mime text not null check(evidence_mime in('image/png','image/jpeg','application/pdf')),
 evidence text not null check(length(evidence) between 20 and 2800000),
 evidence_hash text not null, payment_confirmed boolean not null check(payment_confirmed),
 status text not null default 'submitted' check(status in('submitted','approved','rejected','paid')),
 revision integer not null default 0, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
 reviewed_by text, review_note text, paid_at timestamptz,
 unique(club_id,evidence_hash)
);
create unique index hp_receipt_slot_active on private.hp_referee_receipts(club_id,match_id,slot) where status<>'rejected';
create index hp_receipt_club_status on private.hp_referee_receipts(club_id,status,created_at);
create table private.hp_referee_receipt_events(
 id bigint generated always as identity primary key, receipt_id uuid not null references private.hp_referee_receipts(id),
 club_id text not null, actor_id text not null, action text not null, note text, happened_at timestamptz not null default now()
);
alter table private.hp_referee_receipts enable row level security;
alter table private.hp_referee_receipt_events enable row level security;
revoke all on private.hp_referee_receipts,private.hp_referee_receipt_events from public,anon,authenticated;
-- All calls arrive through a service-role endpoint; recheck current membership in SQL.
create function public.hp_referee_receipt(p_actor uuid,p_club text,p_action text,p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare ctx jsonb; finance boolean; r private.hp_referee_receipts%rowtype; m record; rid uuid; slot_no integer; cents integer; evidence_bytes bytea; evidence_text text; mime text; receipt_kind text; next_status text; note text; iban_value text; n text; claimant text;
begin
 ctx:=public.hp_actor_context(p_actor,p_club);
 if ctx is null or ctx->'modules'->>'referees' is distinct from 'true' or ctx->'modules'->>'organization' is distinct from 'true' then raise exception 'Access denied' using errcode='42501';end if;
 -- Existing club-finance authority. No platform super-admin or ordinary player access.
 finance:=ctx->'roles' ?| array['admin','board'];
 if p_action='list' then
   return jsonb_build_object('canReview',finance,'items',coalesce((select jsonb_agg(q.item order by q.created_at desc) from
     (select (to_jsonb(x)-'evidence'-'evidence_hash') item,x.created_at from private.hp_referee_receipts x where x.club_id=p_club and (finance or x.claimant_id=p_actor::text) order by x.created_at desc limit 500) q),'[]'::jsonb));
 elsif p_action='submit' then
   if not (finance or ctx->'roles' ?| array['trainer','team_warden','player']) then raise exception 'Submission denied' using errcode='42501';end if;
   select mt.id,mt.team_id,t.permanent_roles into m from public.matches mt join public.teams t on t.id=mt.team_id and t.club_id=mt.club_id
     where mt.id=p_payload->>'matchId' and mt.club_id=p_club and mt.match_type='HOME' and mt.date_time<= (now() at time zone 'Europe/Berlin') and not t.is_external;
   if not found then raise exception 'Home match not found or not yet played' using errcode='22023';end if;
   if not finance and (not exists(select 1 from public.club_member_teams where club_id=p_club and user_id=p_actor::text and team_id=m.team_id)
      or not (ctx->'roles' ?| array['trainer','team_warden'] or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(m.permanent_roles)='array' then m.permanent_roles else '[]'::jsonb end) v where v->>'userId'=p_actor::text and lower(trim(v->>'roleName')) in ('mannschaftsführer','mannschaftsführerin','kapitän','kapitänin','captain')))) then raise exception 'Team authority denied' using errcode='42501';end if;
   if coalesce(p_payload->>'slot','') !~ '^[123]$' or coalesce(p_payload->>'amountCents','') !~ '^[0-9]{1,6}$' then raise exception 'Invalid receipt values' using errcode='22023';end if;
   slot_no:=(p_payload->>'slot')::int;cents:=(p_payload->>'amountCents')::int;
   receipt_kind:=p_payload->>'kind';mime:=p_payload->>'mime';evidence_text:=p_payload->>'evidence';
   n:=trim(p_payload->>'refereeName');claimant:=trim(p_payload->>'claimantName');iban_value:=upper(regexp_replace(coalesce(p_payload->>'iban',''),'[[:space:]]','','g'));
   if receipt_kind is null or receipt_kind not in ('digital','upload') or mime is null or mime not in ('image/png','image/jpeg','application/pdf') or (receipt_kind='digital' and mime<>'image/png') or evidence_text is null or length(evidence_text) not between 20 and 2800000 or p_payload->>'confirmed' is distinct from 'true' or cents not between 1 and 100000 or n is null or length(n) not between 2 and 160 or claimant is null or length(claimant) not between 2 and 160 or iban_value !~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$' then raise exception 'Invalid receipt' using errcode='22023';end if;
   evidence_bytes:=decode(evidence_text,'base64');
   if octet_length(evidence_bytes)>2000000 or (mime='image/png' and substring(evidence_bytes from 1 for 8)<>decode('89504e470d0a1a0a','hex')) or (mime='image/jpeg' and substring(evidence_bytes from 1 for 3)<>decode('ffd8ff','hex')) or (mime='application/pdf' and substring(evidence_bytes from 1 for 5)<>decode('255044462d','hex')) then raise exception 'Invalid file' using errcode='22023';end if;
   -- Combined receipt (3) and individual receipts are mutually exclusive. Serialize per match.
   perform pg_advisory_xact_lock(hashtextextended('hp:receipt:'||p_club||':'||m.id,0));
   if exists(select 1 from private.hp_referee_receipts x where x.club_id=p_club and x.match_id=m.id and x.status<>'rejected' and (x.slot=slot_no or x.slot=3 or slot_no=3)) then raise exception 'Receipt already exists' using errcode='23505';end if;
   insert into private.hp_referee_receipts(club_id,match_id,team_id,claimant_id,slot,kind,referee_name,claimant_name,amount_cents,iban,evidence_mime,evidence,evidence_hash,payment_confirmed)
   values(p_club,m.id,m.team_id,p_actor::text,slot_no,receipt_kind,n,claimant,cents,iban_value,mime,evidence_text,encode(sha256(evidence_bytes),'hex'),true) returning * into r;
   insert into private.hp_referee_receipt_events(receipt_id,club_id,actor_id,action) values(r.id,p_club,p_actor::text,'submitted');
   return to_jsonb(r)-'evidence'-'evidence_hash';
 elsif p_action in ('get','review') then
   rid:=(p_payload->>'id')::uuid;
   select * into r from private.hp_referee_receipts x where x.club_id=p_club and x.id=rid for update;
   if not found or not (finance or r.claimant_id=p_actor::text) then raise exception 'Access denied' using errcode='42501';end if;
   if p_action='get' then return to_jsonb(r)-'evidence_hash';end if;
   if not finance or r.claimant_id=p_actor::text then raise exception 'Independent review required' using errcode='42501';end if;
   if coalesce(p_payload->>'revision','') !~ '^[0-9]{1,8}$' or (p_payload->>'revision')::int<>r.revision then raise exception 'Stale receipt' using errcode='40001';end if;
   next_status:=p_payload->>'status';note:=trim(p_payload->>'note');
   if note is null or length(note) not between 3 and 500 or not ((r.status='submitted' and next_status in('approved','rejected')) or (r.status='approved' and next_status='paid')) then raise exception 'Invalid transition' using errcode='22023';end if;
   update private.hp_referee_receipts set status=next_status,revision=revision+1,updated_at=now(),reviewed_by=p_actor::text,review_note=note,paid_at=case when next_status='paid' then now() else null end where id=rid returning * into r;
   insert into private.hp_referee_receipt_events(receipt_id,club_id,actor_id,action,note) values(r.id,p_club,p_actor::text,next_status,note);
   return to_jsonb(r)-'evidence'-'evidence_hash';
 end if;
 raise exception 'Unknown action' using errcode='22023';
end$$;
revoke all on function public.hp_referee_receipt(uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.hp_referee_receipt(uuid,text,text,jsonb) to service_role;
commit;
