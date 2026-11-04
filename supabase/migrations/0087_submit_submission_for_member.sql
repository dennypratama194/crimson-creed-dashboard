-- 0087: a Super Admin can fill in another member's monthly submission.
--
-- Agreed with the owner: the entry is CONFIRMED immediately (posting stock and
-- clearing an owed month), for the current month or any past month. Only a
-- month with nothing filed, or a REJECTED filing, can be filled in; PENDING and
-- CONFIRMED rows keep going through confirm_member_submission. Stock posting,
-- its logs and the confirmation notice stay in confirm_member_submission, called
-- in this transaction. A Super Admin action, so no app.consume_member_action.

create or replace function public.submit_submission_for_member(
  p_member_id    uuid,
  p_lines        jsonb,
  p_period_month date,
  p_received_by  uuid,
  p_note         text default null
)
returns member_submissions
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor         uuid := app.current_member_id();
  v_member_name   text;
  v_target_month  date := date_trunc('month', p_period_month)::date;
  v_received_name text;
  v_period        submission_periods;
  v_submission    member_submissions;
  v_mt            record;
  v_qty           integer;
begin
  perform app.require_super_admin();

  select m.display_name into v_member_name
  from members m
  where m.id = p_member_id and m.status = 'ACTIVE';
  if v_member_name is null then
    raise exception 'That member is not active' using errcode = 'foreign_key_violation';
  end if;

  if v_target_month is null then
    raise exception 'Choose a month' using errcode = 'check_violation';
  end if;
  if v_target_month > date_trunc('month', current_date)::date then
    raise exception 'That month has not started yet' using errcode = 'check_violation';
  end if;

  if exists (
    select 1 from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) e
    where not exists (
      select 1 from submission_material_types mt
      where mt.id = (e->>'material_type_id')::uuid and mt.active
    )
  ) then
    raise exception 'That material is not being collected' using errcode = 'foreign_key_violation';
  end if;

  select m.display_name into v_received_name
  from members m
  where m.id = p_received_by and m.role = 'SUPER_ADMIN' and m.status = 'ACTIVE';
  if v_received_name is null then
    raise exception 'That person cannot receive submissions'
      using errcode = 'foreign_key_violation';
  end if;

  v_period := app.ensure_submission_period(v_target_month);

  -- The conflict guard also covers a member filing at the same moment.
  insert into member_submissions (
    period_id, member_id, status, note, submitted_at, received_by, received_by_name
  )
  values (
    v_period.id, p_member_id, 'PENDING', nullif(btrim(p_note), ''), now(),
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
    where member_submissions.status = 'REJECTED'
  returning * into v_submission;

  if v_submission.id is null then
    raise exception 'This member already has a submission for that month'
      using errcode = 'check_violation';
  end if;

  -- A rejected filing's old figures must not reach stock.
  update member_submission_lines set quantity = 0
  where member_submission_id = v_submission.id;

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
    v_actor, 'submission.filed_for_member',
    format('Filed materials for %s for %s (received by %s)',
           v_member_name, to_char(v_period.period_month, 'Mon YYYY'), v_received_name),
    'SUBMISSION', v_submission.id
  );

  insert into audit_logs (actor_id, action, entity_type, entity_id, new_values)
  values (
    v_actor, 'SUBMISSION_SUBMITTED', 'member_submission', v_submission.id,
    to_jsonb(v_submission) || jsonb_build_object('filed_for_member', true)
  );

  perform app.notify_member(
    p_member_id, 'SUBMISSION_CONFIRMED',
    'Materials filed for you',
    format('A Super Admin filed your materials for %s.',
           to_char(v_period.period_month, 'Mon YYYY')),
    'SUBMISSION', v_submission.id
  );

  return public.confirm_member_submission(v_submission.id, null, null, p_received_by);
end;
$$;
revoke all on function public.submit_submission_for_member(uuid, jsonb, date, uuid, text) from public, anon;
grant execute on function public.submit_submission_for_member(uuid, jsonb, date, uuid, text)
  to authenticated, service_role;
