@AGENTS.md

# Crimson Creed Operations System — project rules

The PRD (`Crimson_Creed_Operations_System_PRD.pdf`) is the source of truth.
`IMPLEMENTATION_PLAN.md` tracks the agreed architecture and phase breakdown.

`AGENTS.md`, imported above, carries the shared instructions every contributor
and agent follows, and points at `docs/engineering-standards.md` for the
detailed architecture, database, concurrency, performance, security and testing
rules. **Process rules are not repeated here** — this file is the domain: what
the product must do and what may never change about it. If the two ever seem to
disagree, `docs/engineering-standards.md` is wrong about the domain and this
file is wrong about process; fix the one that strayed.

## Non-negotiables (from the PRD)

- Two app roles only: `SUPER_ADMIN`, `MEMBER`. Rank never affects permissions.
- Order prices and item names are **snapshotted** onto `order_items` at
  submission. Historical orders never change when the catalogue changes.
- Order totals are computed **server-side**. Never trust `member_id`, `role`,
  `price`, totals, or inventory quantities from the browser.
- Inventory changes are **movements**, never direct edits to `current_quantity`.
- Multi-table operations go through Postgres RPC functions and are atomic.
- Authorization is enforced in the proxy + server actions + RLS. The UI only
  hides controls; hiding is not a security boundary.
- Members can cancel only their own `PENDING` orders.
- A distribution **draw** snapshots the company cut, item name and unit onto
  `distributions` at issue; changing a rate never rewrites an existing debt.
  `amount_owed` is computed **server-side** (`quantity × snapshot rate`) — never
  trusted from the browser.
- Neither a settled draw nor a paid production assignment posts to company cash.
  Both statuses are records of what happened, not treasury movements. Do not
  wire either into `cash_entries` without agreeing it first.
- Soft-delete / inactive flags for anything referenced historically. No hard
  deletes of referenced items or members. `delete_item` (0072, widened in 0073)
  and the member delete are the only hard deletes. `delete_item` **clears the
  item's stash history** (movements, inventory, cuts, supplier listings,
  production assignments) but still **refuses** while the item sits on an
  `order_items` row, a `distribution`, or a `submission_material_types` row —
  money and seeded config, not stock history — naming which. It is the only
  path allowed to delete `inventory_movements`: the append-only trigger admits a
  DELETE only while the transaction-local `app.purging_item` GUC names that
  exact item. Archiving / deactivating stays the path for anything with orders
  or draws.
- Audit log is append-only for non-service roles. Retention (0081): `audit_logs`
  365 days, `activity_logs` 90 days; the only delete path is
  `app.purge_expired_logs()`, and only for rows past retention.

## Conventions

- Strict TypeScript. No `any` (lint error). No business logic in components.
- Domain strings come from `src/lib/constants/` — never inline enum literals or
  category strings in UI.
- Consume semantic CSS tokens (`bg-background`, `text-muted-foreground`,
  `--tone-*`), never raw palette hex.
- Server data access lives in `src/lib/db/*`; orchestration in
  `src/lib/services/*`; Zod schemas in `src/lib/validation/*`.
- Two separate limiters, both fixed-window. **Auth endpoints** go through
  `src/lib/rate-limit.ts` (`rateLimitHit`), backed by the `hit_auth_throttle`
  RPC (concurrency-safe since 0078), with a 15-minute window; if the RPC is
  unreachable they fall back to an in-process limiter
  (`rateLimitHit(…, "local")`), and the per-IP sign-in key trusts platform
  headers only (`src/lib/client-ip.ts`). **Member mutations** that fan out
  notifications (`create_order`, `submit_order_payment`, `cancel_order`,
  `submit_material_submission`) are capped per member **inside the RPC**
  (`app.consume_member_action`, 0079), so a direct PostgREST call cannot skip
  it; the Server Actions keep no second counter. A refusal raises SQLSTATE
  `CC429`, which `rpcErrorMessage` passes through. A new member-facing mutating
  RPC that notifies admins should call `app.consume_member_action` first. Never
  rely on either limiter as an authorization boundary.
- Free-text columns writable from the browser carry a length ceiling
  (`*_max_len` CHECK constraints, migration 0046). Add one for any new
  user-supplied text column.
- The member dashboard is one round-trip: `public.member_dashboard()` (migration 0050) returns every count + row list as jsonb; `getMemberDashboard` only
  derives the trend baseline. Changing what the member dashboard shows means
  editing that RPC, not adding a query. The admin dashboard is also one
  round-trip: `public.admin_dashboard()` (migration 0056, gated by
  `app.require_super_admin()`); `getAdminDashboard` only derives the % deltas.
  SQL-side aggregates live in 0057 (`cash_summary`, `my_earnings_summary`,
  `my_payslips`, `member_order_counts`) — the `my_*` ones are caller-scoped even
  for a Super Admin.
- `getOrderableItems` is `unstable_cache`d (tag `ORDERABLE_ITEMS_CACHE_TAG`);
  the four item write actions call `revalidateTag(tag, { expire: 0 })`. Any new
  path that mutates `items` visibility/price must do the same.
- Every list has an intentional empty state; every async view has skeletons;
  errors are non-technical. Dangerous actions use a confirm dialog.
- Distribution (consignment draws) IS implemented (Phase 19, migrations
  0059–0070) — `distribution_rates` (one row per drawable item; the org keeps a
  cut for several items, not one) + `distributions`, under `/admin/distribution`
  (+ `/admin/distribution/rates`) and a **read-only** `/distribution` for
  members. Company cut only ever **prices an item that already
  exists** — items are created in exactly one place (`/admin/inventory`). The
  create-and-price shortcut from 0064 was dropped in 0068: item names are not
  unique and the cut links by `item_id`, so typing a name there could silently
  make a second stash item and split the stock away from the cut. Board
  totals come from `distribution_summary()` (0066, Super-Admin gated, org-wide);
  the member page uses `my_distribution_summary()`, which is caller-scoped even
  for a Super Admin. A member draws stash stock and owes `quantity × cut` back;
  `issue_distribution` inserts the debt, posts a `DISTRIBUTION` movement and
  decrements the stash in one transaction, refusing outright if stock is short.
  `OPEN → SETTLED`, or `REVERSED` to undo a mis-entered draw (returns the
  stock). Eligibility is by **category**: only `PRODUCT` items can carry a cut
  (0070, enforced in `set_distribution_rate`, the same rule the production
  assignment picker uses). Stock type is irrelevant — 0061's stash-only rule was
  dropped in 0069 — so a catalogue PRODUCT is both orderable and drawable:
  `items.price` (what a member pays to buy) and `distribution_rates.unit_rate`
  (what they owe per unit drawn) are unrelated numbers on the same item, and
  both paths move the same stock. What a member sells it for on the street is
  their own margin and is deliberately **not** tracked.
- Production is an **assignment board** (Phase 19), not piece-rate work.
  `production_assignments` records who is in charge of producing what, flagged
  under `/admin/production`. A job is **one** `production_assignments` row with
  a crew inside it: `production_assignment_members` (0067) holds one line per
  person, each with its own `UNPAID / PAID` flag, so a member is marked paid
  without touching the rest. The job's `status` is a **rollup** maintained by
  `app.sync_assignment_status()` — `PAID` only once every line is paid,
  `CANCELLED` terminal and never recomputed — which keeps board filters and the
  dashboard tile simple reads. `create_production_assignment` takes a `uuid[]`
  of members; one invalid member rolls back the whole job. RLS: a member reaches
  a job through their own crew line and sees **only that line**, never a
  crewmate's name or pay state. `/production` is read-only for members (an
  unassigned member sees an empty state). Members never file or review anything.
- The piece-rate module it replaced (`production_rates`, `production_logs`,
  `payroll_runs`, `payroll_run_lines` and their RPCs, plus `my_earnings_summary`
  / `my_payslips`) is **dormant**: the tables and functions still exist and
  still carry their RLS, but nothing in the app reads or writes them. Do not
  build new UI on them; do not drop them without agreeing it first.
- Suppliers ARE implemented (Phase 16) — `suppliers` + `supplier_items` (a price
  book: buy / sell / max-quanti per supplier-item pair), audited CRUD RPCs,
  Super-Admin-only RLS, under `/admin/suppliers`. Super Admin only: members never
  see suppliers or costs. `items.price` stays the single member-facing price;
  `supplier_items.sell_price` is informational and does **not** feed order totals.
  Max quanti is reference only — the member order path and `create_order` are
  untouched. Do not wire per-order caps or any procurement/cash hookup without
  agreeing it first (16a).
- Monthly material submissions ARE implemented (Phase 17) — members hand in
  metal scrap / empty bottles / cans each month. `submission_material_types`
  (MS/EB/EC, seeded, each mapped to a stock item), lazy `submission_periods`
  (auto-open on the 1st, **no finalize/lock**), informational per-month
  `submission_period_targets`, `member_submissions` PENDING→CONFIRMED/REJECTED
  with snapshot lines. Under `/submissions` (member) and `/admin/submissions`
  (Super Admin grid — which also carries a "Submit my hand-in" button so a
  Super Admin can file their own current-month submission without leaving the
  admin view; no separate nav entry). Members submit for the **current month
  only** (plus owed
  past months once the gate below is on); a CONFIRMED submission **posts
  inventory movements** (`movement_type='SUBMISSION'`) for the signed delta, and
  rejecting a confirmed one reverses that stock. Targets never block a
  submission. Every submission records a **PIC** —
  `member_submissions.received_by` (a Super Admin) + `received_by_name` snapshot,
  required at submit, correctable at confirm; the member picker is fed by the
  `list_submission_receivers()` RPC. Do not add material-type CRUD UI or any
  pay/cash valuation of materials without agreeing it first (17a).
- The **submission order gate** (Phase 17b) is implemented but ships **off**.
  `organization_settings.submission_gate_enabled` + `submission_obligation_start_month`
  (Super-Admin `set_submission_gate` RPC, control on `/admin/submissions`). When
  on, `create_order` refuses while `app.member_owed_months(member)` is non-empty:
  any closed month from the start month onward (never the current month, MEMBER
  role only) with **no CONFIRMED** submission — MISSING / PENDING / REJECTED all
  block (strict). Members clear a month via `submit_material_submission(…, p_period_month)`;
  it stays PENDING until a Super Admin confirms it. `my_submission_debt()` backs
  the member-facing block on `/orders/new` and the dashboard. **Past months
  first** (0084): `submit_material_submission` refuses the _current_ month while
  any owed month is MISSING or REJECTED — a PENDING owed month no longer holds
  it back, though ordering still waits for CONFIRMED. `/submissions` has a month
  picker fed by `my_owed_submissions()` (owed months + status) and shows the
  current month's button only once every owed month is handed in.
  `member_dashboard()` returns `submissionWaitingOn` (0085, the same oldest
  MISSING / REJECTED owed month) so the dashboard nags about that month instead
  of the current one.
  A Super Admin can **fill in another member's** month from the admin grid
  (`submit_submission_for_member`, 0087; owner-agreed): any non-future month with
  nothing filed or a REJECTED filing, CONFIRMED immediately. No other path
  auto-approves.
  Do not add grace periods, auto-approval, or per-material owed logic without
  agreeing it first.
- `items.stock_type` (Phase 18) splits the `items` table: `CATALOGUE` is the
  member-facing shop (priced, may be `orderable`); `RAW_MATERIAL` / `TOOL` /
  `SEIZED` / `OTHER` are the **company stash** only. Non-catalogue items are
  Super-Admin-only (RLS), force `orderable=false` + `price=0` (constraint + RPC),
  and never reach `create_order`. `/admin/items` shows CATALOGUE only;
  `/admin/inventory` ("Company stash") shows every type and can create any of
  them. Items carry an optional `image_url` thumbnail (`item-images` bucket).
- Do not build the remaining future modules (member inventory requests, a
  production→inventory movement hookup, per-draw cash posting) — the schema
  leaves room; the app does not implement them.
- Run `npm run validate` before committing. Implement one phase at a time.

## Typography note (deviation from global standard)

Global standards discourage Inter as a display font. This project uses Inter for
both body and headings because the PRD explicitly requests it and it matches the
Untitled UI baseline. `--font-display` is a separate token in `globals.css` so a
distinct heading face can be swapped in without refactoring.
