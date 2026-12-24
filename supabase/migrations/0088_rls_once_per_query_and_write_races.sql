-- 0088: policies ask "who is calling?" once per query, and two write races close.
--
-- Additive in effect. Every policy keeps its name, command, role and outcome;
-- both functions keep their signature, return type and grants. The app build
-- that is live while this runs is unaffected, and the new build does not depend
-- on it, so the two can ship in either order.
--
-- 1. RLS. The policies called their helper bare, `app.is_super_admin()`, which
--    Postgres evaluates for every row a query scans, reading `members` each
--    time. The lists ask for an exact count, so a member opening their own
--    orders paid for two lookups per order in the whole organisation. Wrapped as
--    `(select app.is_super_admin())` the planner runs the helper once and reuses
--    the answer. The helpers are STABLE and take no argument from the row, so
--    the answer is the same; only the number of calls changes.
--    Measured locally with 10,000 orders and 40,000 audit rows: the member order
--    list went from 160-330 ms to 1-2 ms, the audit log from 130-230 ms to 3 ms.
--    `alter policy` rewrites no data and holds each table's lock only until this
--    migration commits. storage.objects is left alone: its admin checks run on
--    single-object writes.
--
-- 2. adjust_inventory read the shelf without a lock and then applied the
--    difference, so two admins counting 100 on a shelf of 50 each added 50 and
--    left 150. It now reads the quantity under the row lock.
--
-- 3. submit_material_submission checked for a CONFIRMED filing before inserting,
--    but its ON CONFLICT branch did not check again. A Super Admin filing the
--    same month for that member (0087) between the two put the row back to
--    PENDING with its stock already posted, and confirming it posted the stock a
--    second time.

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. policies: (select helper()) instead of helper()
-- ═══════════════════════════════════════════════════════════════════════════

-- members
alter policy members_select on members
  using ((select app.is_super_admin()) or user_id = (select auth.uid()));
alter policy members_admin_insert on members
  with check ((select app.is_super_admin()));
alter policy members_admin_update on members
  using ((select app.is_super_admin()))
  with check ((select app.is_super_admin()));
alter policy members_self_update on members
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- items
alter policy items_select on items
  using (
    (select app.is_super_admin())
    or (stock_type = 'CATALOGUE' and active and archived_at is null)
  );
alter policy items_admin_insert on items
  with check ((select app.is_super_admin()));
alter policy items_admin_update on items
  using ((select app.is_super_admin()))
  with check ((select app.is_super_admin()));

-- orders and their lines
alter policy orders_select on orders
  using (
    (select app.is_super_admin())
    or member_id = (select app.current_member_id())
  );
alter policy order_items_select on order_items
  using (
    exists (
      select 1 from orders o
      where o.id = order_items.order_id
        and (
          (select app.is_super_admin())
          or o.member_id = (select app.current_member_id())
        )
    )
  );
alter policy order_timeline_select on order_timeline
  using (
    exists (
      select 1 from orders o
      where o.id = order_timeline.order_id
        and (
          (select app.is_super_admin())
          or o.member_id = (select app.current_member_id())
        )
    )
  );

-- stock
alter policy inventory_admin_select on inventory
  using ((select app.is_super_admin()));
alter policy inventory_movements_admin_select on inventory_movements
  using ((select app.is_super_admin()));

-- notifications
alter policy notifications_select on notifications
  using (recipient_id = (select app.current_member_id()));
alter policy notifications_mark_read on notifications
  using (recipient_id = (select app.current_member_id()))
  with check (recipient_id = (select app.current_member_id()));

-- logs and settings
alter policy activity_logs_admin_select on activity_logs
  using ((select app.is_super_admin()));
alter policy audit_logs_admin_select on audit_logs
  using ((select app.is_super_admin()));
alter policy organization_settings_admin_update on organization_settings
  using ((select app.is_super_admin()))
  with check ((select app.is_super_admin()));

-- company cash
alter policy cash_account_admin_select on cash_account
  using ((select app.is_super_admin()));
alter policy cash_entries_admin_select on cash_entries
  using ((select app.is_super_admin()));

-- suppliers and relations
alter policy suppliers_admin_select on suppliers
  using ((select app.is_super_admin()));
alter policy supplier_items_admin_select on supplier_items
  using ((select app.is_super_admin()));
alter policy relations_admin_select on relations
  using ((select app.is_super_admin()));

-- monthly submissions
alter policy submission_material_types_select on submission_material_types
  using ((select app.is_active_member()));
alter policy submission_periods_select on submission_periods
  using ((select app.is_active_member()));
alter policy submission_period_targets_select on submission_period_targets
  using ((select app.is_active_member()));
alter policy member_submissions_select on member_submissions
  using (
    (select app.is_super_admin())
    or member_id = (select app.current_member_id())
  );
alter policy member_submission_lines_select on member_submission_lines
  using (
    (select app.is_super_admin())
    or exists (
      select 1 from member_submissions s
      where s.id = member_submission_lines.member_submission_id
        and s.member_id = (select app.current_member_id())
    )
  );

-- distribution and production
alter policy distribution_rates_select on distribution_rates
  using ((select app.is_super_admin()));
alter policy distributions_select on distributions
  using (
    (select app.is_super_admin())
    or member_id = (select app.current_member_id())
  );
alter policy production_assignments_select on production_assignments
  using (
    (select app.is_super_admin())
    or exists (
      select 1 from production_assignment_members l
      where l.assignment_id = production_assignments.id
        and l.member_id = (select app.current_member_id())
    )
  );
alter policy production_assignment_members_select on production_assignment_members
  using (
    (select app.is_super_admin())
    or member_id = (select app.current_member_id())
  );

-- FiveM relay address
alter policy fivem_uplink_select on fivem_uplink
  using ((select app.is_super_admin()));

-- piece-rate module (dormant, but its RLS stays in force)
alter policy production_rates_select on production_rates
  using ((select app.is_active_member()));
alter policy production_logs_select on production_logs
  using (
    (select app.is_super_admin())
    or member_id = (select app.current_member_id())
  );
alter policy payroll_runs_select on payroll_runs
  using (
    (select app.is_super_admin())
    or exists (
      select 1 from payroll_run_lines l
      where l.payroll_run_id = payroll_runs.id
        and l.member_id = (select app.current_member_id())
    )
  );
alter policy payroll_run_lines_select on payroll_run_lines
  using (
    (select app.is_super_admin())
    or member_id = (select app.current_member_id())
  );

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. adjust_inventory: count against the locked quantity. Body otherwise
--    identical to 0013.
-- ═══════════════════════════════════════════════════════════════════════════
create or replace function public.adjust_inventory(
  p_item_id uuid,
  p_target_quantity integer,
  p_notes text default null
)
returns inventory
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_current integer;
  v_delta   integer;
  v_inv     inventory;
begin
  perform app.require_super_admin();

  if p_target_quantity is null then
    raise exception 'A target quantity is required' using errcode = 'check_violation';
  end if;

  -- The item before its stock row, the order delete_item locks them in.
  perform 1 from items where id = p_item_id for key share;
  select current_quantity into v_current
  from inventory where item_id = p_item_id for update;
  if not found then
    raise exception 'Item not found' using errcode = 'no_data_found';
  end if;

  v_delta := p_target_quantity - v_current;
  if v_delta = 0 then
    select * into v_inv from inventory where item_id = p_item_id;
    return v_inv;
  end if;

  return public.record_inventory_movement(p_item_id, 'ADJUSTMENT', v_delta, p_notes);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. submit_material_submission: the upsert refuses a CONFIRMED month too. Body
--    otherwise identical to 0086.
-- ═══════════════════════════════════════════════════════════════════════════
create or replace function public.submit_material_submission(
  p_lines        jsonb,
  p_note         text default null,
  p_period_month date default null,
  p_received_by  uuid default null
)
returns member_submissions
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_member_id     uuid;
  v_member_name   text;
  v_role          text;
  v_current_month date := date_trunc('month', current_date)::date;
  v_target_month  date;
  v_unfiled_month date;
  v_received_name text;
  v_period        submission_periods;
  v_existing      member_submissions;
  v_submission    member_submissions;
  v_mt            record;
  v_qty           integer;
begin
  select m.id, m.display_name, m.role into v_member_id, v_member_name, v_role
  from members m
  where m.user_id = auth.uid() and m.status = 'ACTIVE';

  if v_member_id is null then
    raise exception 'Only active members can submit materials'
      using errcode = 'insufficient_privilege';
  end if;

  -- 0079: per-member quota, before any business read or write.
  perform app.consume_member_action('submission:submit');

  -- reject any payload line that names a material that is not collectable
  if exists (
    select 1 from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) e
    where not exists (
      select 1 from submission_material_types mt
      where mt.id = (e->>'material_type_id')::uuid and mt.active
    )
  ) then
    raise exception 'That material is not being collected' using errcode = 'foreign_key_violation';
  end if;

  if p_received_by is null then
    raise exception 'Choose who received your submission' using errcode = 'check_violation';
  end if;
  select m.display_name into v_received_name
  from members m
  where m.id = p_received_by and m.role = 'SUPER_ADMIN' and m.status = 'ACTIVE';
  if v_received_name is null then
    raise exception 'That person cannot receive submissions'
      using errcode = 'foreign_key_violation';
  end if;

  v_target_month := coalesce(date_trunc('month', p_period_month)::date, v_current_month);

  if v_target_month > v_current_month then
    raise exception 'That month has not started yet' using errcode = 'check_violation';
  end if;

  if v_target_month < v_current_month
     and not exists (
       select 1 from app.member_owed_months(v_member_id) mo where mo = v_target_month
     )
     -- 0086: a Super Admin may file any closed month inside the gate window.
     and not (
       v_role = 'SUPER_ADMIN'
       and exists (
         select 1 from organization_settings s
         where s.id
           and s.submission_gate_enabled
           and s.submission_obligation_start_month is not null
           and v_target_month >= date_trunc('month', s.submission_obligation_start_month)::date
       )
     ) then
    raise exception 'You have nothing outstanding to hand in for that month'
      using errcode = 'check_violation';
  end if;

  -- 0084: the current month waits until every owed month is handed in
  -- (PENDING counts; MISSING and REJECTED do not).
  if v_target_month = v_current_month then
    select min(o.period_month) into v_unfiled_month
    from app.member_owed_submissions(v_member_id) o
    where o.status is distinct from 'PENDING';

    if v_unfiled_month is not null then
      raise exception 'Hand in your % submission first',
        to_char(v_unfiled_month, 'FMMonth YYYY')
        using errcode = 'check_violation';
    end if;
  end if;

  v_period := app.ensure_submission_period(v_target_month);

  select * into v_existing from member_submissions
  where period_id = v_period.id and member_id = v_member_id
  for update;

  if found and v_existing.status = 'CONFIRMED' then
    raise exception 'Your submission for this month is already confirmed'
      using errcode = 'check_violation';
  end if;

  insert into member_submissions (
    period_id, member_id, status, note, submitted_at, received_by, received_by_name
  )
  values (
    v_period.id, v_member_id, 'PENDING', nullif(btrim(p_note), ''), now(),
    p_received_by, v_received_name
  )
  on conflict (period_id, member_id) do update
    set status = 'PENDING',
        note = excluded.note,
        submitted_at = now(),
        received_by = excluded.received_by,
        received_by_name = excluded.received_by_name,
        confirmed_by = null,
        confirmed_at = null,
        review_note = null
    where member_submissions.status <> 'CONFIRMED'
  returning * into v_submission;

  -- 0088: no row back means a Super Admin confirmed this month for the member
  -- after the check above, which had no row to lock yet.
  if v_submission.id is null then
    raise exception 'Your submission for this month is already confirmed'
      using errcode = 'check_violation';
  end if;

  for v_mt in
    select id, name, unit from submission_material_types where active order by sort_order
  loop
    v_qty := coalesce(app.submission_line_qty(p_lines, v_mt.id), 0);
    if v_qty < 0 or v_qty > 10000000 then
      raise exception 'Enter a whole number between 0 and 10,000,000' using errcode = 'check_violation';
    end if;

    insert into member_submission_lines (
      member_submission_id, material_type_id, name_snapshot, unit_snapshot, quantity
    )
    values (v_submission.id, v_mt.id, v_mt.name, v_mt.unit, v_qty)
    on conflict (member_submission_id, material_type_id) do update
      set quantity = excluded.quantity,
          name_snapshot = excluded.name_snapshot,
          unit_snapshot = excluded.unit_snapshot;
  end loop;

  insert into activity_logs (actor_id, verb, summary, reference_type, reference_id)
  values (
    v_member_id, 'submission.submitted',
    format('%s submitted materials for %s (received by %s)',
           v_member_name, to_char(v_period.period_month, 'Mon YYYY'), v_received_name),
    'SUBMISSION', v_submission.id
  );

  insert into audit_logs (actor_id, action, entity_type, entity_id, new_values)
  values (v_member_id, 'SUBMISSION_SUBMITTED', 'member_submission', v_submission.id, to_jsonb(v_submission));

  perform app.notify_super_admins(
    'SUBMISSION_SUBMITTED',
    'Material submission to review',
    format('%s submitted their materials for %s.',
           v_member_name, to_char(v_period.period_month, 'Mon YYYY')),
    'SUBMISSION', v_submission.id
  );

  return v_submission;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- grants, re-stated so a clean install lands identically
-- ═══════════════════════════════════════════════════════════════════════════
revoke all on function public.adjust_inventory(uuid, integer, text) from public, anon;
grant execute on function public.adjust_inventory(uuid, integer, text)
  to authenticated, service_role;
revoke all on function public.submit_material_submission(jsonb, text, date, uuid) from public, anon;
grant execute on function public.submit_material_submission(jsonb, text, date, uuid)
  to authenticated, service_role;
