# Deployment & environment separation

Local dev and the Vercel deployment must use **two separate Supabase projects**.
This file is the runbook for setting that up and for keeping them in sync
afterwards.

| Environment | Supabase project            | Env file        | Data                           |
| ----------- | --------------------------- | --------------- | ------------------------------ |
| Local dev   | the current project         | `.env.local`    | dummy data (`npm run db:seed`) |
| Production  | a **new**, separate project | Vercel env vars | real data only                 |

`git push` / a Vercel deploy ships **code only** — it never copies database
rows. Your machine never holds the production connection string, so nothing you
do locally can write to production.

---

## One-time: split into two projects

1. **Create a new Supabase project** for production (Tokyo region to match
   `hnd1` in `vercel.json`). Save the DB password.

2. **Point the CLI at it and push the schema:**

   ```bash
   npx supabase link --project-ref <PROD-REF>
   npx supabase db push          # applies every migration in supabase/migrations
   ```

3. **Make a throwaway prod env file** (git-ignored by `.env*`):

   ```bash
   cp .env.local .env.prod.local
   # edit: NEXT_PUBLIC_SUPABASE_URL / _ANON_KEY / SERVICE_ROLE_KEY → the new project
   #       SUPABASE_PROJECT_ID → <PROD-REF>
   #       SUPABASE_ENV="production"
   ```

4. **Load the catalogue (Items) into production** — nothing else:

   ```bash
   npx tsx --env-file=.env.prod.local supabase/import-catalogue.ts
   npx tsx --env-file=.env.prod.local supabase/backfill-item-images.ts
   ```

5. **Create one real Super Admin:**

   ```bash
   npx tsx --env-file=.env.prod.local supabase/create-admin.ts
   ```

6. **Point Vercel at the new project** (Production scope), then redeploy:

   ```bash
   npx vercel env rm NEXT_PUBLIC_SUPABASE_URL production
   npx vercel env add NEXT_PUBLIC_SUPABASE_URL production
   npx vercel env rm NEXT_PUBLIC_SUPABASE_ANON_KEY production
   npx vercel env add NEXT_PUBLIC_SUPABASE_ANON_KEY production
   npx vercel env rm SUPABASE_SERVICE_ROLE_KEY production
   npx vercel env add SUPABASE_SERVICE_ROLE_KEY production
   npx vercel --prod
   ```

   Decide what **Preview** deployments use too — point them at the prod project
   or a third throwaway project, not your dev database.

7. **Restore local dev:**

   ```bash
   npx supabase link --project-ref <DEV-REF>   # back to the dev project
   rm .env.prod.local                          # or keep it for future prod runs
   ```

   `.env.local` is untouched, so local keeps all its dummy data.

---

## Migration rules

`supabase/migrations/` is the single, ordered, forward-only history. Read the
directory for what exists; `npm run check:migrations` compares it with the base
branch, and `npx supabase migration list` compares it with a linked project.

- **Never edit a migration that has been applied anywhere.** Production and dev
  record applied versions in `supabase_migrations.schema_migrations`; an edited
  file is silently skipped there and diverges from a fresh build. Fix forward
  with a new file.
- **New migration** = the next number + a short snake_case description, e.g.
  `0059_order_export_rpc.sql`. Start it with a header comment saying what it does
  and whether it is additive.
- **Prefer additive changes**: `create or replace function`,
  `create index if not exists`, new columns with defaults. Do not drop or rename
  tables, columns, functions or RPC parameters without an explicit, agreed plan.
- **Every new SECURITY DEFINER function** pins
  `set search_path = public, pg_temp`, self-authorizes as its first statement
  (`app.require_super_admin()` or the caller resolved from `auth.uid()`), and
  ends with `revoke all … from public, anon` plus
  `grant execute … to authenticated, service_role`. `db:test` fails if an admin
  RPC is callable by a member or if anon can execute anything.
- **New user-writable text columns** carry a `*_max_len` CHECK (see 0046).
- **Test locally:** `npm run db:test` applies every migration to PGlite. Add
  assertions for the new behaviour to `supabase/tests/schema.mjs`.

### Database types

`src/lib/database.types.ts` is **generated output**. `npm run db:types`
(`scripts/gen-types.mjs`) replaces it whole, preferring a local or explicit
throwaway database (`DB_URL=…`) over the hosted project. Never put anything
hand-authored in it. Where no generator can run (no linked project, no Docker)
it is edited to match the migrations **in the generator's own shape** — function
signatures with `Returns: Json` for jsonb — so the next real regeneration is a
no-op rather than a loss.

The typed shapes of jsonb RPC payloads live in `src/lib/db/contracts.ts`, as a
Zod schema plus its type, and are parsed once where the data arrives
(`parseRpcPayload`). No generator touches that file. `npm run typecheck` flags
a signature mismatch; a payload shape drift fails at the parse.

## Every time you add a feature that needs the database

Data never clashes between the two projects, but **schema does** — production
running new code against an old schema will break. So:

1. Write the migration(s) in `supabase/migrations/` (rules above).
2. Apply to **dev** and build against dummy data:
   ```bash
   npx supabase link --project-ref <DEV-REF>
   npx supabase db push
   ```
3. `npm run validate` and `npm run build`.
4. **Back up production** before applying anything. On a paid plan, confirm a
   recent backup under Dashboard → Database → Backups; the Free plan has none.
   Otherwise take a copy with the PostgreSQL 17 tools, using the Session pooler
   string from the Dashboard's **Connect** button:
   ```bash
   pg_dump -Fc -n public -n app -n auth -n supabase_migrations \
     -d "<session pooler URI>" -f ../prod-backup-$(date +%F).dump
   ```
   The file goes outside the repo because it holds member data and password
   hashes. Item images live in Storage and are not in it. Do not rely on
   `supabase db dump` alone: it saves the schema without a single row.
5. Apply the **same** migrations to production **before** pushing the code that
   needs them (a Vercel deploy starts on push):
   ```bash
   npx supabase link --project-ref <PROD-REF>
   npx supabase migration list   # shows local vs remote — confirm what's pending
   npx supabase db push
   npx supabase link --project-ref <DEV-REF>   # link back to dev
   ```
   If you apply a file through the Dashboard SQL editor instead, record it so
   the CLI does not try to re-apply it later:
   `npx supabase migration repair --status applied <version>`.
6. Push the code; smoke-test the affected pages.

`npm run db:migrations` is a shortcut for `supabase migration list` against the
currently-linked project.

## `pending-migrations.sql` (superseded — do not run)

A one-off catch-up script from September 2026 that bundled `0046 → 0052` for a
single paste into the production SQL editor. Those migrations are in
`supabase/migrations/` and have since been followed by `0053+`. Running it again
would re-apply old function bodies outside the migration history. It is kept
only as a record; use the normal workflow above for everything new.

## Release notes — hardening pass (migrations 0056–0058)

All three are **additive** (new functions and indexes only; no table, column,
policy, data or existing-RPC changes) and safe to re-run.

| Migration                  | Adds                                                                                                                                     | Affects                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `0056_admin_dashboard_rpc` | `public.admin_dashboard()` — SECURITY DEFINER, Super-Admin-gated                                                                         | reads members, orders, items, inventory, cash, payroll, production, submissions, activity |
| `0057_aggregate_read_rpcs` | `cash_summary(timestamptz, timestamptz)`, `my_earnings_summary()`, `my_payslips()`, `member_order_counts(uuid[])`                        | read-only; cash/member counts Super-Admin-gated, `my_*` caller-scoped                     |
| `0058_query_indexes`       | `orders (member_id, created_at desc)`, `notifications (recipient_id, created_at desc)`, `inventory_movements (item_id, created_at desc)` | brief write lock per table while each index builds                                        |

**Order:** back up → apply `0056`, `0057`, `0058` to production (`db push`) →
confirm `migration list` shows them applied → push the code. The new code calls
these RPCs from `/dashboard` (admins), `/admin/cash`, `/admin/members` and
`/production`; deploying code first breaks those pages until the SQL is applied.
No Supabase dashboard setting changes are required. Optionally add
`TRUST_PROXY_HEADERS=1` only if the app is served behind a trusted reverse proxy
other than Vercel.

**Rollback:** revert the code first (redeploy the previous commit). The
migrations only add objects, so leaving them in place is harmless. If they must
go, after the code revert run
`drop function if exists public.admin_dashboard(), public.cash_summary(timestamptz, timestamptz), public.my_earnings_summary(), public.my_payslips(), public.member_order_counts(uuid[]);`
and `drop index if exists orders_member_created_at_idx, notifications_recipient_created_at_idx, inventory_movements_item_created_at_idx;`,
then `npx supabase migration repair --status reverted 0056 0057 0058`.

---

## Release notes — review hardening (migrations 0077–0080)

| Migration                                      | Changes                                                                                                                                                                                                                                                                          | Reversible by a forward migration                                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `0077_reassert_drop_create_distributable_item` | Re-issues 0068's idempotent `drop function if exists create_distributable_item` so a database that skipped the out-of-order 0068 reaches the same end state. No-op where 0068 ran.                                                                                               | Yes (re-create from 0064) — but the drop is intended.                                                   |
| `0078_auth_throttle_concurrency`               | `hit_auth_throttle` creates buckets with `insert … on conflict do nothing` then locks; the sweep runs after the caller holds its key and uses `skip locked`. Pins `search_path` on both throttle functions. Same signature, same fixed-window semantics.                         | Yes — restore the 0047 body.                                                                            |
| `0079_member_action_quota`                     | New `member_action_throttle` table (RLS on, no policies) + `app.consume_member_action`. `create_order`, `submit_order_payment`, `cancel_order`, `submit_material_submission` redefined with the quota as their first data access. Signatures, return types and grants unchanged. | Yes — restore the 0045 / 0053 / 0055 / 0013 bodies; the table can stay or be dropped (no app reads it). |
| `0080_bounded_read_rpcs`                       | Read-only RPCs `admin_submission_month(date)`, `my_submission_history(int, int)`, `supplier_item_counts(uuid[])`. No table or index changes.                                                                                                                                     | Yes — drop the three functions.                                                                         |

**Order — database first, then the app.** Every migration here is backward-
compatible with the app build that is live while it runs:

- the previous build never calls the 0080 RPCs, and its Server Actions still
  run their own `checkRateLimit` before the RPC — with 0079 applied a member is
  briefly counted by both, which can only make the limit stricter for the length
  of the deploy, never looser;
- 0078 keeps the `hit_auth_throttle` signature and return value.

1. Back up production (see step 4 above).
2. `npx supabase migration list` against the target. Confirm what is pending —
   and whether **0068** is listed as applied (see below).
3. Apply `0077` → `0080` to staging, deploy the app to staging, exercise: place
   an order, report a payment, cancel, submit materials, `/admin/submissions`,
   `/admin/suppliers` (both views), `/submissions` history paging, the
   notification badge, and a deactivated member's session.
4. Apply the same migrations to production, then deploy the app.

The new app build **requires** 0080 (`/admin/submissions`, `/submissions`,
`/admin/suppliers` call the new RPCs) and relies on 0079 for member rate
limiting (it no longer checks in the Server Action). Deploying the app before
the migrations breaks those pages and leaves member mutations unthrottled.

**Recovery.** App rollback is a redeploy of the previous build; it is safe with
the migrations left in place (see the compatibility notes above). A database
rollback is a forward migration restoring the previous function bodies — none
of these four migrations rewrites or deletes data, so no restore is needed to
undo them. `member_action_throttle` only ever holds counters.

**Migration-history reconciliation — check before pushing.**

- **0068** sits below 0069–0073, which reached `main` first. The production
  catch-up script (`supabase/.temp/remaining.sql`, never to be re-run) records
  `0068` in `supabase_migrations.schema_migrations`, so it was **not** renamed
  or deleted here. If `migration list` shows 0068 as applied, nothing to do. If
  it shows 0068 as pending on a database already past 0073, `db push` will
  refuse the out-of-order file: either run `npx supabase db push --include-all`
  (it only drops a function that is already gone once 0077 runs), or apply 0077
  and then `npx supabase migration repair --status applied 0068`.
- **0045** was once edited on a branch to tolerate an environment where its
  columns had been added by hand before the migration was recorded. That edit
  was reverted: the file is byte-identical to `main` again, as the migration
  guard requires. If such an environment still has 0045 **pending**, a push
  aborts on `add column`. Reconcile it deliberately — confirm the columns and
  constraint match 0045, apply the rest of 0045 by hand, then
  `npx supabase migration repair --status applied 0045`. Do not edit the file.

## Release notes — Fluid Compute pass (migration 0082)

One additive migration and an app build that depends on it.

| Migration                | Adds                                                                                                                                                                                                                                                                                                                             | Reversible by a forward migration |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `0082_paged_admin_reads` | Read-only, Super-Admin-gated RPCs `admin_submission_month_page(date, int, int)`, `supplier_catalogue_page(uuid, int, int)`, `supplier_catalogue_groups(int, int, int)`, `supplier_available_items(uuid, text, int, int)`, plus the internal `app.supplier_line_json`. No table, index, policy, data or existing-function change. | Yes — drop the five functions.    |

**Compatibility.** `admin_submission_month` (0080) is untouched and stays: the
build that is live while 0082 is applied keeps calling it, and 0082 does not
change anything that build reads. The **new** build calls the four new RPCs
from `/admin/submissions`, `/admin/suppliers` (both views),
`/admin/suppliers/[id]` and the new `/api/admin/suppliers/[id]/available-items`
route, so it must not go out before 0082 is applied — those pages would fail.
The other changes in this build (notification polling, the FiveM proxy, search
fields, the audit detail route, per-render memoization) need no database
change.

**Order — database first, then the app.**

1. Back up production (step 4 of "Every time you add a feature" above).
2. `npx supabase migration list` against staging; confirm only 0082 is pending.
3. Apply 0082 to staging, deploy the build to staging, and exercise:
   `/admin/submissions` (switch month — the pager returns to page 1; page past
   25 members; review / adjust a submission; the Super Admin's own Submit),
   `/admin/suppliers?view=catalogue` ("View all N items" on a supplier with
   more than 10 lines), a supplier detail page past page one, Add item (search
   with Enter, page, pick, save; the picker must not offer anything the
   supplier already lists), edit / remove a line, `/admin/audit` → View on an
   entry, `/admin/fivem`, and every admin list search (typing must not reload
   the page; Enter or Search does).
4. Apply 0082 to production, confirm `migration list`, then deploy the app.

**Rollback.** Redeploy the previous build first — it does not use 0082, so the
migration can stay. To remove it afterwards:
`drop function if exists public.admin_submission_month_page(date, integer, integer), public.supplier_catalogue_page(uuid, integer, integer), public.supplier_catalogue_groups(integer, integer, integer), public.supplier_available_items(uuid, text, integer, integer), app.supplier_line_json(supplier_items, items);`
then `npx supabase migration repair --status reverted 0082`. Nothing to
restore: the migration writes no data.

**Runtime behaviour worth knowing after this deploy.**

- The notification badge polls every **3 minutes** (was 1) on a visible tab,
  at most once a minute on focus / navigation, and backs off 2 → 4 → 8 → 15
  minutes while `/api/notifications/unread-count` keeps failing.
- `/admin/fivem` polls every 30s only while the game server answers directly;
  a public-directory snapshot is polled every 2 minutes even when it says
  online. The proxy remembers which transport (http / https) answered for 10
  minutes, caches `info.json` per endpoint for 30 minutes, and backs off an
  unreachable upstream 30s → 5 min.
- **The FiveM snapshot cache, transport memory, `info.json` cache and upstream
  backoff are per warm function instance.** Vercel runs several instances and
  starts cold ones freely; each has its own copy and a new one starts empty. So
  these bound upstream traffic per instance, not globally — N busy instances can
  still make N upstream calls per window. Making it global would need a shared
  store (e.g. a KV cache); that is not part of this change.

## Release notes — security upgrade and migration 0088

| Change                                    | What it does                                                                                                                                                                                                                                                 | Undo                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `0088_rls_once_per_query_and_write_races` | Policies look up the caller once per query instead of once per row. `adjust_inventory` counts under a row lock. `submit_material_submission` refuses a month that was confirmed while it was running. No table, column, data, signature or grant is changed. | A forward migration restoring the previous bodies. |
| Next.js 16.5.3, `sharp`, `undici`, `zod`  | Clears every known advisory, including a denial of service on any app with a Server Action.                                                                                                                                                                  | Redeploy the previous build.                       |
| Sign-in and the error pages               | A failed status read no longer tells an active member they are inactive, and "Try again" fetches again instead of re-rendering the same failure.                                                                                                             | Redeploy the previous build.                       |

**Order.** The app and 0088 do not depend on each other, so either can go first.
0088 takes a brief lock on each table and finishes in milliseconds.

1. Back up production (step 4 of "Every time you add a feature" above).
2. `npx supabase migration list` against production; confirm only 0088 is
   pending, then `npx supabase db push`.
3. Deploy the app. Check sign-in, a member's `/orders`, `/admin/audit`, a stock
   "Set count" and a material submission.

**Supabase platform.** Production has logged `PGRST303 JWT issued at future`
since 23 September 2026. It is a PostgREST bug fixed in 14.18: Project Settings →
General → Service versions → Upgrade project. The project is offline while it upgrades,
so back up and pick a quiet hour. The app change above softens the symptom; the
upgrade is what removes it.

## Release notes — leftover function versions (migration 0089)

Drops two old overloads that production kept because 0053 and 0055 were applied
there by hand without their drops: `submit_material_submission(jsonb, text, date)`
and `record_order_payment(uuid, text)`. The app always calls the newer versions,
so there is nothing to deploy with it and no order to follow. No data changes.

1. `npx supabase migration list` against production; confirm only 0089 is
   pending, then `npx supabase db push`.
2. Check a material submission and recording an order payment.

## Guardrails in the repo

- **`SUPABASE_ENV`** in every env file marks it `development` or `production`.
- **`supabase/_env-guard.ts`**:
  - `announceTarget()` — every data script prints the host + marker it is about
    to hit, so you always see which database you are touching.
  - `assertSafeToWipe()` — `db:seed` (the only destructive script) **exits**
    unless `SUPABASE_ENV=development`. Override a deliberate prod reset with
    `ALLOW_DESTRUCTIVE=1`.
- `import-catalogue.ts`, `backfill-item-images.ts` and `create-admin.ts` are
  non-destructive (upsert / insert only) and run against either environment —
  they just announce the target.
- `.env.prod.local` is covered by `.gitignore`'s `.env*` rule — never commit it.
