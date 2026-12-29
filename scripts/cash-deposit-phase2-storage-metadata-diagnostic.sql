-- Read-only, bounded metadata-shape check. No object names, paths, URLs, or user data.
with sample as materialized (
 select o.metadata
 from storage.objects o
 where o.bucket_id in ('sales-tracking-evidence','cash-deposit-evidence')
  and o.metadata is not null
 limit 500
), totals as (
 select count(*) as sampled,
  count(*) filter(where metadata->>'mimetype' in
   ('image/jpeg','image/png','image/webp')) as supported_mime,
  count(*) filter(where coalesce(metadata->>'size','')~'^[0-9]+$') as numeric_size,
  count(*) filter(where metadata->>'mimetype' in
   ('image/jpeg','image/png','image/webp')
   and coalesce(metadata->>'size','')~'^[0-9]+$') as compatible
 from sample
), checks as (
 select 'sampled_objects'::text as check_name,'OBSERVED'::text as status,
  sampled::text as detail from totals
 union all select 'supported_mime_count','OBSERVED',supported_mime::text from totals
 union all select 'numeric_size_count','OBSERVED',numeric_size::text from totals
 union all select 'compatible_count','OBSERVED',compatible::text from totals
), final_results as (
 select check_name,status,detail from checks
 union all select 'overall_verdict',
  case when (select sampled from totals)=0 then 'NO_SAMPLE'
   when (select compatible=sampled from totals) then 'PASS' else 'BLOCKED' end,
  format('%s of %s sampled objects have compatible metadata',
   (select compatible from totals),(select sampled from totals))
)
select check_name,status,detail from final_results
order by case when check_name='overall_verdict' then 1 else 0 end,check_name;
