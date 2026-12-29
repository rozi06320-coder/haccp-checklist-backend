-- Phase 2 SQL Editor rehearsal. Inline migration body; transaction always rolls back.
begin;


insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('cash-deposit-evidence','cash-deposit-evidence',false,5242880,
  array['image/jpeg','image/png','image/webp'])
on conflict(id) do update set public=false,file_size_limit=excluded.file_size_limit,
  allowed_mime_types=excluded.allowed_mime_types;

create table public.cash_deposit_batches (
 id uuid primary key,
 organization_id uuid not null references public.organizations(id) on delete restrict,
 branch_id uuid not null,
 actor_user_id uuid not null references public.profiles(id) on delete restrict,
 sales_date_from date not null,
 sales_date_to date not null,
 actual_deposit_date date not null,
 submitted_at timestamptz not null default pg_catalog.statement_timestamp(),
 amount_sar numeric(18,2) not null check(amount_sar>0),
 preview_token text not null check(preview_token~'^[0-9a-f]{32}$'),
 idempotency_key uuid not null,
 request_hash text not null check(request_hash~'^[0-9a-f]{32}$'),
 constraint cash_deposit_batches_branch_scope foreign key(branch_id,organization_id)
  references public.branches(id,organization_id) on delete restrict,
 constraint cash_deposit_batches_dates check(sales_date_to>=sales_date_from
  and sales_date_to-sales_date_from<=30),
 unique(actor_user_id,idempotency_key),
 unique(id,organization_id,branch_id)
);
create index cash_deposit_batches_branch_history on public.cash_deposit_batches
 (organization_id,branch_id,submitted_at desc,id desc);
create index cash_deposit_batches_transaction_date on public.cash_deposit_batches
 (organization_id,actual_deposit_date,branch_id);

create table public.cash_deposit_allocations (
 id uuid primary key default gen_random_uuid(),
 batch_id uuid not null,
 organization_id uuid not null,
 branch_id uuid not null,
 sales_business_date date not null,
 case_id uuid not null references public.sales_tracking_report_cases(id) on delete restrict,
 source_report_id uuid not null references public.sales_tracking_reports(id) on delete restrict,
 source_version_number bigint not null check(source_version_number>=1),
 source_branch_revision bigint not null check(source_branch_revision>=0),
 source_submitted_at timestamptz not null,
 amount_sar numeric(18,2) not null check(amount_sar>0),
 constraint cash_deposit_allocations_batch_scope foreign key(batch_id,organization_id,branch_id)
  references public.cash_deposit_batches(id,organization_id,branch_id) on delete restrict,
 unique(organization_id,branch_id,sales_business_date),
 unique(batch_id,sales_business_date)
);
create index cash_deposit_allocations_case_idx on public.cash_deposit_allocations(case_id);
create index cash_deposit_allocations_sales_month_idx on public.cash_deposit_allocations
 (organization_id,sales_business_date,branch_id);

create table public.cash_deposit_evidence (
 id uuid primary key,
 batch_id uuid not null unique references public.cash_deposit_batches(id) on delete restrict,
 organization_id uuid not null,
 branch_id uuid not null,
 bucket_id text not null default 'cash-deposit-evidence' check(bucket_id='cash-deposit-evidence'),
 storage_path text not null unique,
 original_filename text not null check(length(original_filename) between 1 and 180
  and original_filename=btrim(original_filename)),
 mime_type text not null check(mime_type in ('image/jpeg','image/png','image/webp')),
 size_bytes bigint not null check(size_bytes between 1 and 5242880),
 uploaded_by_user_id uuid not null references public.profiles(id) on delete restrict,
 created_at timestamptz not null default pg_catalog.statement_timestamp(),
 constraint cash_deposit_evidence_batch_scope foreign key(batch_id,organization_id,branch_id)
  references public.cash_deposit_batches(id,organization_id,branch_id) on delete restrict
);

create table public.cash_deposit_audit_events (
 id uuid primary key default gen_random_uuid(),
 batch_id uuid not null references public.cash_deposit_batches(id) on delete restrict,
 organization_id uuid not null,
 branch_id uuid not null,
 actor_user_id uuid not null references public.profiles(id) on delete restrict,
 event_type text not null check(event_type='submitted'),
 occurred_at timestamptz not null default pg_catalog.statement_timestamp(),
 amount_sar numeric(18,2) not null check(amount_sar>0),
 unique(batch_id,event_type)
);

create function private.reject_cash_deposit_mutation() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 raise exception 'recorded cash deposit is immutable' using errcode='55000';
end;
$$;
create trigger cash_deposit_batches_immutable before update or delete on public.cash_deposit_batches
 for each row execute function private.reject_cash_deposit_mutation();
create trigger cash_deposit_allocations_immutable before update or delete on public.cash_deposit_allocations
 for each row execute function private.reject_cash_deposit_mutation();
create trigger cash_deposit_evidence_immutable before update or delete on public.cash_deposit_evidence
 for each row execute function private.reject_cash_deposit_mutation();
create trigger cash_deposit_audit_events_immutable before update or delete on public.cash_deposit_audit_events
 for each row execute function private.reject_cash_deposit_mutation();

-- One source row per business date. Missing and draft dates have NULL cash, never zero.
create function private.cash_deposit_source_dates(p_organization_id uuid,p_branch_id uuid,
 p_from date,p_to date)
returns table(business_date date,case_id uuid,report_id uuid,version_number bigint,
 branch_revision bigint,source_submitted_at timestamptz,actual_cash numeric,
 source_state text,allocated boolean)
language sql stable security definer set search_path='' as $$
 select d.day::date,c.id,r.id,r.version_number,r.branch_revision,r.submitted_at,
  case when r.state='submitted' and r.submitted_at is not null
   and r.currency_code='SAR' and r.case_id=c.id and r.organization_id=c.organization_id
   and r.branch_id=c.branch_id and r.business_date=c.business_date
   then coalesce((select sum(s.actual_cash) from public.sales_tracking_sales_rows s
    where s.report_id=r.id and s.entry_date=d.day::date),0) else null end,
  case when c.id is null then 'missing'
   when r.id is null then 'draft_or_missing'
   when r.state<>'submitted' or r.submitted_at is null then 'draft_or_missing'
   when r.case_id is distinct from c.id or r.organization_id is distinct from c.organization_id
    or r.branch_id is distinct from c.branch_id or r.business_date is distinct from c.business_date
    then 'invalid_authority'
   when r.currency_code<>'SAR' then 'non_sar' else 'submitted' end,
  exists(select 1 from public.cash_deposit_allocations a
   where a.organization_id=p_organization_id and a.branch_id=p_branch_id
    and a.sales_business_date=d.day::date)
 from pg_catalog.generate_series(p_from,p_to,interval '1 day') d(day)
 left join public.sales_tracking_report_cases c on c.organization_id=p_organization_id
  and c.branch_id=p_branch_id and c.business_date=d.day::date
 left join public.sales_tracking_reports r on r.id=c.authoritative_report_id
$$;

create function private.cash_deposit_preview_token(p_organization_id uuid,p_branch_id uuid,
 p_from date,p_to date) returns text
language sql stable security definer set search_path='' as $$
 select md5(coalesce(string_agg(
  x.business_date::text||':'||coalesce(x.case_id::text,'-')||':'||
  coalesce(x.report_id::text,'-')||':'||coalesce(x.version_number::text,'-')||':'||
  coalesce(x.branch_revision::text,'-')||':'||coalesce(x.actual_cash::text,'-')||':'||
  x.source_state||':'||x.allocated::text,'|' order by x.business_date),''))
 from private.cash_deposit_source_dates(p_organization_id,p_branch_id,p_from,p_to) x
$$;

create function private.validate_cash_deposit_range(p_from date,p_to date,p_current date)
returns void language plpgsql immutable security definer set search_path='' as $$
begin
 if p_from is null or p_to is null or p_current is null or p_to<p_from
  or p_to-p_from>30 or p_to>p_current then
  raise exception 'invalid cash deposit date range' using errcode='22023';
 end if;
end;
$$;

create function public.preview_branch_cash_deposit(actor_user_id uuid,target_branch_id uuid,
 sales_date_from date,sales_date_to date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare context_row record; result_rows jsonb; total numeric; blocked_count bigint;
begin
 select * into strict context_row from private.phase2_branch_context(actor_user_id,target_branch_id);
 perform private.validate_cash_deposit_range(sales_date_from,sales_date_to,context_row.business_date);
 select coalesce(jsonb_agg(jsonb_build_object('business_date',x.business_date,
  'source_state',x.source_state,'already_deposited',x.allocated,
  'actual_cash_sar',x.actual_cash,'case_id',x.case_id,'report_id',x.report_id,
  'version_number',x.version_number) order by x.business_date),'[]'::jsonb),
  coalesce(sum(x.actual_cash) filter(where x.source_state='submitted' and not x.allocated),0),
  count(*) filter(where x.source_state<>'submitted')
 into result_rows,total,blocked_count
 from private.cash_deposit_source_dates(context_row.organization_id,target_branch_id,
  sales_date_from,sales_date_to) x;
 return jsonb_build_object('organization_id',context_row.organization_id,'branch_id',target_branch_id,
  'sales_date_from',sales_date_from,'sales_date_to',sales_date_to,
  'current_business_date',context_row.business_date,'source_dates',result_rows,
  'required_cash_sar',total,'blocked_dates',blocked_count,
  'preview_token',private.cash_deposit_preview_token(context_row.organization_id,target_branch_id,
   sales_date_from,sales_date_to));
exception when no_data_found or too_many_rows then
 raise exception 'cash deposit access denied' using errcode='42501';
end;
$$;

create function public.submit_branch_cash_deposit(actor_user_id uuid,target_branch_id uuid,
 sales_date_from date,sales_date_to date,actual_deposit_date date,
 batch_id uuid,idempotency_key uuid,preview_token text,evidence_metadata jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare context_row record; previous public.cash_deposit_batches%rowtype;
 source_row record; amount numeric:=0; item_count integer:=0; expected_path text;
 request_digest text; evidence_id uuid; mime text; size_bytes bigint; filename text;
 evidence_object storage.objects%rowtype;
begin
 select * into strict context_row from private.phase2_branch_context(actor_user_id,target_branch_id);
 perform private.validate_cash_deposit_range(sales_date_from,sales_date_to,context_row.business_date);
 if actual_deposit_date is null or actual_deposit_date<sales_date_from
  or actual_deposit_date>context_row.business_date
  or batch_id is null or idempotency_key is null or preview_token is null then
  raise exception 'invalid cash deposit submission' using errcode='22023';
 end if;
 request_digest:=md5(sales_date_from::text||':'||sales_date_to::text||':'||
  actual_deposit_date::text||':'||batch_id::text||':'||preview_token||':'||
  coalesce(evidence_metadata::text,''));
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
  actor_user_id::text||':'||idempotency_key::text||':cash_deposit_idempotency',0));
 select * into previous from public.cash_deposit_batches b
 where b.actor_user_id=submit_branch_cash_deposit.actor_user_id
  and b.idempotency_key=submit_branch_cash_deposit.idempotency_key;
 if found then
  if previous.request_hash<>request_digest or previous.branch_id<>target_branch_id then
   raise sqlstate 'PT409' using message='cash deposit idempotency conflict';
  end if;
  return jsonb_build_object('batch_id',previous.id,'amount_sar',previous.amount_sar,
   'submitted_at',previous.submitted_at,'idempotent_replay',true);
 end if;
 -- Case rows are the correction synchronization point. Never lock report after case:
 -- correction paths lock report then case, so avoiding a reverse lock order prevents cycles.
 perform 1 from public.sales_tracking_report_cases c
 where c.organization_id=context_row.organization_id and c.branch_id=target_branch_id
  and c.business_date between sales_date_from and sales_date_to
 order by c.business_date for update;
 if preview_token<>private.cash_deposit_preview_token(context_row.organization_id,target_branch_id,
  sales_date_from,sales_date_to) then
  raise sqlstate 'PT409' using message='cash deposit preview changed';
 end if;
 for source_row in select * from private.cash_deposit_source_dates(context_row.organization_id,target_branch_id,
  sales_date_from,sales_date_to) order by business_date loop
  if source_row.source_state<>'submitted' then
   raise exception 'cash deposit requires submitted SAR sales reports' using errcode='22023';
  end if;
  if source_row.actual_cash<>round(source_row.actual_cash,2)
   or source_row.actual_cash>9999999999999999.99 then
   raise exception 'invalid SAR cash precision' using errcode='22023';
  end if;
  if not source_row.allocated and source_row.actual_cash>0 then
   amount:=amount+source_row.actual_cash;item_count:=item_count+1;
  end if;
 end loop;
 if item_count=0 or amount>9999999999999999.99 then
  raise exception 'no positive cash deposit outstanding' using errcode='22023';
 end if;
 if evidence_metadata is null or jsonb_typeof(evidence_metadata)<>'object'
  or evidence_metadata ?| array['bucket_id','deleted_at','report_id'] then
  raise exception 'invalid cash deposit evidence' using errcode='22023';
 end if;
 begin
  evidence_id:=(evidence_metadata->>'id')::uuid;
  size_bytes:=(evidence_metadata->>'size_bytes')::bigint;
 exception when invalid_text_representation or numeric_value_out_of_range then
  raise exception 'invalid cash deposit evidence' using errcode='22023';
 end;
 mime:=evidence_metadata->>'mime_type';filename:=evidence_metadata->>'original_filename';
 if evidence_id is null or mime not in ('image/jpeg','image/png','image/webp')
  or size_bytes is null or size_bytes<1 or size_bytes>5242880
  or filename is null or filename<>btrim(filename) or length(filename) not between 1 and 180 then
  raise exception 'invalid cash deposit evidence' using errcode='22023';
 end if;
 expected_path:=context_row.organization_id::text||'/'||target_branch_id::text||
  '/cash-deposits/'||batch_id::text||'/'||evidence_id::text||
  case mime when 'image/jpeg' then '.jpg' when 'image/png' then '.png' else '.webp' end;
 if evidence_metadata->>'storage_path' is distinct from expected_path then
  raise exception 'cash deposit evidence object missing or path invalid' using errcode='22023';
 end if;
 select * into evidence_object from storage.objects o
 where o.bucket_id='cash-deposit-evidence' and o.name=expected_path for update;
 if not found or evidence_object.metadata->>'mimetype' is distinct from mime
  or coalesce(evidence_object.metadata->>'size','') !~ '^[0-9]+$'
  or (evidence_object.metadata->>'size')::bigint is distinct from size_bytes then
  raise exception 'cash deposit evidence object missing or metadata mismatch' using errcode='22023';
 end if;
 insert into public.cash_deposit_batches(id,organization_id,branch_id,actor_user_id,
  sales_date_from,sales_date_to,actual_deposit_date,amount_sar,preview_token,
  idempotency_key,request_hash)
 values(batch_id,context_row.organization_id,target_branch_id,actor_user_id,
  sales_date_from,sales_date_to,actual_deposit_date,amount,preview_token,
  idempotency_key,request_digest);
 insert into public.cash_deposit_allocations(batch_id,organization_id,branch_id,
  sales_business_date,case_id,source_report_id,source_version_number,
  source_branch_revision,source_submitted_at,amount_sar)
 select batch_id,context_row.organization_id,target_branch_id,x.business_date,x.case_id,
  x.report_id,x.version_number,x.branch_revision,x.source_submitted_at,x.actual_cash
 from private.cash_deposit_source_dates(context_row.organization_id,target_branch_id,
  sales_date_from,sales_date_to) x
 where x.source_state='submitted' and not x.allocated and x.actual_cash>0;
 insert into public.cash_deposit_evidence(id,batch_id,organization_id,branch_id,
  storage_path,original_filename,mime_type,size_bytes,uploaded_by_user_id)
 values(evidence_id,batch_id,context_row.organization_id,target_branch_id,
  expected_path,filename,mime,size_bytes,actor_user_id);
 insert into public.cash_deposit_audit_events(batch_id,organization_id,branch_id,
  actor_user_id,event_type,amount_sar)
 values(batch_id,context_row.organization_id,target_branch_id,actor_user_id,'submitted',amount);
 return jsonb_build_object('batch_id',batch_id,'amount_sar',amount,
  'actual_deposit_date',actual_deposit_date,'idempotent_replay',false);
exception when no_data_found or too_many_rows then
 raise exception 'cash deposit access denied' using errcode='42501';
end;
$$;

-- Manager authority is organization-scoped and does not require an active branch.
create function private.cash_deposit_can_manage(actor uuid,org uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select private.actor_manages_active_organization(actor,org)
$$;

create function private.cash_deposit_history_rows(p_org uuid,p_branch uuid,p_from date,p_to date,
 p_limit integer,p_offset integer)
returns jsonb language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object(
  'batch_id',b.id,'branch_id',b.branch_id,'sales_date_from',b.sales_date_from,
  'sales_date_to',b.sales_date_to,'actual_deposit_date',b.actual_deposit_date,
  'submitted_at',b.submitted_at,'deposited_sar',b.amount_sar,
  'current_actual_cash_sar',t.current_actual_cash_sar,
  'source_snapshot_sar',coalesce(t.source_snapshot_sar,0),
  'discrepancy_sar',t.current_actual_cash_sar-t.source_snapshot_sar,
  'outstanding_sar',coalesce(t.outstanding_sar,0),
  'excess_sar',coalesce(t.excess_sar,0),
  'evidence_id',e.id) order by b.submitted_at desc,b.id desc),'[]'::jsonb)
 from (select * from public.cash_deposit_batches b
  where b.organization_id=p_org and (p_branch is null or b.branch_id=p_branch)
   and b.sales_date_from<=p_to and b.sales_date_to>=p_from
  order by b.submitted_at desc,b.id desc limit p_limit offset p_offset) b
 left join lateral (
  select sum(a.amount_sar) as source_snapshot_sar,
   sum(current_source.actual_cash) as current_actual_cash_sar,
   sum(greatest(current_source.actual_cash-a.amount_sar,0)) as outstanding_sar,
   sum(greatest(a.amount_sar-current_source.actual_cash,0)) as excess_sar
  from public.cash_deposit_allocations a
  left join lateral (select sum(s.actual_cash) as actual_cash
    from public.sales_tracking_report_cases c
     join public.sales_tracking_reports r on r.id=c.authoritative_report_id
      and r.case_id=c.id and r.state='submitted' and r.submitted_at is not null
     join public.sales_tracking_sales_rows s on s.report_id=r.id
     where c.id=a.case_id) current_source on true
  where a.batch_id=b.id
 ) t on true
 left join public.cash_deposit_evidence e on e.batch_id=b.id
$$;

create function public.list_branch_cash_deposits(actor_user_id uuid,target_branch_id uuid,
 date_from date,date_to date,page_limit integer default 50,page_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare c record; total bigint;
begin
 select * into strict c from private.phase2_branch_context(actor_user_id,target_branch_id);
 if date_from is null or date_to is null or date_to<date_from or page_limit not between 1 and 100
  or page_offset not between 0 and 10000 then
  raise exception 'invalid cash deposit history filter' using errcode='22023';
 end if;
 select count(*) into total from public.cash_deposit_batches b
 where b.organization_id=c.organization_id and b.branch_id=target_branch_id
  and b.sales_date_from<=date_to and b.sales_date_to>=date_from;
 return jsonb_build_object('total_count',total,'items',
  private.cash_deposit_history_rows(c.organization_id,target_branch_id,date_from,date_to,
   page_limit,page_offset));
exception when no_data_found or too_many_rows then
 raise exception 'cash deposit access denied' using errcode='42501';
end;
$$;

create function public.list_managed_cash_deposits(actor_user_id uuid,target_organization_id uuid,
 branch_filter uuid,date_from date,date_to date,page_limit integer default 50,
 page_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare total bigint;
begin
 if not private.cash_deposit_can_manage(actor_user_id,target_organization_id) then
  raise exception 'cash deposit access denied' using errcode='42501';
 end if;
 if branch_filter is not null and not exists(select 1 from public.branches b
  where b.id=branch_filter and b.organization_id=target_organization_id) then
  raise exception 'cash deposit branch denied' using errcode='42501';
 end if;
 if date_from is null or date_to is null or date_to<date_from or page_limit not between 1 and 100
  or page_offset not between 0 and 10000 then
  raise exception 'invalid cash deposit history filter' using errcode='22023';
 end if;
 select count(*) into total from public.cash_deposit_batches b
 where b.organization_id=target_organization_id and (branch_filter is null or b.branch_id=branch_filter)
  and b.sales_date_from<=date_to and b.sales_date_to>=date_from;
 return jsonb_build_object('total_count',total,'items',
  private.cash_deposit_history_rows(target_organization_id,branch_filter,date_from,date_to,
   page_limit,page_offset));
end;
$$;

-- Sales-date reporting uses cases once each; transaction-date reporting uses batches once each.
create function private.cash_deposit_monthly_summary(p_org uuid,p_branch uuid,p_month date)
returns jsonb language sql stable security definer set search_path='' as $$
 with bounds as (select date_trunc('month',p_month)::date as first_day,
  (date_trunc('month',p_month)+interval '1 month')::date as next_day),
 sources as (
  select c.id,c.organization_id,c.branch_id,c.business_date,
   case when r.state='submitted' and r.submitted_at is not null and r.currency_code='SAR'
    then coalesce((select sum(s.actual_cash) from public.sales_tracking_sales_rows s
     where s.report_id=r.id),0) else null end as actual_cash,
   a.id as allocation_id,a.amount_sar as deposited_sar
  from public.sales_tracking_report_cases c
  left join public.sales_tracking_reports r on r.id=c.authoritative_report_id
   and r.case_id=c.id and r.organization_id=c.organization_id and r.branch_id=c.branch_id
   and r.business_date=c.business_date
  left join public.cash_deposit_allocations a on a.case_id=c.id
  cross join bounds d
  where c.organization_id=p_org and (p_branch is null or c.branch_id=p_branch)
   and c.business_date>=d.first_day and c.business_date<d.next_day
 ), sales_totals as (
  select coalesce(sum(s.actual_cash),0) as required_sar,
   coalesce(sum(s.deposited_sar),0) as deposited_sar,
   coalesce(sum(s.actual_cash-s.deposited_sar)
    filter(where s.allocation_id is not null and s.actual_cash is not null),0) as discrepancy_sar,
   coalesce(sum(greatest(s.actual_cash-coalesce(s.deposited_sar,0),0)),0) as outstanding_sar,
   coalesce(sum(greatest(s.deposited_sar-s.actual_cash,0)),0) as excess_sar,
   count(*) filter(where s.actual_cash is not null) as submitted_dates
  from sources s
 ), deposit_totals as (
  select coalesce(sum(b.amount_sar),0) as transaction_date_deposited_sar,
   count(*) as transaction_count
  from public.cash_deposit_batches b cross join bounds d
  where b.organization_id=p_org and (p_branch is null or b.branch_id=p_branch)
   and b.actual_deposit_date>=d.first_day and b.actual_deposit_date<d.next_day
 )
 select jsonb_build_object('month',date_trunc('month',p_month)::date,
  'required_sar',s.required_sar,'deposited_sar',s.deposited_sar,
  'outstanding_sar',s.outstanding_sar,'excess_sar',s.excess_sar,
  'discrepancy_sar',s.discrepancy_sar,'submitted_sales_dates',s.submitted_dates,
  'transaction_date_deposited_sar',t.transaction_date_deposited_sar,
  'transaction_count',t.transaction_count)
 from sales_totals s cross join deposit_totals t
$$;

create function public.get_branch_cash_deposit_monthly_summary(actor_user_id uuid,
 target_branch_id uuid,target_month date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare c record;
begin
 select * into strict c from private.phase2_branch_context(actor_user_id,target_branch_id);
 if target_month is null then raise exception 'invalid cash deposit month' using errcode='22023';end if;
 return private.cash_deposit_monthly_summary(c.organization_id,target_branch_id,target_month);
exception when no_data_found or too_many_rows then
 raise exception 'cash deposit access denied' using errcode='42501';
end;
$$;

create function public.get_managed_cash_deposit_monthly_summary(actor_user_id uuid,
 target_organization_id uuid,target_month date,branch_filter uuid default null) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if not private.cash_deposit_can_manage(actor_user_id,target_organization_id)
  or (branch_filter is not null and not exists(select 1 from public.branches b
   where b.id=branch_filter and b.organization_id=target_organization_id)) then
  raise exception 'cash deposit access denied' using errcode='42501';
 end if;
 if target_month is null then raise exception 'invalid cash deposit month' using errcode='22023';end if;
 return private.cash_deposit_monthly_summary(target_organization_id,branch_filter,target_month);
end;
$$;

create function public.get_cash_deposit_evidence(actor_user_id uuid,target_batch_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare b public.cash_deposit_batches%rowtype;e public.cash_deposit_evidence%rowtype;
begin
 select * into b from public.cash_deposit_batches x where x.id=target_batch_id;
 if not found then raise exception 'cash deposit evidence denied' using errcode='42501';end if;
 if not private.cash_deposit_can_manage(actor_user_id,b.organization_id) and not
  private.actor_can_read_operational_branch(actor_user_id,b.branch_id) then
  raise exception 'cash deposit evidence denied' using errcode='42501';
 end if;
 select * into strict e from public.cash_deposit_evidence x where x.batch_id=b.id;
 return jsonb_build_object('bucket_id',e.bucket_id,'storage_path',e.storage_path,
  'mime_type',e.mime_type,'size_bytes',e.size_bytes,'original_filename',e.original_filename);
exception when no_data_found or too_many_rows then
 raise exception 'cash deposit evidence denied' using errcode='42501';
end;
$$;

create function private.protect_recorded_cash_deposit_object() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if old.bucket_id='cash-deposit-evidence' and exists(
  select 1 from public.cash_deposit_evidence e where e.storage_path=old.name) then
  raise exception 'recorded cash deposit evidence is immutable' using errcode='55000';
 end if;
 if tg_op='UPDATE' then return new;end if;
 return old;
end;
$$;
create trigger cash_deposit_recorded_object_immutable before update or delete on storage.objects
 for each row execute function private.protect_recorded_cash_deposit_object();

alter table public.cash_deposit_batches enable row level security;
alter table public.cash_deposit_allocations enable row level security;
alter table public.cash_deposit_evidence enable row level security;
alter table public.cash_deposit_audit_events enable row level security;
revoke all on public.cash_deposit_batches,public.cash_deposit_allocations,
 public.cash_deposit_evidence,public.cash_deposit_audit_events
 from public,anon,authenticated,service_role;
revoke all on function private.reject_cash_deposit_mutation(),
 private.cash_deposit_source_dates(uuid,uuid,date,date),
 private.cash_deposit_preview_token(uuid,uuid,date,date),
 private.validate_cash_deposit_range(date,date,date),
 private.cash_deposit_can_manage(uuid,uuid),
 private.cash_deposit_history_rows(uuid,uuid,date,date,integer,integer),
 private.cash_deposit_monthly_summary(uuid,uuid,date),
 private.protect_recorded_cash_deposit_object()
 from public,anon,authenticated,service_role;
revoke all on function public.preview_branch_cash_deposit(uuid,uuid,date,date),
 public.submit_branch_cash_deposit(uuid,uuid,date,date,date,uuid,uuid,text,jsonb),
 public.list_branch_cash_deposits(uuid,uuid,date,date,integer,integer),
 public.list_managed_cash_deposits(uuid,uuid,uuid,date,date,integer,integer),
 public.get_branch_cash_deposit_monthly_summary(uuid,uuid,date),
 public.get_managed_cash_deposit_monthly_summary(uuid,uuid,date,uuid),
 public.get_cash_deposit_evidence(uuid,uuid)
 from public,anon,authenticated;
grant execute on function public.preview_branch_cash_deposit(uuid,uuid,date,date),
 public.submit_branch_cash_deposit(uuid,uuid,date,date,date,uuid,uuid,text,jsonb),
 public.list_branch_cash_deposits(uuid,uuid,date,date,integer,integer),
 public.list_managed_cash_deposits(uuid,uuid,uuid,date,date,integer,integer),
 public.get_branch_cash_deposit_monthly_summary(uuid,uuid,date),
 public.get_managed_cash_deposit_monthly_summary(uuid,uuid,date,uuid),
 public.get_cash_deposit_evidence(uuid,uuid)
 to service_role;

-- Phase 2 postdeploy verification. Read-only; one SQL Editor result set.
with expected_tables(name) as (values
 ('cash_deposit_batches'),('cash_deposit_allocations'),('cash_deposit_evidence'),
 ('cash_deposit_audit_events')),
expected_rpcs(signature) as (values
 ('public.preview_branch_cash_deposit(uuid,uuid,date,date)'),
 ('public.submit_branch_cash_deposit(uuid,uuid,date,date,date,uuid,uuid,text,jsonb)'),
 ('public.list_branch_cash_deposits(uuid,uuid,date,date,integer,integer)'),
 ('public.list_managed_cash_deposits(uuid,uuid,uuid,date,date,integer,integer)'),
 ('public.get_branch_cash_deposit_monthly_summary(uuid,uuid,date)'),
 ('public.get_managed_cash_deposit_monthly_summary(uuid,uuid,date,uuid)'),
 ('public.get_cash_deposit_evidence(uuid,uuid)')),
checks as (
 select 'table:'||t.name as check_name,
  case when c.oid is not null and c.relrowsecurity
   and not has_table_privilege('anon',c.oid,'INSERT')
   and not has_table_privilege('anon',c.oid,'UPDATE')
   and not has_table_privilege('anon',c.oid,'DELETE')
   and not has_table_privilege('anon',c.oid,'TRUNCATE')
   and not has_table_privilege('authenticated',c.oid,'INSERT')
   and not has_table_privilege('authenticated',c.oid,'UPDATE')
   and not has_table_privilege('authenticated',c.oid,'DELETE')
   and not has_table_privilege('authenticated',c.oid,'TRUNCATE')
   and not has_any_column_privilege('anon',c.oid,'INSERT')
   and not has_any_column_privilege('anon',c.oid,'UPDATE')
   and not has_any_column_privilege('authenticated',c.oid,'INSERT')
   and not has_any_column_privilege('authenticated',c.oid,'UPDATE')
  then 'PASS' else 'BLOCKED' end status,
  jsonb_build_object('oid',c.oid,'rls',c.relrowsecurity,'acl',c.relacl)::text detail
 from expected_tables t left join pg_catalog.pg_class c
  on c.oid=to_regclass('public.'||t.name)
 union all select 'rpc:'||r.signature,
  case when p.oid is not null and p.prokind in ('f','p') and p.prosecdef
   and exists(select 1 from unnest(p.proconfig) as cfg(setting)
    where cfg.setting in ('search_path=','search_path=""'))
   and has_function_privilege('service_role',p.oid,'EXECUTE')
   and not has_function_privilege('anon',p.oid,'EXECUTE')
   and not has_function_privilege('authenticated',p.oid,'EXECUTE')
  then 'PASS' else 'BLOCKED' end,
  jsonb_build_object('oid',p.oid,'security_definer',p.prosecdef,
   'proconfig',p.proconfig,'acl',p.proacl)::text
 from expected_rpcs r left join pg_catalog.pg_proc p on p.oid=to_regprocedure(r.signature)
 union all select 'private_evidence_bucket',
  case when exists(select 1 from storage.buckets b where b.id='cash-deposit-evidence'
   and not b.public and b.file_size_limit=5242880) then 'PASS' else 'BLOCKED' end,
  (select jsonb_build_object('public',b.public,'file_size_limit',b.file_size_limit,
   'allowed_mime_types',b.allowed_mime_types)::text from storage.buckets b
   where b.id='cash-deposit-evidence')
 union all select 'deposit_batch_count','OBSERVED',count(*)::text from public.cash_deposit_batches
 union all select 'deposit_allocation_count','OBSERVED',count(*)::text from public.cash_deposit_allocations
 union all select 'deposit_evidence_count','OBSERVED',count(*)::text from public.cash_deposit_evidence
 union all select 'deposit_audit_count','OBSERVED',count(*)::text from public.cash_deposit_audit_events
 union all select 'source_case_count','OBSERVED',count(*)::text from public.sales_tracking_report_cases
 union all select 'source_report_count','OBSERVED',count(*)::text from public.sales_tracking_reports
 union all select 'source_sales_row_count','OBSERVED',count(*)::text from public.sales_tracking_sales_rows
), final_results as (
 select check_name,status,detail from checks
 union all select 'overall_verdict',
  case when count(*) filter(where status='BLOCKED')=0 then 'PASS' else 'BLOCKED' end,
  format('%s checks; %s blocked',count(*),count(*) filter(where status='BLOCKED')) from checks
)
select check_name,status,detail from final_results
order by case when check_name='overall_verdict' then 1 else 0 end,check_name;
rollback;
