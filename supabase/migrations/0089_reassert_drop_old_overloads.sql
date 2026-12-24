-- ============================================================================
-- 0089_reassert_drop_old_overloads
-- Removes two superseded function versions that production still carries.
--
-- 0053 and 0055 each replaced an RPC with a longer signature and dropped the
-- old one. Both were applied to production by hand and the drops were missed,
-- so the old versions stayed callable by any signed-in user:
--
--   submit_material_submission(jsonb, text, date) : no PIC, and none of the
--     later rules (0079 quota, 0084 past months first, 0088 confirmed guard).
--   record_order_payment(uuid, text) : Super Admin only, but records a payment
--     without naming who received it.
--
-- The app always passes the newer argument, so nothing calls these. Same
-- idempotent drops as before: a no-op on a database that ran 0053 and 0055.
-- No table, data or current function is changed.
-- ============================================================================

drop function if exists public.submit_material_submission(jsonb, text, date);
drop function if exists public.record_order_payment(uuid, text);
