-- Harden legacy public.leave_operational_staff_company(uuid, uuid, uuid, uuid)
-- execution privileges after Production grant drift.
-- Preserves function definition, volatility, search_path, and service_role EXECUTE.

begin;

revoke all on function public.leave_operational_staff_company(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;

grant execute on function public.leave_operational_staff_company(uuid, uuid, uuid, uuid)
  to service_role;

commit;
