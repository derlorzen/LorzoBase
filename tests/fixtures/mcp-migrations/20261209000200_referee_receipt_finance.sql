begin;
create table private.hp_receipt_treasurers(club_id text not null references public.clubs(id),user_id text not null,primary key(club_id,user_id));
create table private.hp_receipt_authority_events(id bigint generated always as identity primary key,club_id text not null,actor_id text not null,target_id text not null,enabled boolean not null,created_at timestamptz not null default now());
create table private.hp_referee_batches(id uuid primary key default gen_random_uuid(),club_id text not null references public.clubs(id),created_by text not null,created_at timestamptz not null default now(),debtor_name text not null,debtor_iban text not null,execution_date date not null,items jsonb not null);
alter table private.hp_receipt_treasurers enable row level security;
alter table private.hp_receipt_authority_events enable row level security;
alter table private.hp_referee_batches enable row level security;
revoke all on private.hp_receipt_treasurers,private.hp_receipt_authority_events,private.hp_referee_batches from public,anon,authenticated;
alter table private.hp_referee_receipts drop constraint hp_referee_receipts_status_check,add constraint hp_referee_receipts_status_check check(status in('submitted','approved','rejected','exported','paid')),
 add column fee_cents integer,add column travel_cents integer,add column referee_email text,add column match_label text,add column match_date timestamp without time zone,add column club_name text,add column email_state text not null default 'pending' check(email_state in('pending','sending','sent','failed','uncertain')),add column email_attempts integer not null default 0,
 add column export_batch_id uuid references private.hp_referee_batches(id);
create function private.hp_receipt_valid_iban(v text) returns boolean language plpgsql immutable set search_path='' as $$
declare s text; c text; n integer; rem integer:=0; i integer;
begin
 s:=upper(regexp_replace(coalesce(v,''),'[[:space:]]','','g'));
 if s !~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$' or (left(s,2)='DE' and length(s)<>22) then return false;end if;
 s:=substr(s,5)||left(s,4);
 for i in 1..length(s) loop c:=substr(s,i,1);if c between 'A' and 'Z' then rem:=(rem*100+ascii(c)-55)%97;else rem:=(rem*10+c::int)%97;end if;end loop;
 return rem=1;
end$$;
revoke all on function private.hp_receipt_valid_iban(text) from public,anon,authenticated;
create or replace function public.hp_referee_receipt(p_actor uuid,p_club text,p_action text,p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare ctx jsonb; finance boolean; admin boolean; r private.hp_referee_receipts%rowtype; m record; b private.hp_referee_batches%rowtype; ids uuid[]; rid uuid; slot_no int; cents int; fee int; travel int; bytes bytea; evidence_text text; mime text; kind_value text; n text; claimant text; iban_value text; email_value text; note text; next_status text; target_id text;
begin
 ctx:=public.hp_actor_context(p_actor,p_club);
 if ctx is null or ctx->'modules'->>'referees' is distinct from 'true' or ctx->'modules'->>'organization' is distinct from 'true' then raise exception 'Access denied' using errcode='42501';end if;
 admin:=ctx->'roles' ? 'admin';
 finance:=exists(select 1 from private.hp_receipt_treasurers g where g.club_id=p_club and g.user_id=p_actor::text);
 if p_action='list' then
 return jsonb_build_object('canReview',finance,'canAdmin',admin,
 'treasurers',case when admin then coalesce((select jsonb_agg(user_id) from private.hp_receipt_treasurers where club_id=p_club),'[]'::jsonb) else '[]'::jsonb end,
 'batches',case when finance then coalesce((select jsonb_agg(to_jsonb(q)-'items'-'debtor_iban' order by q.created_at desc) from (select * from private.hp_referee_batches where club_id=p_club order by created_at desc limit 100) q),'[]'::jsonb) else '[]'::jsonb end,
 'items',coalesce((select jsonb_agg(to_jsonb(q)-'evidence'-'evidence_hash' order by q.created_at desc) from (select * from private.hp_referee_receipts where club_id=p_club and (finance or claimant_id=p_actor::text) order by created_at desc limit 500) q),'[]'::jsonb));
 elsif p_action='grant' then
 if not admin then raise exception 'Admin required' using errcode='42501';end if;
 target_id:=p_payload->>'userId';
 if not exists(select 1 from public.club_memberships where club_id=p_club and user_id=target_id and is_active and auth_user_id::text=user_id) or coalesce(p_payload->>'enabled','') not in('true','false') then raise exception 'Invalid member' using errcode='22023';end if;
 if p_payload->>'enabled'='true' then insert into private.hp_receipt_treasurers(club_id,user_id) values(p_club,target_id) on conflict do nothing;
 else delete from private.hp_receipt_treasurers where club_id=p_club and user_id=target_id;end if;
 insert into private.hp_receipt_authority_events(club_id,actor_id,target_id,enabled) values(p_club,p_actor::text,target_id,(p_payload->>'enabled')::boolean);
 return jsonb_build_object('ok',true);
 elsif p_action='batch_create' then
 if not finance then raise exception 'Treasurer required' using errcode='42501';end if;
 if jsonb_typeof(p_payload->'ids') is distinct from 'array' or jsonb_array_length(p_payload->'ids') not between 1 and 100 or coalesce(length(trim(p_payload->>'debtorName')),0) not between 2 and 70 or not private.hp_receipt_valid_iban(p_payload->>'debtorIban') or coalesce(p_payload->>'date','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or (p_payload->>'date')::date < (now() at time zone 'Europe/Berlin')::date then raise exception 'Invalid batch' using errcode='22023';end if;
 select array_agg(distinct v::uuid order by v::uuid) into ids from jsonb_array_elements_text(p_payload->'ids') v;
 if cardinality(ids)<>jsonb_array_length(p_payload->'ids') then raise exception 'Duplicate IDs' using errcode='22023';end if;
 perform 1 from private.hp_referee_receipts where club_id=p_club and id=any(ids) order by id for update;
 if (select count(*) from private.hp_referee_receipts where club_id=p_club and id=any(ids) and status='approved' and export_batch_id is null and claimant_id<>p_actor::text and private.hp_receipt_valid_iban(iban) and length(claimant_name)<=70)<>cardinality(ids) then raise exception 'Receipt not available for export' using errcode='40001';end if;
 insert into private.hp_referee_batches(club_id,created_by,debtor_name,debtor_iban,execution_date,items)
 select p_club,p_actor::text,trim(p_payload->>'debtorName'),upper(regexp_replace(p_payload->>'debtorIban','[[:space:]]','','g')),(p_payload->>'date')::date,jsonb_agg(jsonb_build_object('id',id,'name',claimant_name,'iban',iban,'cents',amount_cents) order by id) from private.hp_referee_receipts where club_id=p_club and id=any(ids) returning * into b;
 update private.hp_referee_receipts set status='exported',export_batch_id=b.id,revision=revision+1,updated_at=now() where club_id=p_club and id=any(ids);
 insert into private.hp_referee_receipt_events(receipt_id,club_id,actor_id,action,note) select unnest(ids),p_club,p_actor::text,'exported',b.id::text;
 return to_jsonb(b);
 elsif p_action='batch_get' then
 if not finance then raise exception 'Treasurer required' using errcode='42501';end if;
 select * into b from private.hp_referee_batches where club_id=p_club and id=(p_payload->>'id')::uuid;
 if not found then raise exception 'Batch denied' using errcode='42501';end if;
 return to_jsonb(b);
 elsif p_action='submit' then
 if not (ctx->'roles' ?| array['admin','board','trainer','team_warden','player']) then raise exception 'Submission denied' using errcode='42501';end if;
 select mt.id,mt.team_id,t.permanent_roles,mt.date_time,coalesce(mt.home_team,t.name)||' – '||coalesce(mt.away_team,mt.opponent) match_label,c.name club_name into m
 from public.matches mt join public.teams t on t.id=mt.team_id and t.club_id=mt.club_id join public.clubs c on c.id=mt.club_id
 where mt.id=p_payload->>'matchId' and mt.club_id=p_club and mt.match_type='HOME' and mt.date_time<=(now() at time zone 'Europe/Berlin') and not t.is_external and (t.referee_required or t.age_group='Senior' or lower(t.name) ~ '(^|[^a-z])([mw]?ja|a[ -]?jugend|jugend[ -]?a)([^a-z]|$)');
 if not found then raise exception 'Eligible home match not found' using errcode='22023';end if;
 if not (ctx->'roles' ?| array['admin','board']) and (not exists(select 1 from public.club_member_teams where club_id=p_club and user_id=p_actor::text and team_id=m.team_id) or not (ctx->'roles' ?| array['trainer','team_warden'] or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(m.permanent_roles)='array' then m.permanent_roles else '[]'::jsonb end) v where v->>'userId'=p_actor::text and lower(trim(v->>'roleName')) in ('mannschaftsführer','mannschaftsführerin','kapitän','kapitänin','captain')))) then raise exception 'Team authority denied' using errcode='42501';end if;
 if coalesce(p_payload->>'slot','') !~ '^[123]$' or coalesce(p_payload->>'amountCents','') !~ '^[0-9]{1,6}$' or coalesce(p_payload->>'feeCents','') !~ '^[0-9]{1,6}$' or coalesce(p_payload->>'travelCents','') !~ '^[0-9]{1,6}$' then raise exception 'Invalid receipt values' using errcode='22023';end if;
 slot_no:=(p_payload->>'slot')::int;cents:=(p_payload->>'amountCents')::int;fee:=(p_payload->>'feeCents')::int;travel:=(p_payload->>'travelCents')::int;
 kind_value:=p_payload->>'kind';mime:=p_payload->>'mime';evidence_text:=p_payload->>'evidence';
 n:=trim(p_payload->>'refereeName');claimant:=trim(p_payload->>'claimantName');iban_value:=upper(regexp_replace(coalesce(p_payload->>'iban',''),'[[:space:]]','','g'));email_value:=nullif(lower(trim(p_payload->>'refereeEmail')),'');
 if coalesce(kind_value,'') not in('digital','upload') or coalesce(mime,'') not in('image/png','image/jpeg','application/pdf') or (kind_value='digital' and (mime<>'image/png' or slot_no=3 or email_value is null)) or (email_value is not null and (length(email_value)>254 or email_value !~ '^[^[:space:]<>@,;]+@[^[:space:]<>@,;]+[.][^[:space:]<>@,;]+$')) or coalesce(length(evidence_text),0) not between 20 and 2800000 or p_payload->>'confirmed' is distinct from 'true' or cents not between 1 and 100000 or fee+travel<>cents or coalesce(length(n),0) not between 2 and 160 or coalesce(length(claimant),0) not between 2 and 70 or not private.hp_receipt_valid_iban(iban_value) then raise exception 'Invalid receipt' using errcode='22023';end if;
 bytes:=decode(evidence_text,'base64');
 if octet_length(bytes)>2000000 or (mime='image/png' and substring(bytes from 1 for 8)<>decode('89504e470d0a1a0a','hex')) or (mime='image/jpeg' and substring(bytes from 1 for 3)<>decode('ffd8ff','hex')) or (mime='application/pdf' and substring(bytes from 1 for 5)<>decode('255044462d','hex')) then raise exception 'Invalid file' using errcode='22023';end if;
 perform pg_advisory_xact_lock(hashtextextended('hp:receipt:'||p_club||':'||m.id,0));
 if exists(select 1 from private.hp_referee_receipts x where x.club_id=p_club and x.match_id=m.id and x.status<>'rejected' and (x.slot=slot_no or x.slot=3 or slot_no=3)) then raise exception 'Receipt already exists' using errcode='23505';end if;
 insert into private.hp_referee_receipts(club_id,match_id,team_id,claimant_id,slot,kind,referee_name,claimant_name,amount_cents,iban,evidence_mime,evidence,evidence_hash,payment_confirmed,fee_cents,travel_cents,referee_email,match_label,match_date,club_name)
 values(p_club,m.id,m.team_id,p_actor::text,slot_no,kind_value,n,claimant,cents,iban_value,mime,evidence_text,encode(sha256(bytes),'hex'),true,fee,travel,email_value,m.match_label,m.date_time,m.club_name) returning * into r;
 insert into private.hp_referee_receipt_events(receipt_id,club_id,actor_id,action) values(r.id,p_club,p_actor::text,'submitted');
 return to_jsonb(r)-'evidence'-'evidence_hash';
 elsif p_action in('get','review','mail_reserve','mail_finish') then
 rid:=(p_payload->>'id')::uuid;
 select * into r from private.hp_referee_receipts where club_id=p_club and id=rid for update;
 if not found or not (finance or r.claimant_id=p_actor::text) then raise exception 'Access denied' using errcode='42501';end if;
 if p_action='get' then return to_jsonb(r)-'evidence_hash';end if;
 if p_action='mail_reserve' then
 if r.kind<>'digital' or r.referee_email is null or r.email_state not in('pending','failed') or r.email_attempts>=3 then raise exception 'Mail unavailable or already attempted' using errcode='40001';end if;
 update private.hp_referee_receipts set email_state='sending',email_attempts=email_attempts+1 where id=rid returning * into r;
 return to_jsonb(r)-'evidence_hash';
 elsif p_action='mail_finish' then
 if r.email_state<>'sending' or coalesce(p_payload->>'state','') not in('sent','failed','uncertain') then raise exception 'Invalid mail transition' using errcode='22023';end if;
 update private.hp_referee_receipts set email_state=p_payload->>'state' where id=rid returning * into r;
 insert into private.hp_referee_receipt_events(receipt_id,club_id,actor_id,action) values(r.id,p_club,p_actor::text,'mail_'||r.email_state);
 return to_jsonb(r)-'evidence'-'evidence_hash';
 end if;
 if not finance or r.claimant_id=p_actor::text then raise exception 'Independent review required' using errcode='42501';end if;
 if coalesce(p_payload->>'revision','') !~ '^[0-9]{1,8}$' or (p_payload->>'revision')::int<>r.revision then raise exception 'Stale receipt' using errcode='40001';end if;
 next_status:=p_payload->>'status';note:=trim(p_payload->>'note');
 if coalesce(length(note),0) not between 3 and 500 or next_status is null or not ((r.status='submitted' and next_status in('approved','rejected')) or (r.status in('approved','exported') and next_status='paid')) or (next_status='approved' and (p_payload->'checks'->>'receipt' is distinct from 'true' or p_payload->'checks'->>'amount' is distinct from 'true' or p_payload->'checks'->>'recipient' is distinct from 'true' or p_payload->'checks'->>'duplicate' is distinct from 'true')) then raise exception 'Invalid transition' using errcode='22023';end if;
 update private.hp_referee_receipts set status=next_status,revision=revision+1,updated_at=now(),reviewed_by=p_actor::text,review_note=note,paid_at=case when next_status='paid' then now() else null end where id=rid returning * into r;
 insert into private.hp_referee_receipt_events(receipt_id,club_id,actor_id,action,note) values(r.id,p_club,p_actor::text,next_status,note);
 return to_jsonb(r)-'evidence'-'evidence_hash';
 end if;
 raise exception 'Unknown action' using errcode='22023';
end$$;
revoke all on function public.hp_referee_receipt(uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.hp_referee_receipt(uuid,text,text,jsonb) to service_role;
commit;
