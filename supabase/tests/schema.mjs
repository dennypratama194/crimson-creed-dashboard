/**
 * Migration + RLS + RPC smoke test.
 *
 * Applies every file in supabase/migrations against an in-process PGlite
 * database (no Docker), stubs the Supabase `auth` schema, then exercises the
 * core roleplay workflow and the RLS boundaries. Run: `npm run db:test`.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, "..", "migrations");

let pass = 0;
let fail = 0;
const failures = [];

function ok(name) {
  pass += 1;
  console.log(`  ✓ ${name}`);
}
function bad(name, err) {
  fail += 1;
  failures.push({ name, err });
  console.log(`  ✗ ${name}\n      ${err?.message ?? err}`);
}
async function expect(name, fn) {
  try {
    await fn();
    ok(name);
  } catch (err) {
    bad(name, err);
  }
}
async function expectThrows(name, fn, matcher) {
  try {
    await fn();
    bad(name, new Error("expected an error but the call succeeded"));
  } catch (err) {
    if (matcher && !new RegExp(matcher, "i").test(err.message)) {
      bad(name, new Error(`error did not match /${matcher}/: ${err.message}`));
    } else {
      ok(name);
    }
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const db = await PGlite.create();

async function asRole(role, sub) {
  await db.exec(`reset role;`);
  await db.exec(
    `select set_config('request.jwt.claim.sub', ${sub ? `'${sub}'` : "''"}, false);`,
  );
  if (role) await db.exec(`set role ${role};`);
}
async function one(sql, params) {
  const res = await db.query(sql, params);
  return res.rows[0];
}

// ── bootstrap: roles + stubbed Supabase auth schema ────────────────────────
// Reusable, because the idempotency check near the end of the suite builds a
// second, throwaway database rather than replaying migrations into this one.
async function bootstrapAuthStub(target) {
  await target.exec(`
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  grant anon, authenticated, service_role to "postgres";

  create schema auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text unique
  );
  create or replace function auth.uid()
  returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
  $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;

  -- minimal stand-in for Supabase Storage (0017 targets storage.buckets/objects)
  create schema storage;
  create table storage.buckets (
    id text primary key,
    name text,
    public boolean default false,
    file_size_limit bigint,
    allowed_mime_types text[]
  );
  create table storage.objects (
    id uuid primary key default gen_random_uuid(),
    bucket_id text references storage.buckets (id),
    name text
  );
  alter table storage.objects enable row level security;
  grant usage on schema storage to anon, authenticated, service_role;
`);
}

await bootstrapAuthStub(db);

// ── apply migrations in order ─────────────────────────────────────────────
const files = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();

console.log(`\nApplying ${files.length} migrations`);
for (const file of files) {
  const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
  try {
    await db.exec(sql);
    ok(file);
  } catch (err) {
    bad(file, err);
    console.log("\nMigration failed — stopping.\n");
    printSummaryAndExit();
  }
}

// ── seed a tiny fixture as the table owner (bypasses RLS) ─────────────────
console.log("\nFixture");
const admin = await one(
  `insert into auth.users (email) values ('admin@test') returning id`,
);
const m1 = await one(
  `insert into auth.users (email) values ('m1@test') returning id`,
);
const m2 = await one(
  `insert into auth.users (email) values ('m2@test') returning id`,
);
const inactive = await one(
  `insert into auth.users (email) values ('ex@test') returning id`,
);

await db.query(
  `insert into members (user_id, username, display_name, role, status) values
     ($1,'admin_boss','Admin Boss','SUPER_ADMIN','ACTIVE'),
     ($2,'member_one','Member One','MEMBER','ACTIVE'),
     ($3,'member_two','Member Two','MEMBER','ACTIVE'),
     ($4,'ex_member','Ex Member','MEMBER','INACTIVE')`,
  [admin.id, m1.id, m2.id, inactive.id],
);

// member.id (referenced by orders/notifications) differs from auth.users.id
const memberId = {};
for (const u of [
  ["admin", admin.id],
  ["m1", m1.id],
  ["m2", m2.id],
]) {
  const row = await one(`select id from members where user_id = $1`, [u[1]]);
  memberId[u[0]] = row.id;
}

const item = await one(
  `insert into items (name, category, unit, price, low_stock_threshold)
   values ('9mm Rounds','AMMO','ROUND',2.50,20) returning id`,
);
const item2 = await one(
  `insert into items (name, category, unit, price, active, orderable)
   values ('Prototype Rifle','WEAPON','UNIT',5000,true,false) returning id`,
);
ok("fixture created");

await expect("inventory row auto-created for each item", async () => {
  // 2 fixture items + 3 seeded by 0033 (Metal Scrap / Empty Bottle / Empty Can)
  const r = await one(`select count(*)::int n from inventory`);
  assert(r.n === 5, `expected 5 inventory rows, got ${r.n}`);
});

// ── auth predicates ──────────────────────────────────────────────────────
console.log("\nAuth predicates");
await asRole("authenticated", admin.id);
await expect("is_super_admin() true for active admin", async () => {
  const r = await one(`select app.is_super_admin() v`);
  assert(r.v === true, "expected true");
});
await asRole("authenticated", m1.id);
await expect("is_super_admin() false for member", async () => {
  const r = await one(`select app.is_super_admin() v`);
  assert(r.v === false, "expected false");
});
await asRole("authenticated", inactive.id);
await expect("is_active_member() false for INACTIVE member", async () => {
  const r = await one(`select app.is_active_member() v`);
  assert(r.v === false, "expected false");
});

// ── create_order ─────────────────────────────────────────────────────────
console.log("\ncreate_order");
await asRole("authenticated", m1.id);
let order;
await expect(
  "member creates a 2-line order; totals computed server-side",
  async () => {
    order = await one(`select * from create_order($1::jsonb, $2)`, [
      JSON.stringify([
        { item_id: item.id, quantity: 4 },
        { item_id: item.id, quantity: 2 }, // duplicate -> merged to 6
      ]),
      "Rush please",
    ]);
    assert(order.status === "PENDING", `status ${order.status}`);
    assert(
      order.payment_status === "UNPAID",
      `payment ${order.payment_status}`,
    );
    assert(
      Number(order.total) === 15,
      `total ${order.total} (expected 6 * 2.50)`,
    );
    const oi = await db.query(`select * from order_items where order_id = $1`, [
      order.id,
    ]);
    assert(
      oi.rows.length === 1,
      `expected 1 merged line, got ${oi.rows.length}`,
    );
    assert(
      Number(oi.rows[0].unit_price_snapshot) === 2.5,
      "price not snapshotted",
    );
    assert(
      oi.rows[0].item_name_snapshot === "9mm Rounds",
      "name not snapshotted",
    );
  },
);

await expectThrows(
  "create_order rejects a non-orderable item",
  () =>
    db.query(`select create_order($1::jsonb, null)`, [
      JSON.stringify([{ item_id: item2.id, quantity: 1 }]),
    ]),
  "not available to order",
);
await expectThrows(
  "create_order rejects quantity <= 0",
  () =>
    db.query(`select create_order($1::jsonb, null)`, [
      JSON.stringify([{ item_id: item.id, quantity: 0 }]),
    ]),
  "greater than zero",
);
await asRole("authenticated", inactive.id);
await expectThrows(
  "create_order rejects an INACTIVE member",
  () =>
    db.query(`select create_order($1::jsonb, null)`, [
      JSON.stringify([{ item_id: item.id, quantity: 1 }]),
    ]),
  "active members",
);

// price snapshot survives a catalogue price change
await asRole(null); // ground-truth checks as the table owner
await db.query(`update items set price = 99 where id = $1`, [item.id]);
await expect(
  "historical order_item price unchanged after catalogue edit",
  async () => {
    const oi = await one(
      `select unit_price_snapshot from order_items where order_id = $1`,
      [order.id],
    );
    assert(
      Number(oi.unit_price_snapshot) === 2.5,
      `snapshot drifted to ${oi.unit_price_snapshot}`,
    );
  },
);
await db.query(`update items set price = 2.50 where id = $1`, [item.id]);

// ── RLS: order visibility ────────────────────────────────────────────────
console.log("\nRLS — orders");
await asRole("authenticated", m2.id);
await expect("member_two cannot see member_one's order", async () => {
  const r = await one(`select count(*)::int n from orders`);
  assert(r.n === 0, `expected 0 visible orders, got ${r.n}`);
});
await expect("member_two cannot see member_one's order_items", async () => {
  const r = await one(`select count(*)::int n from order_items`);
  assert(r.n === 0, `expected 0, got ${r.n}`);
});
await asRole("authenticated", m1.id);
await expect("member_one sees exactly their own order", async () => {
  const r = await one(`select count(*)::int n from orders`);
  assert(r.n === 1, `expected 1, got ${r.n}`);
});
await asRole("authenticated", admin.id);
await expect("admin sees all orders", async () => {
  const r = await one(`select count(*)::int n from orders`);
  assert(r.n === 1, `expected 1, got ${r.n}`);
});

// ── RLS: inventory hidden from members ───────────────────────────────────
await asRole("authenticated", m1.id);
await expect("member cannot see inventory", async () => {
  const r = await one(`select count(*)::int n from inventory`);
  assert(r.n === 0, `expected 0, got ${r.n}`);
});

// ── payment + workflow ──────────────────────────────────────────────────
console.log("\nWorkflow");
await asRole("authenticated", m1.id);
await expectThrows(
  "submit_order_payment requires a recipient",
  () => db.query(`select submit_order_payment($1, null)`, [order.id]),
  "Choose who you paid",
);
await expect("member submits payment naming the recipient", async () => {
  const o = await one(`select * from submit_order_payment($1, $2)`, [
    order.id,
    memberId.admin,
  ]);
  assert(o.payment_status === "PAYMENT_SUBMITTED", o.payment_status);
  assert(o.paid_to === memberId.admin, `paid_to ${o.paid_to}`);
  assert(o.paid_to_name === "Admin Boss", `paid_to_name ${o.paid_to_name}`);
});
await expectThrows(
  "member cannot verify payment",
  () => db.query(`select verify_order_payment($1, null)`, [order.id]),
  "Super Admin",
);
await asRole("authenticated", admin.id);
await expect("admin verifies payment with a note", async () => {
  const o = await one(`select * from verify_order_payment($1, $2)`, [
    order.id,
    "Confirmed in-game",
  ]);
  assert(o.payment_status === "PAID", o.payment_status);
  assert(o.payment_note === "Confirmed in-game", o.payment_note);
});
await expect("payment verification created an audit row", async () => {
  const r = await one(
    `select count(*)::int n from audit_logs where action = 'PAYMENT_VERIFIED' and entity_id = $1`,
    [order.id],
  );
  assert(r.n === 1, `expected 1 audit row, got ${r.n}`);
});
await asRole(null);
await expect("member_one was notified of payment confirmation", async () => {
  const r = await one(
    `select count(*)::int n from notifications where recipient_id = $1 and type = 'PAYMENT_CONFIRMED'`,
    [memberId.m1],
  );
  assert(r.n === 1, `expected 1, got ${r.n}`);
});
await asRole("authenticated", admin.id);

await expect("admin starts processing", async () => {
  const o = await one(`select * from start_order_processing($1)`, [order.id]);
  assert(o.status === "PROCESSING", o.status);
});
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot cancel once PROCESSING",
  () => db.query(`select cancel_order($1, null)`, [order.id]),
  "while it is still pending",
);

await asRole("authenticated", admin.id);
await expect("admin tops up stock (+50)", async () => {
  const inv = await one(
    `select * from record_inventory_movement($1,'IN',50,'restock')`,
    [item.id],
  );
  assert(inv.current_quantity === 50, `qty ${inv.current_quantity}`);
});
await expect(
  "distribution draws stock down by the ordered quantity",
  async () => {
    const o = await one(`select * from record_order_distribution($1, $2)`, [
      order.id,
      "Handed over at the docks",
    ]);
    assert(o.distribution_status === "DISTRIBUTED", o.distribution_status);
    const inv = await one(
      `select current_quantity from inventory where item_id = $1`,
      [item.id],
    );
    assert(
      inv.current_quantity === 44,
      `expected 44 (50 - 6), got ${inv.current_quantity}`,
    );
    const mv = await one(
      `select count(*)::int n from inventory_movements where reference_type='ORDER' and reference_id=$1`,
      [order.id],
    );
    assert(mv.n === 1, `expected 1 distribution movement, got ${mv.n}`);
  },
);
await expect("admin completes the order", async () => {
  const o = await one(`select * from complete_order($1)`, [order.id]);
  assert(o.status === "COMPLETED", o.status);
});
await expectThrows(
  "no arbitrary transition: completed order cannot be cancelled",
  () => db.query(`select cancel_order($1, 'oops')`, [order.id]),
  "cannot be cancelled",
);
await expect("full timeline was recorded", async () => {
  const r = await one(
    `select count(*)::int n from order_timeline where order_id = $1`,
    [order.id],
  );
  assert(r.n >= 6, `expected >= 6 timeline entries, got ${r.n}`);
});

// ── record_order_payment: one-step admin payment ───────────────────────
console.log("\nrecord_order_payment");
await asRole("authenticated", m1.id);
const order2 = await one(`select * from create_order($1::jsonb, $2)`, [
  JSON.stringify([{ item_id: item.id, quantity: 1 }]),
  null,
]);
await expectThrows(
  "member cannot record payment",
  () => db.query(`select record_order_payment($1, null)`, [order2.id]),
  "Super Admin",
);
await asRole("authenticated", admin.id);
await expectThrows(
  "record_order_payment needs a recipient when none is on the order",
  () =>
    db.query(`select record_order_payment($1, $2)`, [order2.id, "no payee"]),
  "Choose who was paid",
);
await expect("admin records payment straight to PAID from UNPAID", async () => {
  const o = await one(`select * from record_order_payment($1, $2, $3)`, [
    order2.id,
    "Cash at the lock-up",
    memberId.admin,
  ]);
  assert(o.payment_status === "PAID", o.payment_status);
  assert(o.payment_note === "Cash at the lock-up", o.payment_note);
  assert(o.paid_to === memberId.admin, `paid_to ${o.paid_to}`);
  assert(o.paid_to_name === "Admin Boss", `paid_to_name ${o.paid_to_name}`);
});
await expect("recording payment wrote an audit row", async () => {
  const r = await one(
    `select count(*)::int n from audit_logs where action = 'PAYMENT_VERIFIED' and entity_id = $1`,
    [order2.id],
  );
  assert(r.n === 1, `expected 1 audit row, got ${r.n}`);
});
await expectThrows(
  "cannot record payment on an already-paid order",
  () => db.query(`select record_order_payment($1, null)`, [order2.id]),
  "already paid",
);
await asRole(null);
await expect("member_one was notified the payment was recorded", async () => {
  const r = await one(
    `select count(*)::int n from notifications where recipient_id = $1 and type = 'PAYMENT_CONFIRMED'`,
    [memberId.m1],
  );
  assert(r.n === 2, `expected 2, got ${r.n}`);
});
await asRole("authenticated", admin.id);

// ── low stock notification ──────────────────────────────────────────────
console.log("\nLow stock");
await expect("dropping below threshold notifies admins", async () => {
  await db.query(`select record_inventory_movement($1,'OUT',-30,'shrinkage')`, [
    item.id,
  ]);
  const inv = await one(
    `select current_quantity from inventory where item_id = $1`,
    [item.id],
  );
  assert(inv.current_quantity === 14, `qty ${inv.current_quantity}`);
  const r = await one(
    `select count(*)::int n from notifications where type = 'LOW_STOCK' and reference_id = $1`,
    [item.id],
  );
  assert(r.n === 1, `expected 1 low-stock notification, got ${r.n}`);
});

// ── item catalogue RPCs ────────────────────────────────────────────────
console.log("\nItem catalogue");
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot create an item",
  () =>
    db.query(
      `select create_item('Hack','OTHER','UNIT',1,null,null,0,true,true)`,
    ),
  "Super Admin",
);
await asRole("authenticated", admin.id);
let catItem;
await expect(
  "admin creates an item (audit + inventory row + image)",
  async () => {
    catItem = await one(
      `select * from create_item($1,'VEST','UNIT',$2,$3,$4,$5,true,true,$6)`,
      [
        "Trauma Plate",
        1250,
        "Ceramic insert",
        "TP-01",
        12,
        "https://img.test/plate.png",
      ],
    );
    assert(Number(catItem.price) === 1250, `price ${catItem.price}`);
    assert(
      catItem.image_url === "https://img.test/plate.png",
      `image_url ${catItem.image_url}`,
    );
    await asRole(null);
    const inv = await one(
      `select count(*)::int n from inventory where item_id = $1`,
      [catItem.id],
    );
    assert(inv.n === 1, "inventory row not auto-created");
    const aud = await one(
      `select count(*)::int n from audit_logs where action='ITEM_CREATED' and entity_id=$1`,
      [catItem.id],
    );
    assert(aud.n === 1, "no ITEM_CREATED audit row");
    await asRole("authenticated", admin.id);
  },
);
await expect("admin updates an item; price change is audited", async () => {
  const updated = await one(
    `select * from update_item($1,'Trauma Plate','VEST','UNIT',$2,null,null,12,true,true)`,
    [catItem.id, 1400],
  );
  assert(Number(updated.price) === 1400, `price ${updated.price}`);
  await asRole(null);
  const aud = await one(
    `select old_values->>'price' o, new_values->>'price' n
       from audit_logs where action='ITEM_UPDATED' and entity_id=$1
       order by created_at desc limit 1`,
    [catItem.id],
  );
  assert(
    Number(aud.o) === 1250 && Number(aud.n) === 1400,
    `audit price delta wrong: ${aud.o} -> ${aud.n}`,
  );
  await asRole("authenticated", admin.id);
});
await expect(
  "archiving hides the item from members but keeps it orderable-safe",
  async () => {
    const archived = await one(`select * from archive_item($1)`, [catItem.id]);
    assert(archived.archived_at !== null, "archived_at not set");
    assert(
      archived.active === false && archived.orderable === false,
      "flags not cleared",
    );
    await asRole("authenticated", m1.id);
    const visible = await one(
      `select count(*)::int n from items where id = $1`,
      [catItem.id],
    );
    assert(visible.n === 0, "archived item still visible to member");
    await asRole("authenticated", admin.id);
  },
);
await expectThrows(
  "cannot edit an archived item",
  () =>
    db.query(
      `select update_item($1,'x','VEST','UNIT',1,null,null,0,true,true)`,
      [catItem.id],
    ),
  "Restore this item",
);
await expect("restore brings it back", async () => {
  const restored = await one(`select * from restore_item($1)`, [catItem.id]);
  assert(
    restored.archived_at === null && restored.active === true,
    "not restored",
  );
});

// ── stock types (company stash) ────────────────────────────────────────
let stashItem;
await expect(
  "non-catalogue item is forced non-orderable and priced 0",
  async () => {
    stashItem = await one(
      `select * from create_item($1,'TOOL','UNIT',$2,null,null,3,true,true,null,'TOOL')`,
      ["Thermite Charge", 500],
    );
    assert(
      stashItem.stock_type === "TOOL",
      `stock_type ${stashItem.stock_type}`,
    );
    assert(
      stashItem.orderable === false,
      "non-catalogue item stayed orderable",
    );
    assert(Number(stashItem.price) === 0, `price ${stashItem.price}`);
  },
);
await expect("members cannot see non-catalogue stock", async () => {
  await asRole("authenticated", m1.id);
  const seen = await one(`select count(*)::int n from items where id = $1`, [
    stashItem.id,
  ]);
  assert(seen.n === 0, "member can see a stash-only item");
  await asRole("authenticated", admin.id);
});
await expectThrows(
  "the orderable flag cannot be set on non-catalogue stock",
  () =>
    db.query(`update items set orderable = true where id = $1`, [stashItem.id]),
  "items_only_catalogue_orderable",
);
await expect(
  "0033 material items are reclassified as raw materials",
  async () => {
    const bad = await one(
      `select count(*)::int n from items i
       join submission_material_types s on s.inventory_item_id = i.id
      where i.stock_type <> 'RAW_MATERIAL'`,
    );
    assert(bad.n === 0, `${bad.n} material item(s) not RAW_MATERIAL`);
  },
);

// ── organization settings ──────────────────────────────────────────────
console.log("\nSettings");
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot change org settings",
  () => db.query(`select update_organization_settings('Hacked', null)`),
  "Super Admin",
);
await asRole("authenticated", admin.id);
await expect("admin updates org settings (audited)", async () => {
  const row = await one(`select * from update_organization_settings($1, $2)`, [
    "Crimson Creed HQ",
    "https://example.test/logo.png",
  ]);
  assert(row.org_name === "Crimson Creed HQ", `name ${row.org_name}`);
  await asRole(null);
  const aud = await one(
    `select count(*)::int n from audit_logs where action = 'SETTINGS_UPDATED'`,
  );
  assert(aud.n === 1, `expected 1 settings audit row, got ${aud.n}`);
  await asRole("authenticated", admin.id);
});

// ── append-only enforcement ─────────────────────────────────────────────
console.log("\nAppend-only");
await asRole(null); // back to postgres/superuser — still must be blocked by trigger
await expectThrows(
  "audit_logs reject UPDATE (even as superuser)",
  () => db.query(`update audit_logs set action = 'ORDER_CREATED'`),
  "append-only",
);
await expectThrows(
  "order_items reject UPDATE",
  () => db.query(`update order_items set quantity = 999`),
  "append-only",
);
await expectThrows(
  "inventory_movements reject DELETE",
  () => db.query(`delete from inventory_movements`),
  "append-only",
);

// ── member self-update guard ───────────────────────────────────────────
console.log("\nMember self-service");
await asRole("authenticated", m1.id);
await expect("member can change own display_name", async () => {
  await db.query(`update members set display_name = 'Mo' where user_id = $1`, [
    m1.id,
  ]);
});
await expectThrows(
  "member cannot escalate own role",
  () =>
    db.query(`update members set role = 'SUPER_ADMIN' where user_id = $1`, [
      m1.id,
    ]),
  "display name",
);
await expect("member cannot update another member's row (RLS)", async () => {
  const res = await db.query(
    `update members set display_name = 'x' where user_id = $1`,
    [m2.id],
  );
  assert(
    res.affectedRows === 0,
    `expected 0 rows affected, got ${res.affectedRows}`,
  );
});
await expectThrows(
  "member cannot store an over-long display_name (0046 guard)",
  () =>
    db.query(
      `update members set display_name = repeat('x', 200) where user_id = $1`,
      [m1.id],
    ),
  "members_display_name_max_len",
);

// ── production & payroll ───────────────────────────────────────────────
console.log("\nProduction & payroll");
await asRole(null);
const weed = await one(
  `insert into items (name, category, unit, price) values ('Processed Weed','PRODUCT','GRAM',0) returning id`,
);

await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot set a production rate",
  () => db.query(`select set_production_rate($1, 5)`, [weed.id]),
  "Super Admin",
);
await asRole("authenticated", admin.id);
await expectThrows(
  "rate rejected for a non-PRODUCT item",
  () => db.query(`select set_production_rate($1, 5)`, [item.id]),
  "PRODUCT",
);
await expect("admin sets a production pay rate", async () => {
  const r = await one(`select * from set_production_rate($1, $2)`, [
    weed.id,
    12.5,
  ]);
  assert(Number(r.unit_rate) === 12.5, `rate ${r.unit_rate}`);
});
await expect(
  "create_production_product makes item + rate in one call (0048)",
  async () => {
    const r = await one(`select * from create_production_product($1, $2, $3)`, [
      "Cut Cocaine",
      "GRAM",
      8.25,
    ]);
    assert(Number(r.unit_rate) === 8.25, `rate ${r.unit_rate}`);
    await asRole(null);
    const it = await one(
      `select category, orderable, price from items where id = $1`,
      [r.item_id],
    );
    assert(
      it.category === "PRODUCT" &&
        it.orderable === false &&
        Number(it.price) === 0,
      `item shape wrong: ${JSON.stringify(it)}`,
    );
    await asRole("authenticated", admin.id);
  },
);
await expectThrows(
  "create_production_product rolls back the item when the rate is invalid",
  () =>
    db.query(`select create_production_product($1, $2, $3)`, [
      "Bad Batch",
      "GRAM",
      -1,
    ]),
  "zero or more",
);
await expect("…and left no orphan item behind", async () => {
  await asRole(null);
  const r = await one(
    `select count(*)::int n from items where name = 'Bad Batch'`,
  );
  assert(r.n === 0, `expected 0 orphan items, got ${r.n}`);
  await asRole("authenticated", admin.id);
});

await asRole("authenticated", m1.id);
await expectThrows(
  "log rejected when quantity <= 0",
  () => db.query(`select submit_production_log($1, 0, null, null)`, [weed.id]),
  "greater than zero",
);
let plog;
await expect(
  "member logs production; payout computed server-side from the rate",
  async () => {
    plog = await one(`select * from submit_production_log($1, $2, $3, $4)`, [
      weed.id,
      40,
      "2026-08-20T12:00:00Z",
      "night shift",
    ]);
    assert(plog.status === "PENDING", `status ${plog.status}`);
    assert(Number(plog.quantity) === 40, `qty ${plog.quantity}`);
    assert(
      Number(plog.unit_rate_snapshot) === 12.5,
      `rate snap ${plog.unit_rate_snapshot}`,
    );
    assert(
      Number(plog.payout_amount) === 500,
      `payout ${plog.payout_amount} (expected 40 * 12.5)`,
    );
    assert(
      plog.item_name_snapshot === "Processed Weed",
      "name not snapshotted",
    );
  },
);

// rate change must not rewrite an existing log
await asRole("authenticated", admin.id);
await db.query(`select set_production_rate($1, 99)`, [weed.id]);
await asRole(null);
await expect(
  "historical log payout unchanged after a rate change",
  async () => {
    const r = await one(
      `select unit_rate_snapshot, payout_amount from production_logs where id = $1`,
      [plog.id],
    );
    assert(
      Number(r.unit_rate_snapshot) === 12.5 && Number(r.payout_amount) === 500,
      `snapshot drifted: ${r.unit_rate_snapshot} / ${r.payout_amount}`,
    );
  },
);
await asRole("authenticated", admin.id);
await db.query(`select set_production_rate($1, 12.5)`, [weed.id]);

// a second member logs some production too
await asRole("authenticated", m2.id);
const plog2 = await one(
  `select * from submit_production_log($1, $2, $3, null)`,
  [weed.id, 10, "2026-08-21T09:00:00Z"],
);

// RLS: members only see their own logs
await expect("member_two cannot see member_one's production logs", async () => {
  const r = await one(
    `select count(*)::int n from production_logs where id = $1`,
    [plog.id],
  );
  assert(r.n === 0, `expected 0, got ${r.n}`);
});

await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot review a production log",
  () => db.query(`select review_production_log($1, true, null)`, [plog.id]),
  "Super Admin",
);

await asRole("authenticated", admin.id);
await expectThrows(
  "rejecting a log requires a reason",
  () => db.query(`select review_production_log($1, false, null)`, [plog2.id]),
  "reason is required",
);
await expect("admin approves a production log (member notified)", async () => {
  const r = await one(`select * from review_production_log($1, true, $2)`, [
    plog.id,
    "verified on stream",
  ]);
  assert(r.status === "APPROVED", `status ${r.status}`);
  await asRole(null);
  const notif = await one(
    `select count(*)::int n from notifications where recipient_id = $1 and type = 'PRODUCTION_LOG_APPROVED'`,
    [memberId.m1],
  );
  assert(notif.n === 1, `expected 1 approval notification, got ${notif.n}`);
  await asRole("authenticated", admin.id);
});
await expect("admin approves the second log", async () => {
  const r = await one(`select * from review_production_log($1, true, null)`, [
    plog2.id,
  ]);
  assert(r.status === "APPROVED", `status ${r.status}`);
});
await expectThrows(
  "a reviewed log cannot be reviewed again",
  () => db.query(`select review_production_log($1, false, 'nope')`, [plog.id]),
  "already",
);

// a pending log that a member cancels
await asRole("authenticated", m1.id);
const plog3 = await one(
  `select * from submit_production_log($1, $2, $3, null)`,
  [weed.id, 5, "2026-08-22T09:00:00Z"],
);
await expect("member cancels their own pending log", async () => {
  const r = await one(`select * from cancel_production_log($1)`, [plog3.id]);
  assert(r.status === "CANCELLED", `status ${r.status}`);
});

// payroll run: finalize rolls approved in-range logs into per-member lines
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot open a payroll run",
  () => db.query(`select create_payroll_run('2026-08-01','2026-08-31',null)`),
  "Super Admin",
);
await asRole("authenticated", admin.id);
let run;
await expect("admin opens a draft payroll run", async () => {
  run = await one(
    `select * from create_payroll_run('2026-08-01','2026-08-31','August')`,
  );
  assert(run.status === "DRAFT", `status ${run.status}`);
  assert(/^PR-\d{6}$/.test(run.run_number), `run_number ${run.run_number}`);
});
await expect(
  "finalize rolls approved logs into member lines and totals server-side",
  async () => {
    const r = await one(`select * from finalize_payroll_run($1)`, [run.id]);
    assert(r.status === "FINALIZED", `status ${r.status}`);
    // m1: 40 * 12.5 = 500 ; m2: 10 * 12.5 = 125 ; total 625
    assert(Number(r.total_amount) === 625, `total ${r.total_amount}`);
    await asRole(null);
    const lines = await db.query(
      `select member_id, log_count, gross_amount from payroll_run_lines where payroll_run_id = $1 order by gross_amount desc`,
      [run.id],
    );
    assert(
      lines.rows.length === 2,
      `expected 2 lines, got ${lines.rows.length}`,
    );
    assert(
      Number(lines.rows[0].gross_amount) === 500 &&
        Number(lines.rows[1].gross_amount) === 125,
      `line amounts wrong: ${JSON.stringify(lines.rows)}`,
    );
    const stamped = await one(
      `select count(*)::int n from production_logs where payroll_run_id = $1`,
      [run.id],
    );
    assert(stamped.n === 2, `expected 2 stamped logs, got ${stamped.n}`);
    await asRole("authenticated", admin.id);
  },
);
await expectThrows(
  "a finalized run cannot be finalized again",
  () => db.query(`select finalize_payroll_run($1)`, [run.id]),
  "draft",
);

// member sees their own payroll line + gets paid
await asRole("authenticated", m1.id);
await expect("member sees their own payroll run + line", async () => {
  const runs = await one(`select count(*)::int n from payroll_runs`);
  assert(runs.n === 1, `expected 1 visible run, got ${runs.n}`);
  const line = await one(
    `select gross_amount from payroll_run_lines where payroll_run_id = $1`,
    [run.id],
  );
  assert(Number(line.gross_amount) === 500, `line ${line?.gross_amount}`);
});
await asRole("authenticated", m2.id);
await expect("member_two cannot see member_one's payroll line", async () => {
  const r = await one(
    `select count(*)::int n from payroll_run_lines where member_id = $1`,
    [memberId.m1],
  );
  assert(r.n === 0, `expected 0, got ${r.n}`);
});
await asRole("authenticated", admin.id);
await expect("admin marks the run paid (members notified)", async () => {
  const r = await one(`select * from mark_payroll_run_paid($1)`, [run.id]);
  assert(r.status === "PAID", `status ${r.status}`);
  await asRole(null);
  const notif = await one(
    `select count(*)::int n from notifications where type = 'PAYROLL_PAID'`,
  );
  assert(notif.n === 2, `expected 2 paid notifications, got ${notif.n}`);
  await asRole("authenticated", admin.id);
});
await expect("payroll_run_lines are immutable", async () => {
  await asRole(null);
  let blocked = false;
  try {
    await db.query(`update payroll_run_lines set gross_amount = 0`);
  } catch {
    blocked = true;
  }
  assert(blocked, "expected the append-only trigger to block the update");
});

// ── company cash (0024-0027) ─────────────────────────────────────────────
console.log("\nCompany cash");
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot record a cash entry",
  () =>
    db.query(
      `select record_cash_entry('IN', 500, 'SALES_REVENUE', null, null, false)`,
    ),
  "Super Admin",
);

await asRole("authenticated", admin.id);
await expect("balance starts at zero", async () => {
  const r = await one(`select balance from cash_account where id = true`);
  assert(Number(r.balance) === 0, `balance ${r.balance}`);
});

let cashIncome;
await expect(
  "admin records income; balance + snapshot move server-side",
  async () => {
    cashIncome = await one(
      `select * from record_cash_entry('IN', 500, 'SALES_REVENUE', null, 'first sale', false)`,
    );
    assert(cashIncome.direction === "IN", cashIncome.direction);
    assert(Number(cashIncome.amount) === 500, `amount ${cashIncome.amount}`);
    assert(
      Number(cashIncome.balance_after) === 500,
      `balance_after ${cashIncome.balance_after}`,
    );
    assert(cashIncome.source === "MANUAL", cashIncome.source);
    assert(/^CE-\d{6}$/.test(cashIncome.entry_number), cashIncome.entry_number);
    const acct = await one(`select balance from cash_account where id = true`);
    assert(Number(acct.balance) === 500, `account balance ${acct.balance}`);
  },
);

let cashExpense;
await expect("admin records an expense; balance decreases", async () => {
  cashExpense = await one(
    `select * from record_cash_entry('OUT', 200, 'PAYROLL', null, null, false)`,
  );
  assert(Number(cashExpense.balance_after) === 300, cashExpense.balance_after);
});

await expectThrows(
  "category must match the direction",
  () =>
    db.query(
      `select record_cash_entry('IN', 10, 'PAYROLL', null, null, false)`,
    ),
  "does not belong",
);
await expectThrows(
  "an expense beyond the balance is blocked",
  () =>
    db.query(
      `select record_cash_entry('OUT', 5000, 'OTHER_EXPENSE', null, null, false)`,
    ),
  "more than",
);
await expect("balance unchanged after the rejected writes", async () => {
  const r = await one(`select balance from cash_account where id = true`);
  assert(Number(r.balance) === 300, `balance ${r.balance}`);
});

await expect("p_allow_negative lets the balance go below zero", async () => {
  const e = await one(
    `select * from record_cash_entry('OUT', 800, 'OPERATING_EXPENSE', null, null, true)`,
  );
  assert(Number(e.balance_after) === -500, `balance_after ${e.balance_after}`);
});

let cashReversal;
await expect(
  "reversing an entry posts the opposite and restores the balance",
  async () => {
    cashReversal = await one(`select * from reverse_cash_entry($1, $2)`, [
      cashExpense.id,
      "logged twice",
    ]);
    assert(cashReversal.direction === "IN", cashReversal.direction);
    assert(Number(cashReversal.amount) === 200, cashReversal.amount);
    assert(cashReversal.source === "ADJUSTMENT", cashReversal.source);
    assert(
      cashReversal.reverses_entry_id === cashExpense.id,
      "reverses_entry_id not linked",
    );
    const r = await one(`select balance from cash_account where id = true`);
    assert(Number(r.balance) === -300, `balance ${r.balance}`);
  },
);
await expectThrows(
  "an entry cannot be reversed twice",
  () => db.query(`select reverse_cash_entry($1, 'again')`, [cashExpense.id]),
  "already been reversed",
);
await expectThrows(
  "a reversal entry cannot itself be reversed",
  () => db.query(`select reverse_cash_entry($1, 'no')`, [cashReversal.id]),
  "cannot itself be reversed",
);

await expect(
  "an entry can be attributed to a Super Admin (handled_by)",
  async () => {
    const e = await one(
      `select * from record_cash_entry('IN', 100, 'OTHER_INCOME', null, null, false, $1)`,
      [memberId.admin],
    );
    assert(e.handled_by === memberId.admin, `handled_by ${e.handled_by}`);
  },
);
await expectThrows(
  "handled_by cannot be a plain member",
  () =>
    db.query(
      `select record_cash_entry('IN', 100, 'OTHER_INCOME', null, null, false, $1)`,
      [memberId.m1],
    ),
  "only be attributed to a Super Admin",
);
await expect("a reversal carries the original's handler", async () => {
  const src = await one(
    `select * from record_cash_entry('OUT', 50, 'WITHDRAWAL', null, null, true, $1)`,
    [memberId.admin],
  );
  const rev = await one(`select * from reverse_cash_entry($1, 'test')`, [
    src.id,
  ]);
  assert(
    rev.handled_by === memberId.admin,
    `reversal handled_by ${rev.handled_by}`,
  );
});

// ── cash ledger running balance (0083) ──────────────────────────────────────
const ledgerPayload = ({ p }) => (typeof p === "string" ? JSON.parse(p) : p);
let backdated;
await expect(
  "ledger balance adds up row to row, backdated entries included",
  async () => {
    backdated = await one(
      `select * from record_cash_entry('IN', 1000, 'OTHER_INCOME', '2000-01-01T00:00:00Z', 'backdated', false)`,
    );
    const p = ledgerPayload(
      await one(`select cash_ledger_page(null, null, null, 100, 0) as p`),
    );
    const acct = await one(`select balance from cash_account where id = true`);
    assert(p.total === p.rows.length, `total ${p.total} vs ${p.rows.length}`);
    assert(
      Number(p.rows[0].running_balance) === Number(acct.balance),
      `top row ${p.rows[0].running_balance} vs account ${acct.balance}`,
    );
    for (let i = 0; i < p.rows.length - 1; i++) {
      const r = p.rows[i];
      const delta = (r.direction === "IN" ? 1 : -1) * Number(r.amount);
      const step =
        Number(r.running_balance) - Number(p.rows[i + 1].running_balance);
      assert(step === delta, `${r.entry_number}: step ${step} vs ${delta}`);
    }
    const last = p.rows[p.rows.length - 1];
    assert(last.id === backdated.id, "backdated entry should sort oldest");
    assert(
      Number(last.running_balance) === 1000,
      `backdated running_balance ${last.running_balance}`,
    );
    assert(
      Number(backdated.balance_after) === Number(acct.balance),
      "balance_after stays the balance at posting",
    );
  },
);
await expect("a filter narrows the rows, not the balance", async () => {
  const p = ledgerPayload(
    await one(
      `select cash_ledger_page(null, 'OTHER_INCOME', null, 100, 0) as p`,
    ),
  );
  assert(
    p.rows.every((r) => r.category === "OTHER_INCOME"),
    "filter leaked another category",
  );
  const row = p.rows.find((r) => r.id === backdated.id);
  assert(Number(row.running_balance) === 1000, `got ${row?.running_balance}`);
});
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot read the cash ledger page",
  () => db.query(`select cash_ledger_page()`),
  "Super Admin",
);
await asRole("authenticated", admin.id);

await asRole("authenticated", m1.id);
await expect("member cannot see the cash ledger or balance", async () => {
  const e = await one(`select count(*)::int n from cash_entries`);
  const a = await one(`select count(*)::int n from cash_account`);
  assert(e.n === 0 && a.n === 0, `expected 0 visible rows, got ${e.n}/${a.n}`);
});
await asRole("authenticated", admin.id);
await expect("recording leaves an audit row", async () => {
  await asRole(null);
  const r = await one(
    `select count(*)::int n from audit_logs where action = 'CASH_ENTRY_RECORDED' and entity_id = $1`,
    [cashIncome.id],
  );
  assert(r.n === 1, `expected 1 audit row, got ${r.n}`);
});
await expect("cash_entries is append-only", async () => {
  let blocked = false;
  try {
    await db.query(`update cash_entries set amount = 0`);
  } catch {
    blocked = true;
  }
  assert(blocked, "expected the append-only trigger to block the update");
});

// ── suppliers (0028-0031) ────────────────────────────────────────────────
console.log("\nSuppliers");
await asRole("authenticated", m1.id);
await expect("member cannot see suppliers or the price book", async () => {
  const s = await one(`select count(*)::int n from suppliers`);
  const si = await one(`select count(*)::int n from supplier_items`);
  assert(s.n === 0 && si.n === 0, `expected 0 visible, got ${s.n}/${si.n}`);
});
await expectThrows(
  "member cannot create a supplier",
  () => db.query(`select create_supplier('Hidden',null,null,true)`),
  "Super Admin",
);

await asRole("authenticated", admin.id);
let supplier;
await expect("admin creates a supplier (audit + activity)", async () => {
  supplier = await one(
    `select * from create_supplier('Peninsula Parts','ask for Rae','trusted',true)`,
  );
  assert(supplier.name === "Peninsula Parts", supplier.name);
  assert(supplier.active === true, "should be active");
  await asRole(null);
  const a = await one(
    `select count(*)::int n from audit_logs where action = 'SUPPLIER_CREATED' and entity_id = $1`,
    [supplier.id],
  );
  const act = await one(
    `select count(*)::int n from activity_logs where reference_type = 'SUPPLIER' and reference_id = $1`,
    [supplier.id],
  );
  assert(a.n === 1 && act.n === 1, `audit ${a.n}, activity ${act.n}`);
  await asRole("authenticated", admin.id);
});

await expect("admin renames a supplier", async () => {
  const updated = await one(
    `select * from update_supplier($1,'Peninsula Parts Co',null,null,true)`,
    [supplier.id],
  );
  assert(updated.name === "Peninsula Parts Co", updated.name);
});

await expect("archive then restore a supplier", async () => {
  const archived = await one(`select * from archive_supplier($1)`, [
    supplier.id,
  ]);
  assert(
    archived.archived_at !== null && archived.active === false,
    "archive should set archived_at and clear active",
  );
  const restored = await one(`select * from restore_supplier($1)`, [
    supplier.id,
  ]);
  assert(
    restored.archived_at === null && restored.active === true,
    "restore should clear archived_at and set active",
  );
});

let supItem;
await expect("set_supplier_item lists an item with buy/sell/max", async () => {
  supItem = await one(
    `select * from set_supplier_item($1,$2,6500,7000,25,true)`,
    [supplier.id, item.id],
  );
  assert(Number(supItem.buy_price) === 6500, supItem.buy_price);
  assert(Number(supItem.sell_price) === 7000, supItem.sell_price);
  assert(supItem.max_quantity === 25, supItem.max_quantity);
});
await expect(
  "set_supplier_item upserts the same pair (no duplicate)",
  async () => {
    const again = await one(
      `select * from set_supplier_item($1,$2,6000,null,null,false)`,
      [supplier.id, item.id],
    );
    assert(again.id === supItem.id, "should update the same row");
    assert(Number(again.buy_price) === 6000, again.buy_price);
    assert(again.sell_price === null, "sell_price should clear to null");
    await asRole(null);
    const c = await one(
      `select count(*)::int n from supplier_items where supplier_id = $1 and item_id = $2`,
      [supplier.id, item.id],
    );
    assert(c.n === 1, `expected 1 row, got ${c.n}`);
    await asRole("authenticated", admin.id);
  },
);
await expectThrows(
  "set_supplier_item rejects a negative buy price",
  () =>
    db.query(`select set_supplier_item($1,$2,-1,null,null,true)`, [
      supplier.id,
      item.id,
    ]),
  "zero or more",
);

await expect("a listed item cannot be hard-deleted (FK restrict)", async () => {
  await asRole(null);
  let blocked = false;
  try {
    await db.query(`delete from items where id = $1`, [item.id]);
  } catch {
    blocked = true;
  }
  assert(blocked, "expected the supplier_items FK to block the delete");
  await asRole("authenticated", admin.id);
});

await expect("remove_supplier_item drops the line", async () => {
  await db.query(`select remove_supplier_item($1)`, [supItem.id]);
  await asRole(null);
  const c = await one(
    `select count(*)::int n from supplier_items where id = $1`,
    [supItem.id],
  );
  assert(c.n === 0, `expected 0 rows, got ${c.n}`);
  await asRole("authenticated", admin.id);
});

// ── relations (0042-0044, 0051) ─────────────────────────────────────────
console.log("\nRelations");
await asRole(null);
const msItemId = (
  await one(
    `select inventory_item_id id from submission_material_types where code = 'MS'`,
  )
).id;
await expect("0051 switched Metal Scrap from kg to pcs (UNIT)", async () => {
  const it = await one(`select unit from items where id = $1`, [msItemId]);
  const mt = await one(
    `select unit from submission_material_types where code = 'MS'`,
  );
  assert(
    it.unit === "UNIT" && mt.unit === "UNIT",
    `item ${it.unit}, material_type ${mt.unit}`,
  );
});
const msQtyBefore = Number(
  (
    await one(
      `select coalesce(current_quantity, 0) q from inventory where item_id = $1`,
      [msItemId],
    )
  ).q,
);
await asRole("authenticated", m1.id);
await expect("member cannot see relations", async () => {
  const r = await one(`select count(*)::int n from relations`);
  assert(r.n === 0, `expected 0 visible, got ${r.n}`);
});
await expectThrows(
  "member cannot create a relation",
  () => db.query(`select create_relation('Hidden', current_date, null)`),
  "Super Admin",
);

await asRole("authenticated", admin.id);
let relation;
await expect("admin creates a relation (audit + activity)", async () => {
  relation = await one(
    `select * from create_relation('Harbour contact', date '2026-01-05', 'docks crew intro', $1, true, date '2026-03-01', true)`,
    [memberId.m1],
  );
  assert(relation.name === "Harbour contact", relation.name);
  const joined = new Date(relation.joined_on).toISOString().slice(0, 10);
  assert(joined === "2026-01-05", joined);
  assert(
    relation.handler_member_id === memberId.m1,
    relation.handler_member_id,
  );
  assert(relation.metal_scrap_settled === true, "metal_scrap_settled");
  const oath = new Date(relation.oath_date).toISOString().slice(0, 10);
  assert(oath === "2026-03-01", oath);
  assert(relation.blood_oath === true, "blood_oath");
  await asRole(null);
  const a = await one(
    `select count(*)::int n from audit_logs where action = 'RELATION_CREATED' and entity_id = $1`,
    [relation.id],
  );
  const act = await one(
    `select count(*)::int n from activity_logs where verb = 'relation.created' and reference_id = $1`,
    [relation.id],
  );
  assert(a.n === 1 && act.n === 1, `audit ${a.n}, activity ${act.n}`);
  await asRole("authenticated", admin.id);
});

await expect(
  "creating a settled relation posts +250 Metal Scrap to the stash",
  async () => {
    await asRole(null);
    const q = Number(
      (
        await one(
          `select current_quantity q from inventory where item_id = $1`,
          [msItemId],
        )
      ).q,
    );
    assert(
      q === msQtyBefore + 250,
      `metal scrap ${q}, expected ${msQtyBefore + 250}`,
    );
    const mv = await one(
      `select count(*)::int n from inventory_movements
       where reference_type = 'RELATION'
         and reference_id = $1 and quantity = 250`,
      [relation.id],
    );
    assert(mv.n === 1, `expected 1 +250 movement, got ${mv.n}`);
    await asRole("authenticated", admin.id);
  },
);

await expect("admin updates a relation (clears optional fields)", async () => {
  const updated = await one(
    `select * from update_relation($1, 'Harbour contact — Nils', date '2026-02-01', null)`,
    [relation.id],
  );
  assert(updated.name === "Harbour contact — Nils", updated.name);
  const joined = new Date(updated.joined_on).toISOString().slice(0, 10);
  assert(joined === "2026-02-01", joined);
  assert(updated.notes === null, "notes should clear to null");
  assert(updated.handler_member_id === null, "handler should clear to null");
  assert(updated.metal_scrap_settled === false, "metal_scrap_settled clears");
  assert(updated.oath_date === null, "oath_date should clear to null");
  assert(updated.blood_oath === false, "blood_oath clears");
});

await expect(
  "reopening the prerequisite reverses the 250 in the stash",
  async () => {
    await asRole(null);
    const q = Number(
      (
        await one(
          `select current_quantity q from inventory where item_id = $1`,
          [msItemId],
        )
      ).q,
    );
    assert(q === msQtyBefore, `metal scrap back to ${msQtyBefore}, got ${q}`);
    const rev = await one(
      `select count(*)::int n from inventory_movements
       where reference_type = 'RELATION' and reference_id = $1 and quantity = -250`,
      [relation.id],
    );
    assert(rev.n === 1, `expected 1 reversal movement, got ${rev.n}`);
    await asRole("authenticated", admin.id);
  },
);

await expect("re-settling posts +250 again", async () => {
  await one(
    `select * from update_relation($1, 'Harbour contact — Nils', date '2026-02-01', null, null, true, null, false)`,
    [relation.id],
  );
  await asRole(null);
  const q = Number(
    (
      await one(`select current_quantity q from inventory where item_id = $1`, [
        msItemId,
      ])
    ).q,
  );
  assert(q === msQtyBefore + 250, `metal scrap ${q}`);
  await asRole("authenticated", admin.id);
});

await expect(
  "updating a settled relation without touching the flag posts nothing",
  async () => {
    await asRole(null);
    const before = (
      await one(
        `select count(*)::int n from inventory_movements where reference_type = 'RELATION' and reference_id = $1`,
        [relation.id],
      )
    ).n;
    await asRole("authenticated", admin.id);
    await one(
      `select * from update_relation($1, 'Harbour contact — Nils 2', date '2026-02-01', 'note', null, true, null, false)`,
      [relation.id],
    );
    await asRole(null);
    const after = (
      await one(
        `select count(*)::int n from inventory_movements where reference_type = 'RELATION' and reference_id = $1`,
        [relation.id],
      )
    ).n;
    assert(after === before, `movements changed ${before} -> ${after}`);
    await asRole("authenticated", admin.id);
  },
);

await expectThrows(
  "create_relation rejects a blank name",
  () => db.query(`select create_relation('   ', current_date, null)`),
  "required",
);

// ── auth throttle (0022) ──────────────────────────────────────────────────
await asRole(null);
await expect(
  "auth throttle blocks after the limit and clears on success",
  async () => {
    const k = "test:signin:198.51.100.7";
    for (let i = 1; i <= 3; i += 1) {
      const r = await one(`select hit_auth_throttle($1, 3, 900, 900) as wait`, [
        k,
      ]);
      assert(Number(r.wait) === 0, `attempt ${i} should pass, got ${r.wait}`);
    }
    const blocked = await one(
      `select hit_auth_throttle($1, 3, 900, 900) as wait`,
      [k],
    );
    assert(
      Number(blocked.wait) > 0,
      `4th attempt should be blocked, got ${blocked.wait}`,
    );
    await db.query(`select clear_auth_throttle($1)`, [k]);
    const after = await one(
      `select hit_auth_throttle($1, 3, 900, 900) as wait`,
      [k],
    );
    assert(
      Number(after.wait) === 0,
      `after clear should pass, got ${after.wait}`,
    );
  },
);
await expect("auth_throttle is not readable by authenticated", async () => {
  await asRole("authenticated", admin.id);
  let denied = false;
  try {
    await db.query(`select 1 from auth_throttle limit 1`);
  } catch {
    denied = true;
  }
  assert(denied, "authenticated must not read auth_throttle");
  await asRole(null);
});

// ── monthly material submissions (0028–0031) ─────────────────────────────
console.log("\nMonthly material submissions");
await asRole(null);
const mt = {};
for (const row of (
  await db.query(
    `select code, id, inventory_item_id from submission_material_types`,
  )
).rows) {
  mt[row.code] = row;
}
await expect("0033 seeded 3 material types mapped to items", async () => {
  assert(mt.MS && mt.EB && mt.EC, "MS/EB/EC material types missing");
  assert(
    mt.MS.inventory_item_id &&
      mt.EB.inventory_item_id &&
      mt.EC.inventory_item_id,
    "material types not mapped to inventory items",
  );
});

const subLines = (ms, eb, ec) =>
  JSON.stringify([
    { material_type_id: mt.MS.id, quantity: ms },
    { material_type_id: mt.EB.id, quantity: eb },
    { material_type_id: mt.EC.id, quantity: ec },
  ]);

await asRole("authenticated", m1.id);
let submission;
await expectThrows(
  "submit requires a receiver (PIC)",
  () =>
    db.query(`select submit_material_submission($1::jsonb, null, null, null)`, [
      subLines(1, 0, 0),
    ]),
  "received your submission",
);
await expectThrows(
  "submit rejects a receiver who is not a Super Admin",
  () =>
    db.query(
      `select submit_material_submission($1::jsonb, null, null, $2::uuid)`,
      [subLines(1, 0, 0), memberId.m1],
    ),
  "cannot receive submissions",
);
await expect("member submits materials for the current month", async () => {
  submission = await one(
    `select * from submit_material_submission($1::jsonb, $2, null, $3::uuid)`,
    [subLines(400, 1000, 1000), "May haul", memberId.admin],
  );
  assert(submission.status === "PENDING", `status ${submission.status}`);
  assert(
    submission.received_by === memberId.admin,
    `received_by ${submission.received_by}`,
  );
  assert(
    submission.received_by_name === "Admin Boss",
    `received_by_name ${submission.received_by_name}`,
  );
  const lines = await db.query(
    `select name_snapshot, unit_snapshot, quantity from member_submission_lines
     where member_submission_id = $1 order by name_snapshot`,
    [submission.id],
  );
  assert(lines.rows.length === 3, `expected 3 lines, got ${lines.rows.length}`);
  const scrap = lines.rows.find((r) => r.name_snapshot === "Metal Scrap");
  assert(
    scrap && Number(scrap.quantity) === 400 && scrap.unit_snapshot === "UNIT", // 0051 moved Metal Scrap from kg to pcs
    "metal scrap line not snapshotted correctly",
  );
});
await expect("submit lazily created the month period", async () => {
  const r = await one(
    `select count(*)::int n from submission_periods
     where period_month = date_trunc('month', current_date)::date`,
  );
  assert(r.n === 1, `expected 1 period row, got ${r.n}`);
});
await expect("re-submitting overwrites the pending lines", async () => {
  const again = await one(
    `select * from submit_material_submission($1::jsonb, null, null, $2::uuid)`,
    [subLines(420, 1000, 1000), memberId.admin],
  );
  assert(again.id === submission.id, "resubmit created a second row");
  const scrap = await one(
    `select quantity from member_submission_lines
     where member_submission_id = $1 and material_type_id = $2`,
    [submission.id, mt.MS.id],
  );
  assert(Number(scrap.quantity) === 420, `expected 420, got ${scrap.quantity}`);
});
await expectThrows(
  "submit rejects an unknown material id",
  () =>
    db.query(
      `select submit_material_submission($1::jsonb, null, null, $2::uuid)`,
      [
        JSON.stringify([{ material_type_id: admin.id, quantity: 5 }]),
        memberId.admin,
      ],
    ),
  "not being collected",
);
await expect(
  "member can list Super Admins as submission receivers",
  async () => {
    const rows = (await db.query(`select * from list_submission_receivers()`))
      .rows;
    assert(rows.length === 1, `expected 1 receiver, got ${rows.length}`);
    assert(
      rows[0].id === memberId.admin && rows[0].display_name === "Admin Boss",
      "receiver list did not return the Super Admin",
    );
  },
);

await asRole("authenticated", m2.id);
await expect("member_two cannot see member_one's submission", async () => {
  const r = await one(`select count(*)::int n from member_submissions`);
  assert(r.n === 0, `expected 0 visible, got ${r.n}`);
});
await expectThrows(
  "member cannot confirm a submission",
  () =>
    db.query(`select confirm_member_submission($1, null, null)`, [
      submission.id,
    ]),
  "Super Admin",
);

const scrapItem = mt.MS.inventory_item_id;
const invQty = async (itemId) =>
  Number(
    (
      await one(
        `select coalesce(current_quantity,0) q from inventory where item_id=$1`,
        [itemId],
      )
    ).q,
  );

await asRole("authenticated", admin.id);
let scrapBefore;
await expect("admin confirms — stock posted for each material", async () => {
  scrapBefore = await invQty(scrapItem);
  const confirmed = await one(
    `select * from confirm_member_submission($1, null, $2, $3::uuid)`,
    [submission.id, "counted", memberId.admin],
  );
  assert(confirmed.status === "CONFIRMED", `status ${confirmed.status}`);
  assert(
    confirmed.received_by === memberId.admin &&
      confirmed.received_by_name === "Admin Boss",
    `receiver not carried onto confirm: ${confirmed.received_by_name}`,
  );
  assert(
    (await invQty(scrapItem)) === scrapBefore + 420,
    "metal scrap stock not posted",
  );
  const mv = await one(
    `select count(*)::int n from inventory_movements
     where reference_type = 'SUBMISSION' and reference_id = $1`,
    [submission.id],
  );
  assert(mv.n === 3, `expected 3 submission movements, got ${mv.n}`);
});
await expect("re-confirm with an adjustment posts only the delta", async () => {
  const before = await invQty(scrapItem);
  await db.query(`select confirm_member_submission($1, $2::jsonb, null)`, [
    submission.id,
    subLines(400, 1000, 1000),
  ]);
  assert(
    (await invQty(scrapItem)) === before - 20,
    `expected delta -20, stock went ${before} -> ${await invQty(scrapItem)}`,
  );
});
await expect("member cannot submit once the month is confirmed", async () => {
  await asRole("authenticated", m1.id);
  let blocked = false;
  try {
    await db.query(
      `select submit_material_submission($1::jsonb, null, null, $2::uuid)`,
      [subLines(1, 1, 1), memberId.admin],
    );
  } catch {
    blocked = true;
  }
  assert(blocked, "expected a confirmed month to block resubmission");
  await asRole("authenticated", admin.id);
});
await expect(
  "rejecting a confirmed submission reverses its stock",
  async () => {
    const before = await invQty(scrapItem);
    const rejected = await one(
      `select * from reject_member_submission($1, $2)`,
      [submission.id, "miscounted, resubmit"],
    );
    assert(rejected.status === "REJECTED", `status ${rejected.status}`);
    assert(
      (await invQty(scrapItem)) === before - 400,
      "rejected stock not reversed",
    );
  },
);
await expect("member can resubmit after a rejection", async () => {
  await asRole("authenticated", m1.id);
  const r = await one(
    `select * from submit_material_submission($1::jsonb, null, null, $2::uuid)`,
    [subLines(250, 0, 0), memberId.admin],
  );
  assert(r.status === "PENDING", `status ${r.status}`);
  await asRole("authenticated", admin.id);
});
await expect("admin sets monthly targets", async () => {
  const period = await one(
    `select * from set_submission_targets($1, $2::jsonb)`,
    [
      new Date().toISOString().slice(0, 7) + "-01",
      JSON.stringify([
        { material_type_id: mt.MS.id, target_quantity: 250 },
        { material_type_id: mt.EB.id, target_quantity: 1000 },
      ]),
    ],
  );
  const t = await one(
    `select target_quantity from submission_period_targets
     where period_id = $1 and material_type_id = $2`,
    [period.id, mt.MS.id],
  );
  assert(Number(t.target_quantity) === 250, `target ${t.target_quantity}`);
});
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot set targets",
  () =>
    db.query(`select set_submission_targets($1, '[]'::jsonb)`, [
      new Date().toISOString().slice(0, 7) + "-01",
    ]),
  "Super Admin",
);
await asRole("authenticated", admin.id);
await asRole(null);
await expect("super admins were notified of the submission", async () => {
  const r = await one(
    `select count(*)::int n from notifications
     where recipient_id = $1 and type = 'SUBMISSION_SUBMITTED'`,
    [memberId.admin],
  );
  assert(r.n >= 1, `expected >=1 admin notification, got ${r.n}`);
});
await expect("member was notified on confirm and reject", async () => {
  const r = await one(
    `select count(*)::int n from notifications
     where recipient_id = $1 and type in ('SUBMISSION_CONFIRMED','SUBMISSION_REJECTED')`,
    [memberId.m1],
  );
  assert(r.n === 2, `expected 2 member notifications, got ${r.n}`);
});
await asRole("authenticated", m1.id);
await expect("member cannot write member_submissions directly", async () => {
  let denied = false;
  try {
    await db.query(
      `insert into member_submissions (period_id, member_id) values (gen_random_uuid(), $1)`,
      [memberId.m1],
    );
  } catch {
    denied = true;
  }
  assert(denied, "member must not INSERT into member_submissions");
});
await asRole(null);

// ── submission order gate (0045) ────────────────────────────────────────
console.log("\nSubmission order gate");
await asRole(null);

// give member_one some history, then lock the gate to the previous month
await db.query(
  `update members
   set created_at = date_trunc('month', current_date) - interval '6 months'
   where id = $1`,
  [memberId.m1],
);
const gateStart = (
  await one(
    `select to_char(date_trunc('month', current_date) - interval '1 month', 'YYYY-MM-DD') d`,
  )
).d;
const beforeStart = (
  await one(
    `select to_char(date_trunc('month', current_date) - interval '3 months', 'YYYY-MM-DD') d`,
  )
).d;
const nextMonth = (
  await one(
    `select to_char(date_trunc('month', current_date) + interval '1 month', 'YYYY-MM-DD') d`,
  )
).d;
const gateOrder = JSON.stringify([{ item_id: item.id, quantity: 1 }]);

await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot flip the order gate",
  () => db.query(`select set_submission_gate(true, $1::date)`, [gateStart]),
  "Super Admin",
);

await asRole("authenticated", admin.id);
await expectThrows(
  "enabling the gate needs a start month",
  () => db.query(`select set_submission_gate(true, null)`),
  "start from",
);
await expectThrows(
  "the gate cannot start in the future",
  () => db.query(`select set_submission_gate(true, $1::date)`, [nextMonth]),
  "future",
);
await expect("admin enables the gate from last month", async () => {
  const s = await one(`select * from set_submission_gate(true, $1::date)`, [
    gateStart,
  ]);
  assert(s.submission_gate_enabled === true, "gate not enabled");
  const start = (
    await one(
      `select to_char(submission_obligation_start_month, 'YYYY-MM-DD') d
       from organization_settings where id = true`,
    )
  ).d;
  assert(start === gateStart, `start month ${start}`);
});

await asRole("authenticated", m1.id);
await expect("member_one owes exactly the previous month", async () => {
  const r = await db.query(
    `select to_char(my_submission_debt(), 'YYYY-MM-DD') as m`,
  );
  assert(r.rows.length === 1, `expected 1 owed month, got ${r.rows.length}`);
  assert(r.rows[0].m === gateStart, `owed ${r.rows[0].m}`);
});
await expectThrows(
  "create_order is blocked while a submission month is owed",
  () => db.query(`select create_order($1::jsonb, null)`, [gateOrder]),
  "monthly materials",
);
await expect(
  "my_owed_submissions lists the owed month as not filed",
  async () => {
    const r = await db.query(
      `select to_char(period_month, 'YYYY-MM-DD') m, status from my_owed_submissions()`,
    );
    assert(r.rows.length === 1, `expected 1 owed month, got ${r.rows.length}`);
    assert(r.rows[0].m === gateStart, `owed ${r.rows[0].m}`);
    assert(r.rows[0].status === null, `status ${r.rows[0].status}`);
  },
);
// 0084: the current month waits until every owed month is handed in.
const currentMonthSubmit = () =>
  db.query(
    `select * from submit_material_submission($1::jsonb, null, null, $2::uuid)`,
    [subLines(250, 0, 0), memberId.admin],
  );
await expectThrows(
  "current month is refused while an owed month is not handed in",
  currentMonthSubmit,
  "Hand in your .+ submission first",
);
// 0085: the dashboard points at the owed month instead of the current one.
const dashboardGate = async () => {
  const r = await one(`select member_dashboard() as d`);
  const d = typeof r.d === "string" ? JSON.parse(r.d) : r.d;
  return { waitingOn: d.submissionWaitingOn, debt: d.submissionDebt };
};
await expect("dashboard waits on the unfiled owed month", async () => {
  const g = await dashboardGate();
  assert(g.waitingOn === gateStart, `waitingOn ${g.waitingOn}`);
  assert(
    g.debt.length === 1 && g.debt[0] === gateStart,
    `submissionDebt ${JSON.stringify(g.debt)}`,
  );
});

let lateSub;
await expect("member hands in the owed month (stays PENDING)", async () => {
  lateSub = await one(
    `select * from submit_material_submission($1::jsonb, $2, $3::date, $4::uuid)`,
    [subLines(10, 0, 0), "late", gateStart, memberId.admin],
  );
  assert(lateSub.status === "PENDING", `status ${lateSub.status}`);
});
await expectThrows(
  "still blocked — the owed month is only PENDING",
  () => db.query(`select create_order($1::jsonb, null)`, [gateOrder]),
  "monthly materials",
);
await expect("current month opens once the owed month is PENDING", async () => {
  const r = (await currentMonthSubmit()).rows[0];
  assert(r.status === "PENDING", `status ${r.status}`);
  const o = await one(`select status from my_owed_submissions()`);
  assert(o.status === "PENDING", `owed status ${o.status}`);
});
await expect(
  "dashboard stops waiting once the owed month is PENDING",
  async () => {
    const g = await dashboardGate();
    assert(g.waitingOn === null, `waitingOn ${g.waitingOn}`);
    assert(g.debt.length === 1, "a PENDING month is still debt for ordering");
  },
);

await asRole("authenticated", admin.id);
await expect("admin rejects the owed month", async () => {
  const r = await one(`select * from reject_member_submission($1, $2)`, [
    lateSub.id,
    "recount",
  ]);
  assert(r.status === "REJECTED", `status ${r.status}`);
});
await asRole("authenticated", m1.id);
await expectThrows(
  "a REJECTED owed month blocks the current month again",
  currentMonthSubmit,
  "Hand in your .+ submission first",
);
await expect("dashboard waits again on the REJECTED month", async () => {
  const g = await dashboardGate();
  assert(g.waitingOn === gateStart, `waitingOn ${g.waitingOn}`);
});
await expect("member resubmits the owed month", async () => {
  const r = await one(
    `select * from submit_material_submission($1::jsonb, $2, $3::date, $4::uuid)`,
    [subLines(10, 0, 0), "recounted", gateStart, memberId.admin],
  );
  assert(r.id === lateSub.id, "resubmit created a second row");
  assert(r.status === "PENDING", `status ${r.status}`);
});
await expectThrows(
  "cannot hand in for a month before the start month",
  () =>
    db.query(
      `select submit_material_submission($1::jsonb, null, $2::date, $3::uuid)`,
      [subLines(1, 0, 0), beforeStart, memberId.admin],
    ),
  "nothing outstanding",
);
await expectThrows(
  "cannot hand in for a future month",
  () =>
    db.query(
      `select submit_material_submission($1::jsonb, null, $2::date, $3::uuid)`,
      [subLines(1, 0, 0), nextMonth, memberId.admin],
    ),
  "has not started",
);

await asRole("authenticated", admin.id);
await expect("confirming the owed month clears the debt", async () => {
  await db.query(`select confirm_member_submission($1, null, null)`, [
    lateSub.id,
  ]);
  await asRole("authenticated", m1.id);
  const r = await db.query(`select my_submission_debt() as m`);
  assert(r.rows.length === 0, `expected 0 owed months, got ${r.rows.length}`);
});
await asRole("authenticated", m1.id);
await expectThrows("a member cannot fill in a submission for someone", () =>
  db.query(
    `select submit_submission_for_member($1, $2::jsonb, $3::date, $4::uuid)`,
    [memberId.m1, subLines(1, 0, 0), beforeStart, memberId.admin],
  ),
);
await asRole("authenticated", admin.id);
await expect(
  "Super Admin fills in any past month, confirmed at once",
  async () => {
    const r = await one(
      `select * from submit_submission_for_member($1, $2::jsonb, $3::date, $4::uuid)`,
      [memberId.m1, subLines(3, 0, 0), beforeStart, memberId.admin],
    );
    assert(r.status === "CONFIRMED", `status ${r.status}`);
    const moves = await db.query(
      `select quantity from inventory_movements where reference_id = $1`,
      [r.id],
    );
    assert(
      moves.rows.length === 1 && Number(moves.rows[0].quantity) === 3,
      "stock was not posted once",
    );
  },
);
await expectThrows(
  "cannot fill in over an existing submission",
  () =>
    db.query(
      `select submit_submission_for_member($1, $2::jsonb, $3::date, $4::uuid)`,
      [memberId.m1, subLines(1, 0, 0), beforeStart, memberId.admin],
    ),
  "already has a submission",
);
await expectThrows(
  "cannot fill in a future month",
  () =>
    db.query(
      `select submit_submission_for_member($1, $2::jsonb, $3::date, $4::uuid)`,
      [memberId.m1, subLines(1, 0, 0), nextMonth, memberId.admin],
    ),
  "has not started",
);
await asRole("authenticated", m1.id);
await expect("ordering works once every owed month is confirmed", async () => {
  const o = await one(`select * from create_order($1::jsonb, null)`, [
    gateOrder,
  ]);
  assert(o.id, "order was not created");
});

await asRole("authenticated", admin.id);
await expect("admin can switch the gate back off", async () => {
  const s = await one(`select * from set_submission_gate(false, null)`);
  assert(s.submission_gate_enabled === false, "gate still on");
});

// ── member_dashboard() single-round-trip RPC (0050) ────────────────────────
console.log("\nMember dashboard RPC");
await asRole("authenticated", m1.id);
const asObj = (v) => (typeof v === "string" ? JSON.parse(v) : v);
await expect(
  "member_dashboard() returns the whole payload in one call",
  async () => {
    const r = await one(`select member_dashboard() as d`);
    const d = asObj(r.d);
    assert(typeof d.open === "number" && d.open >= 1, `open ${d.open}`);
    assert(
      typeof d.completed === "number" && d.completed >= 1,
      `completed ${d.completed}`,
    );
    assert(typeof d.completed7d === "number", `completed7d ${d.completed7d}`);
    assert(typeof d.unread === "number", `unread ${d.unread}`);
    // Phase 19: the money tile is consignment debt, not production payout.
    // No draws exist in the fixture, so every total is zero but present.
    assert(
      Number(d.distribution.openAmount) === 0 &&
        Number(d.distribution.openDraws) === 0,
      `distribution ${JSON.stringify(d.distribution)}`,
    );
    assert(
      typeof d.submissionState === "string",
      `submissionState ${d.submissionState}`,
    );
    assert(
      /^\d{4}-\d{2}-01$/.test(d.periodMonth),
      `periodMonth ${d.periodMonth}`,
    );
    assert(
      Array.isArray(d.recentOrders) && d.recentOrders.length >= 1,
      `recentOrders ${JSON.stringify(d.recentOrders)?.slice(0, 80)}`,
    );
    assert(Array.isArray(d.activeOrders), "activeOrders not an array");
    assert(
      Array.isArray(d.recentNotifications),
      "recentNotifications not an array",
    );
    assert(Array.isArray(d.submissionDebt), "submissionDebt not an array");
    assert(
      "submissionWaitingOn" in d && d.submissionWaitingOn === null,
      `submissionWaitingOn ${d.submissionWaitingOn} with the gate off`,
    );
    // order rows come through as full records
    assert(
      d.recentOrders[0].order_number?.startsWith("CC-"),
      "order row not a full record",
    );
  },
);
await asRole("authenticated", m2.id);
await expect("member_dashboard() is scoped to the caller", async () => {
  const d = asObj((await one(`select member_dashboard() as d`)).d);
  // m2 never completed an order, and has no draws of its own.
  assert(d.completed === 0, `m2 completed ${d.completed}`);
  assert(
    Number(d.distribution.openAmount) === 0,
    `m2 owes ${d.distribution.openAmount}`,
  );
});
await asRole("authenticated", inactive.id);
await expectThrows(
  "member_dashboard() rejects a non-active member",
  () => db.query(`select member_dashboard()`),
  "active members",
);
await asRole(null);

// ── admin_dashboard() single-round-trip RPC (0056) ─────────────────────────
console.log("\nAdmin dashboard RPC");
const utcMidnightDaysAgo = (n) => {
  const d = new Date();
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - n),
  );
};
const isLow = (qty, threshold) =>
  qty <= 0 || (threshold > 0 && qty <= threshold);

// Regression fixture: the old "Low stock" card listed the first five items by
// name whatever their stock. A well-stocked item that sorts first must not show.
const stockedItem = await one(
  `insert into items (name, category, unit, price, low_stock_threshold)
   values ('AAA Well Stocked','AMMO','ROUND',1,5) returning id`,
);
await asRole("authenticated", admin.id);
await db.query(`select record_inventory_movement($1,'IN',100,'fixture')`, [
  stockedItem.id,
]);

let adminDash;
await expect("admin_dashboard() returns the whole payload", async () => {
  adminDash = asObj((await one(`select admin_dashboard() as d`)).d);
  for (const key of [
    "kpis",
    "attention",
    "orderTrend",
    "recentActivity",
    "lowStockItems",
    "recentOrders",
  ]) {
    assert(key in adminDash, `missing ${key}`);
  }
});

await asRole(null);
await expect("admin_dashboard() KPIs match ground truth", async () => {
  const k = adminDash.kpis;
  const periodStart = utcMidnightDaysAgo(7).toISOString();
  const prevStart = utcMidnightDaysAgo(14).toISOString();
  const truth = await one(
    `select
       (select count(*)::int from members where status = 'ACTIVE') active,
       (select count(*)::int from members
          where status = 'ACTIVE' and created_at >= $1) new_active,
       (select count(*)::int from orders where created_at >= $1) orders7d,
       (select count(*)::int from orders
          where created_at >= $2 and created_at < $1) prev7d,
       (select count(*)::int from orders where status = 'COMPLETED') completed,
       (select count(*)::int from orders where completed_at >= $1) completed7d,
       (select balance from cash_account) cash,
       (select coalesce(sum(case when direction = 'IN' then amount else -amount end), 0)
          from cash_entries where occurred_at >= $1) cash_net`,
    [periodStart, prevStart],
  );
  const stock = await db.query(
    `select i.id, i.name, i.low_stock_threshold t,
            coalesce(inv.current_quantity, 0) q
     from items i left join inventory inv on inv.item_id = i.id
     where i.archived_at is null`,
  );
  const lowCount = stock.rows.filter((r) => isLow(r.q, r.t)).length;
  const pairs = [
    ["activeMembers", truth.active],
    ["newActiveMembers7d", truth.new_active],
    ["orders7d", truth.orders7d],
    ["ordersPrev7d", truth.prev7d],
    ["completedOrders", truth.completed],
    ["completedOrders7d", truth.completed7d],
    ["lowStock", lowCount],
    ["companyCash", Number(truth.cash)],
    ["cashNet7d", Number(truth.cash_net)],
  ];
  for (const [key, expected] of pairs) {
    assert(Number(k[key]) === expected, `${key}: ${k[key]} != ${expected}`);
  }
});

await expect(
  "admin_dashboard() attention counts match ground truth",
  async () => {
    const a = adminDash.attention;
    const t = await one(
      `select
       (select count(*)::int from orders
          where payment_status = 'PAYMENT_SUBMITTED') verify,
       (select count(*)::int from orders where status = 'PENDING') process,
       (select count(*)::int from orders where status = 'PROCESSING'
          and payment_status = 'PAID'
          and distribution_status = 'NOT_DISTRIBUTED') distribute,
       (select count(*)::int from production_assignments
          where status = 'UNPAID') prod,
       (select count(*)::int from distributions where status = 'OPEN') draws,
       (select coalesce(sum(amount_owed), 0) from distributions
          where status = 'OPEN') owed,
       (select count(*)::int from member_submissions where status = 'PENDING') subs,
       greatest(0,
         (select count(*)::int from members where status = 'ACTIVE')
         - (select count(*)::int from member_submissions ms
              join submission_periods sp on sp.id = ms.period_id
              where sp.period_month = date_trunc('month', (now() at time zone 'utc'))::date
                and ms.status = 'CONFIRMED')) missing`,
    );
    const pairs = [
      ["paymentsToVerify", t.verify],
      ["toProcess", t.process],
      ["toDistribute", t.distribute],
      ["productionUnpaid", t.prod],
      ["openDraws", t.draws],
      ["outstandingDebt", Number(t.owed)],
      ["submissionsToReview", t.subs],
      ["membersNotSubmitted", t.missing],
    ];
    for (const [key, expected] of pairs) {
      assert(Number(a[key]) === expected, `${key}: ${a[key]} != ${expected}`);
    }
  },
);

await expect("admin_dashboard() trend is 90 contiguous UTC days", async () => {
  const trend = adminDash.orderTrend;
  assert(trend.length === 90, `length ${trend.length}`);
  const iso = (d) => d.toISOString().slice(0, 10);
  assert(
    trend[0].date === iso(utcMidnightDaysAgo(89)),
    `first ${trend[0].date}`,
  );
  assert(
    trend[89].date === iso(utcMidnightDaysAgo(0)),
    `last ${trend[89].date}`,
  );
  for (let i = 1; i < trend.length; i++) {
    assert(trend[i - 1].date < trend[i].date, `unsorted at ${i}`);
  }
  const sum = trend.reduce((s, p) => s + Number(p.count), 0);
  const expected = await one(
    `select count(*)::int n from orders where created_at >= $1`,
    [utcMidnightDaysAgo(89).toISOString()],
  );
  assert(sum === expected.n, `trend total ${sum} != ${expected.n}`);
});

await expect(
  "admin_dashboard() low-stock list holds only low items",
  async () => {
    const items = adminDash.lowStockItems;
    assert(items.length <= 5, `length ${items.length}`);
    assert(
      !items.some((i) => i.id === stockedItem.id),
      "well-stocked item listed as low",
    );
    for (const i of items) {
      assert(
        isLow(Number(i.current_quantity), Number(i.low_stock_threshold)),
        `${i.name} is not low (${i.current_quantity}/${i.low_stock_threshold})`,
      );
    }
    const names = items.map((i) => i.name);
    assert(
      names.join("|") === [...names].sort().join("|"),
      `not name-ordered: ${names}`,
    );
  },
);

await expect(
  "admin_dashboard() row lists are narrow and newest first",
  async () => {
    const { recentActivity, recentOrders } = adminDash;
    const activityTotal = await one(
      `select count(*)::int n from activity_logs`,
    );
    assert(
      recentActivity.length === Math.min(8, activityTotal.n),
      `activity length ${recentActivity.length}`,
    );
    assert(
      Object.keys(recentActivity[0]).sort().join() ===
        "created_at,id,summary,verb",
      `activity keys ${Object.keys(recentActivity[0])}`,
    );
    const orderTotal = await one(`select count(*)::int n from orders`);
    assert(
      recentOrders.length === Math.min(6, orderTotal.n),
      `orders length ${recentOrders.length}`,
    );
    assert(
      Object.keys(recentOrders[0]).sort().join() ===
        "created_at,id,member_name,order_number,paid_to_name,status,total",
      `order keys ${Object.keys(recentOrders[0])}`,
    );
    for (const list of [recentActivity, recentOrders]) {
      for (let i = 1; i < list.length; i++) {
        assert(
          new Date(list[i - 1].created_at) >= new Date(list[i].created_at),
          "not newest first",
        );
      }
    }
    assert(
      recentOrders.every(
        (o) => typeof o.member_name === "string" && o.member_name,
      ),
      "member_name missing",
    );
  },
);

await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot call admin_dashboard()",
  () => db.query(`select admin_dashboard()`),
  "Super Admin",
);
await asRole("authenticated", inactive.id);
await expectThrows(
  "inactive member cannot call admin_dashboard()",
  () => db.query(`select admin_dashboard()`),
  "Super Admin",
);
await asRole("anon", null);
await expectThrows(
  "anon cannot execute admin_dashboard()",
  () => db.query(`select admin_dashboard()`),
  "permission denied",
);
await asRole(null);

// ── SQL-side aggregation RPCs (0057) ───────────────────────────────────────
console.log("\nAggregate read RPCs");
await asRole("authenticated", admin.id);
await expect("cash_summary() matches the ledger", async () => {
  const s = asObj((await one(`select cash_summary() s`)).s);
  await asRole(null);
  const t = await one(
    `select coalesce(sum(amount) filter (where direction = 'IN'), 0) i,
            coalesce(sum(amount) filter (where direction = 'OUT'), 0) o,
            count(*)::int n
     from cash_entries`,
  );
  await asRole("authenticated", admin.id);
  assert(Number(s.incomeTotal) === Number(t.i), `income ${s.incomeTotal}`);
  assert(Number(s.expenseTotal) === Number(t.o), `expense ${s.expenseTotal}`);
  assert(
    Number(s.net) === Math.round((Number(t.i) - Number(t.o)) * 100) / 100,
    `net ${s.net}`,
  );
  assert(s.entryCount === t.n && t.n > 0, `count ${s.entryCount} / ${t.n}`);
});
await expect("cash_summary() honours the [from, to) window", async () => {
  const future = asObj(
    (await one(`select cash_summary(now() + interval '1 day', null) s`)).s,
  );
  assert(future.entryCount === 0 && Number(future.net) === 0, "future window");
  const past = asObj(
    (await one(`select cash_summary(null, '2000-01-01'::timestamptz) s`)).s,
  );
  assert(past.entryCount === 0, "past window");
});
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot call cash_summary()",
  () => db.query(`select cash_summary()`),
  "Super Admin",
);

await expect("my_earnings_summary() is the caller's own totals", async () => {
  const e = asObj((await one(`select my_earnings_summary() e`)).e);
  assert(Number(e.paidAmount) === 500, `m1 paid ${e.paidAmount}`);
  await asRole(null);
  const t = await one(
    `select count(*) filter (where status = 'PENDING')::int pc,
            coalesce(sum(payout_amount) filter (where status = 'PENDING'), 0) pa
     from production_logs where member_id = $1`,
    [memberId.m1],
  );
  await asRole("authenticated", m1.id);
  assert(e.pendingCount === t.pc, `pendingCount ${e.pendingCount}`);
  assert(
    Number(e.pendingAmount) === Number(t.pa),
    `pending ${e.pendingAmount}`,
  );
});
await asRole("authenticated", admin.id);
await expect(
  "my_earnings_summary() does not leak the org to a Super Admin",
  async () => {
    const e = asObj((await one(`select my_earnings_summary() e`)).e);
    await asRole(null);
    const own = await one(
      `select coalesce(sum(payout_amount) filter (where status = 'APPROVED'
                and payroll_run_id is not null), 0) paid
       from production_logs where member_id = $1`,
      [memberId.admin],
    );
    await asRole("authenticated", admin.id);
    assert(
      Number(e.paidAmount) === Number(own.paid),
      `admin paid ${e.paidAmount} != own ${own.paid}`,
    );
  },
);

await asRole("authenticated", m1.id);
await expect("my_payslips() returns only the caller's lines", async () => {
  const lines = asObj((await one(`select my_payslips() p`)).p);
  assert(lines.length >= 1, "m1 has no payslips");
  assert(
    lines.every((l) => l.member_id === memberId.m1),
    "foreign payslip line",
  );
  assert(
    typeof lines[0].run_number === "string" &&
      typeof lines[0].run_status === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(lines[0].period_start),
    `run header missing ${JSON.stringify(lines[0])}`,
  );
});
await asRole("authenticated", admin.id);
await expect("my_payslips() is caller-scoped for a Super Admin", async () => {
  const lines = asObj((await one(`select my_payslips() p`)).p);
  assert(
    lines.every((l) => l.member_id === memberId.admin),
    "admin saw another member's payslip",
  );
});
await asRole("authenticated", inactive.id);
await expectThrows(
  "my_payslips() rejects a non-active member",
  () => db.query(`select my_payslips()`),
  "active members",
);
await expectThrows(
  "my_earnings_summary() rejects a non-active member",
  () => db.query(`select my_earnings_summary()`),
  "active members",
);

await asRole("authenticated", admin.id);
await expect("member_order_counts() matches per-member counts", async () => {
  const res = await db.query(
    `select * from member_order_counts(array[$1, $2, $3]::uuid[])`,
    [memberId.m1, memberId.m2, memberId.admin],
  );
  await asRole(null);
  const truth = await db.query(
    `select member_id, count(*)::int n from orders
     where member_id = any (array[$1, $2, $3]::uuid[]) group by member_id`,
    [memberId.m1, memberId.m2, memberId.admin],
  );
  await asRole("authenticated", admin.id);
  const got = new Map(res.rows.map((r) => [r.member_id, r.order_count]));
  assert(got.size === truth.rows.length, `rows ${got.size}`);
  for (const r of truth.rows) {
    assert(got.get(r.member_id) === r.n, `count for ${r.member_id}`);
  }
});
await asRole("authenticated", m1.id);
await expectThrows(
  "member cannot call member_order_counts()",
  () => db.query(`select * from member_order_counts(array[]::uuid[])`),
  "Super Admin",
);
await asRole(null);

// ── indexes (0058) + re-applying 0056–0058 ─────────────────────────────────
// -- distribution draws + production assignments (Phase 19) ----------------
console.log("\nDistribution & production assignments");
await asRole("authenticated", admin.id);

let meth;
await expect("admin creates a drawable stash item", async () => {
  meth = await one(
    `select * from create_item($1,'PRODUCT','UNIT',$2,null,null,0,true,false,null,'RAW_MATERIAL')`,
    ["Blue Meth", 0],
  );
  assert(meth.stock_type === "RAW_MATERIAL", `stock_type ${meth.stock_type}`);
});
await asRole(null);
await db.query(
  `update inventory set current_quantity = 1000 where item_id = $1`,
  [meth.id],
);

await asRole("authenticated", admin.id);
await expectThrows(
  "a non-PRODUCT item cannot carry a company cut (0070)",
  // 9mm Rounds is AMMO — eligibility is by category, not stock type.
  () => db.query(`select set_distribution_rate($1, 450)`, [item.id]),
  "Product",
);
await expect("stock type does not gate a cut — PRODUCT is enough", async () => {
  // Processed Weed is PRODUCT + CATALOGUE: orderable from the shop and still
  // drawable. The order-vs-draw separation was deliberately given up (0069).
  const r = await one(`select * from set_distribution_rate($1, 450)`, [
    weed.id,
  ]);
  assert(Number(r.unit_rate) === 450, `unit_rate ${r.unit_rate}`);
  await db.query(`select remove_distribution_rate($1)`, [weed.id]);
});
await expect("admin sets a company cut per item", async () => {
  const r = await one(`select * from set_distribution_rate($1, $2)`, [
    meth.id,
    450,
  ]);
  assert(Number(r.unit_rate) === 450, `unit_rate ${r.unit_rate}`);
});
await expect("a second item can carry its own cut", async () => {
  const bud = await one(
    `select * from create_item($1,'PRODUCT','GRAM',0,null,null,0,true,false,null,'RAW_MATERIAL')`,
    ["Street Weed"],
  );
  const br = await one(`select * from set_distribution_rate($1, $2)`, [
    bud.id,
    300,
  ]);
  assert(Number(br.unit_rate) === 300, `unit_rate ${br.unit_rate}`);
  const n = await one(`select count(*)::int n from distribution_rates`);
  assert(n.n === 2, `expected 2 rates, got ${n.n}`);
});

await expectThrows(
  "a draw is refused when the stash is short",
  () =>
    db.query(`select issue_distribution($1, $2, 5000)`, [memberId.m1, meth.id]),
  "in stock",
);
await expect("a refused draw writes nothing at all", async () => {
  const inv = await one(
    `select current_quantity q from inventory where item_id = $1`,
    [meth.id],
  );
  assert(Number(inv.q) === 1000, `stock moved to ${inv.q}`);
  const d = await one(`select count(*)::int n from distributions`);
  assert(d.n === 0, `${d.n} distribution row(s) written`);
});

let draw;
await expect("a draw computes what is owed and moves the stash", async () => {
  draw = await one(`select * from issue_distribution($1, $2, 1000, $3)`, [
    memberId.m1,
    meth.id,
    "Night run",
  ]);
  // Server-side: 1000 x 450. The browser never sends the rate or the total.
  assert(Number(draw.amount_owed) === 450000, `owed ${draw.amount_owed}`);
  assert(
    Number(draw.unit_rate_snapshot) === 450,
    `rate ${draw.unit_rate_snapshot}`,
  );
  assert(draw.status === "OPEN", `status ${draw.status}`);
  assert(
    draw.draw_number?.startsWith("DR-"),
    `draw_number ${draw.draw_number}`,
  );

  const inv = await one(
    `select current_quantity q from inventory where item_id = $1`,
    [meth.id],
  );
  assert(Number(inv.q) === 0, `stock left at ${inv.q}`);

  const mv = await one(
    `select quantity, movement_type::text t from inventory_movements
     where reference_id = $1 and reference_type = 'DISTRIBUTION'`,
    [draw.id],
  );
  assert(Number(mv.quantity) === -1000, `movement ${mv.quantity}`);
  assert(mv.t === "DISTRIBUTION", `movement type ${mv.t}`);
});

await expect("changing the cut never rewrites an existing debt", async () => {
  await db.query(`select set_distribution_rate($1, 900)`, [meth.id]);
  const d = await one(
    `select amount_owed, unit_rate_snapshot r from distributions where id = $1`,
    [draw.id],
  );
  assert(Number(d.amount_owed) === 450000, `owed drifted to ${d.amount_owed}`);
  assert(Number(d.r) === 450, `snapshot drifted to ${d.r}`);
  await db.query(`select set_distribution_rate($1, 450)`, [meth.id]);
});

await asRole("authenticated", m1.id);
await expectThrows(
  "a member cannot settle their own debt",
  () => db.query(`select settle_distribution($1)`, [draw.id]),
  "Super Admin",
);
await expect("a member sees their own draw", async () => {
  const r = await one(`select count(*)::int n from distributions`);
  assert(r.n === 1, `m1 sees ${r.n} draw(s)`);
});
await expect("my_distribution_summary() is the caller's own debt", async () => {
  const d = asObj((await one(`select my_distribution_summary() d`)).d);
  assert(Number(d.openAmount) === 450000, `openAmount ${d.openAmount}`);
  assert(Number(d.openDraws) === 1, `openDraws ${d.openDraws}`);
});
await asRole("authenticated", m2.id);
await expect("a member never sees someone else's draw", async () => {
  const r = await one(`select count(*)::int n from distributions`);
  assert(r.n === 0, `m2 sees ${r.n} draw(s)`);
});
await expect("a member cannot read the company cut table", async () => {
  const r = await one(`select count(*)::int n from distribution_rates`);
  assert(r.n === 0, `m2 sees ${r.n} rate row(s)`);
});

await asRole("authenticated", admin.id);
await expect("admin settles the draw", async () => {
  const r = await one(`select * from settle_distribution($1, $2)`, [
    draw.id,
    "Paid in full",
  ]);
  assert(r.status === "SETTLED", `status ${r.status}`);
  assert(r.settled_at !== null, "settled_at not stamped");
});
await expect("distribution_summary() totals the whole org", async () => {
  const d = asObj((await one(`select distribution_summary() d`)).d);
  assert(Number(d.settledAmount) === 450000, `settled ${d.settledAmount}`);
  assert(Number(d.settledDraws) === 1, `settledDraws ${d.settledDraws}`);
  assert(Number(d.openAmount) === 0, `open ${d.openAmount}`);
});
await expectThrows(
  "a settled draw cannot be settled twice",
  () => db.query(`select settle_distribution($1)`, [draw.id]),
  "already settled",
);
await expectThrows(
  "reversing a draw requires a reason",
  () => db.query(`select reverse_distribution($1, '  ')`, [draw.id]),
  "reason",
);
await expect("reversing a draw returns the stock", async () => {
  const r = await one(`select * from reverse_distribution($1, $2)`, [
    draw.id,
    "Wrong quantity",
  ]);
  assert(r.status === "REVERSED", `status ${r.status}`);
  const inv = await one(
    `select current_quantity q from inventory where item_id = $1`,
    [meth.id],
  );
  assert(Number(inv.q) === 1000, `stock back at ${inv.q}`);
});
await expectThrows(
  "a reversed draw cannot be reversed again",
  () => db.query(`select reverse_distribution($1, 'again')`, [draw.id]),
  "already reversed",
);

// -- production assignments ------------------------------------------------
let assignment;
await expect("admin assigns a job to a crew", async () => {
  assignment = await one(
    `select * from create_production_assignment($1::uuid[], $2, 250, $3)`,
    [[memberId.m1, memberId.m2], weed.id, "West lab"],
  );
  assert(assignment.status === "UNPAID", `status ${assignment.status}`);
  assert(
    assignment.item_name_snapshot === "Processed Weed",
    `snapshot ${assignment.item_name_snapshot}`,
  );
  const jobs = await one(`select count(*)::int n from production_assignments`);
  assert(jobs.n === 1, `expected 1 job, got ${jobs.n}`);
  const crew = await one(
    `select count(*)::int n from production_assignment_members
     where assignment_id = $1`,
    [assignment.id],
  );
  assert(crew.n === 2, `expected 2 crew lines, got ${crew.n}`);
});
await expect("a repeated member is listed once", async () => {
  const job = await one(
    `select * from create_production_assignment($1::uuid[], $2, 15)`,
    [[memberId.m1, memberId.m1], weed.id],
  );
  const crew = await one(
    `select count(*)::int n from production_assignment_members
     where assignment_id = $1`,
    [job.id],
  );
  assert(crew.n === 1, `expected 1 crew line, got ${crew.n}`);
});
await expect("an empty crew is refused and writes no job", async () => {
  const before = await one(
    `select count(*)::int n from production_assignments`,
  );
  const err = await callRolledBack(
    `select create_production_assignment($1::uuid[], $2, 5)`,
    [[], weed.id],
  );
  assert(err !== null, "an empty crew was accepted");
  const after = await one(`select count(*)::int n from production_assignments`);
  assert(before.n === after.n, `jobs changed ${before.n} -> ${after.n}`);
});
await expect("one bad member rolls back the whole job", async () => {
  const before = await one(
    `select count(*)::int n from production_assignments`,
  );
  const err = await callRolledBack(
    `select create_production_assignment($1::uuid[], $2, 5)`,
    [[memberId.m1, "00000000-0000-0000-0000-000000000000"], weed.id],
  );
  assert(err !== null, "an unknown member was accepted");
  const after = await one(`select count(*)::int n from production_assignments`);
  assert(before.n === after.n, `jobs changed ${before.n} -> ${after.n}`);
});

// -- per-person paid flags + the job-level rollup --------------------------
let m1Line;
await expect("paying one member does not pay the crew", async () => {
  m1Line = await one(
    `select * from production_assignment_members
     where assignment_id = $1 and member_id = $2`,
    [assignment.id, memberId.m1],
  );
  const r = await one(`select * from set_assignment_member_paid($1, true)`, [
    m1Line.id,
  ]);
  assert(r.status === "PAID" && r.paid_at !== null, `line status ${r.status}`);

  const other = await one(
    `select status from production_assignment_members
     where assignment_id = $1 and member_id = $2`,
    [assignment.id, memberId.m2],
  );
  assert(other.status === "UNPAID", `crewmate status ${other.status}`);

  // Rollup: still UNPAID while anyone on the job is unpaid.
  const job = await one(
    `select status from production_assignments where id = $1`,
    [assignment.id],
  );
  assert(job.status === "UNPAID", `job rolled up to ${job.status}`);
});
await expect("the job rolls up to PAID once everyone is paid", async () => {
  const m2Line = await one(
    `select * from production_assignment_members
     where assignment_id = $1 and member_id = $2`,
    [assignment.id, memberId.m2],
  );
  await db.query(`select set_assignment_member_paid($1, true)`, [m2Line.id]);
  const job = await one(
    `select status from production_assignments where id = $1`,
    [assignment.id],
  );
  assert(job.status === "PAID", `job status ${job.status}`);
});
await expect("un-paying one member rolls the job back to UNPAID", async () => {
  await db.query(`select set_assignment_member_paid($1, false)`, [m1Line.id]);
  const job = await one(
    `select status from production_assignments where id = $1`,
    [assignment.id],
  );
  assert(job.status === "UNPAID", `job status ${job.status}`);
});
await expect("marking the whole crew paid flips every line", async () => {
  await db.query(`select set_production_assignment_paid($1, true)`, [
    assignment.id,
  ]);
  const r = await one(
    `select count(*)::int n from production_assignment_members
     where assignment_id = $1 and status <> 'PAID'`,
    [assignment.id],
  );
  assert(r.n === 0, `${r.n} line(s) left unpaid`);
});
await expect("marking paid posts nothing to company cash", async () => {
  const before = await one(`select balance b from cash_account limit 1`);
  await db.query(`select set_production_assignment_paid($1, false)`, [
    assignment.id,
  ]);
  await db.query(`select set_production_assignment_paid($1, true)`, [
    assignment.id,
  ]);
  const after = await one(`select balance b from cash_account limit 1`);
  assert(
    Number(before.b) === Number(after.b),
    `cash moved ${before.b} -> ${after.b}`,
  );
});
// -- eligibility, enforced in the RPC and not only in the picker (0074) ----
await expect("a non-PRODUCT item cannot be assigned (0074)", async () => {
  // `item` is 9mm Rounds — AMMO. getAssignableProducts never offers it; a
  // direct RPC call now agrees.
  const before = await one(
    `select count(*)::int n from production_assignments`,
  );
  const err = await callRolledBack(
    `select create_production_assignment($1::uuid[], $2, 5)`,
    [[memberId.m1], item.id],
  );
  assert(err !== null, "an AMMO item was assigned");
  assert(/Product item/i.test(err.message), `wrong refusal: ${err.message}`);
  const after = await one(`select count(*)::int n from production_assignments`);
  assert(before.n === after.n, `jobs changed ${before.n} -> ${after.n}`);
});
await expect(
  "stock type does not gate an assignment — PRODUCT is enough",
  async () => {
    // meth is PRODUCT + RAW_MATERIAL. Category is the only rule (same as 0070).
    const a = await one(
      `select * from create_production_assignment($1::uuid[], $2, 3)`,
      [[memberId.m1], meth.id],
    );
    assert(a.item_id === meth.id, "a stash PRODUCT was refused");
    await db.query(`select cancel_production_assignment($1, 'test cleanup')`, [
      a.id,
    ]);
  },
);
await expect("an archived item cannot be assigned", async () => {
  const doomed = await one(
    `select * from create_item($1,'PRODUCT','UNIT',0,null,null,0,false,true,null,'RAW_MATERIAL')`,
    ["Shelved Product"],
  );
  await db.query(`select archive_item($1)`, [doomed.id]);
  const err = await callRolledBack(
    `select create_production_assignment($1::uuid[], $2, 5)`,
    [[memberId.m1], doomed.id],
  );
  assert(err !== null, "an archived item was assigned");
  assert(/archived/i.test(err.message), `wrong refusal: ${err.message}`);
});
await asRole("authenticated", m1.id);
await expectThrows(
  "a member cannot create an assignment",
  () =>
    db.query(`select create_production_assignment($1::uuid[], $2, 5)`, [
      [memberId.m1],
      weed.id,
    ]),
  "Super Admin",
);
await asRole("authenticated", admin.id);

// -- a repeated same-state request is a no-op (0074) -----------------------
await expect("re-paying an already-paid line rewrites nothing", async () => {
  const line = await one(
    `select * from production_assignment_members
     where assignment_id = $1 and member_id = $2`,
    [assignment.id, memberId.m1],
  );
  await db.query(`select set_assignment_member_paid($1, true)`, [line.id]);
  const first = await one(
    `select status, paid_by, paid_at from production_assignment_members
     where id = $1`,
    [line.id],
  );
  const auditBefore = await one(
    `select count(*)::int n from audit_logs
     where action = 'PRODUCTION_ASSIGNMENT_PAID' and entity_id = $1`,
    [line.id],
  );
  const notesBefore = await one(
    `select count(*)::int n from notifications
     where type = 'PRODUCTION_ASSIGNMENT_PAID' and reference_id = $1`,
    [assignment.id],
  );

  // Same state again — the double-click / retried request.
  await db.query(`select set_assignment_member_paid($1, true)`, [line.id]);

  const second = await one(
    `select status, paid_by, paid_at from production_assignment_members
     where id = $1`,
    [line.id],
  );
  assert(
    String(first.paid_at) === String(second.paid_at) &&
      String(first.paid_by) === String(second.paid_by),
    `attribution was rewritten: ${first.paid_at}/${first.paid_by} -> ${second.paid_at}/${second.paid_by}`,
  );
  const auditAfter = await one(
    `select count(*)::int n from audit_logs
     where action = 'PRODUCTION_ASSIGNMENT_PAID' and entity_id = $1`,
    [line.id],
  );
  assert(
    auditAfter.n === auditBefore.n,
    `audit rows ${auditBefore.n} -> ${auditAfter.n}`,
  );
  const notesAfter = await one(
    `select count(*)::int n from notifications
     where type = 'PRODUCTION_ASSIGNMENT_PAID' and reference_id = $1`,
    [assignment.id],
  );
  assert(
    notesAfter.n === notesBefore.n,
    `notifications ${notesBefore.n} -> ${notesAfter.n}`,
  );
});
await expect("re-un-paying an unpaid line is also a no-op", async () => {
  const other = await one(
    `select * from create_production_assignment($1::uuid[], $2, 4)`,
    [[memberId.m2], weed.id],
  );
  const line = await one(
    `select id from production_assignment_members where assignment_id = $1`,
    [other.id],
  );
  const before = await one(
    `select count(*)::int n from audit_logs
     where action = 'PRODUCTION_ASSIGNMENT_PAID' and entity_id = $1`,
    [line.id],
  );
  await db.query(`select set_assignment_member_paid($1, false)`, [line.id]);
  const after = await one(
    `select count(*)::int n from audit_logs
     where action = 'PRODUCTION_ASSIGNMENT_PAID' and entity_id = $1`,
    [line.id],
  );
  assert(after.n === before.n, `audit rows ${before.n} -> ${after.n}`);
  await db.query(`select cancel_production_assignment($1, 'test cleanup')`, [
    other.id,
  ]);
});
await expect("null inputs are refused, not silently applied", async () => {
  const line = await one(
    `select id from production_assignment_members
     where assignment_id = $1 limit 1`,
    [assignment.id],
  );
  assert(
    (await callRolledBack(`select set_assignment_member_paid($1, null)`, [
      line.id,
    ])) !== null,
    "a null paid state was accepted",
  );
  assert(
    (await callRolledBack(`select set_assignment_member_paid(null, true)`)) !==
      null,
    "a null line id was accepted",
  );
  assert(
    (await callRolledBack(`select set_production_assignment_paid($1, null)`, [
      assignment.id,
    ])) !== null,
    "a null paid state was accepted on the whole-crew path",
  );
  assert(
    (await callRolledBack(`select cancel_production_assignment(null)`)) !==
      null,
    "a null assignment id was accepted by cancel",
  );
});

await expect("a cancelled job cannot be marked paid", async () => {
  const other = await one(
    `select * from create_production_assignment($1::uuid[], $2, 10)`,
    [[memberId.m2], weed.id],
  );
  await db.query(`select cancel_production_assignment($1, 'Reassigned')`, [
    other.id,
  ]);
  const line = await one(
    `select id from production_assignment_members where assignment_id = $1`,
    [other.id],
  );
  const err = await callRolledBack(
    `select set_production_assignment_paid($1, true)`,
    [other.id],
  );
  assert(err !== null, "a cancelled job was marked paid");
  const lineErr = await callRolledBack(
    `select set_assignment_member_paid($1, true)`,
    [line.id],
  );
  assert(lineErr !== null, "a cancelled job's crew line was marked paid");
});

// -- what each side can see -----------------------------------------------
await asRole("authenticated", m1.id);
await expect("a crew member sees the job they are on", async () => {
  const r = await one(
    `select count(*)::int n from production_assignments where id = $1`,
    [assignment.id],
  );
  assert(r.n === 1, `m1 sees ${r.n} job(s)`);
});
await expect("a crew member sees only their own line", async () => {
  const r = await one(
    `select count(*)::int n from production_assignment_members
     where assignment_id = $1`,
    [assignment.id],
  );
  assert(r.n === 1, `m1 sees ${r.n} crew line(s) — a crewmate leaked`);
});
await expectThrows(
  "a member cannot mark themselves paid",
  () => db.query(`select set_assignment_member_paid($1, true)`, [m1Line.id]),
  "Super Admin",
);
await asRole("authenticated", inactive.id);
await expect("a member not on the job sees nothing of it", async () => {
  const jobs = await one(
    `select count(*)::int n from production_assignments where id = $1`,
    [assignment.id],
  );
  assert(jobs.n === 0, `sees ${jobs.n} job(s)`);
  const lines = await one(
    `select count(*)::int n from production_assignment_members
     where assignment_id = $1`,
    [assignment.id],
  );
  assert(lines.n === 0, `sees ${lines.n} crew line(s)`);
});
await asRole("authenticated", admin.id);

// -- my_production_assignments(): the member page, paginated in SQL (0075) --
// The old data-access path pulled every crew line the member owned, mapped it
// to assignment ids and asked for `id in (<that list>)`. Past the PostgREST
// row cap the list was silently truncated and `total` counted the truncation.
// These tests describe the RPC that replaced it.
const callMine = (scope = "all", limit = 20, offset = 0) =>
  one(`select my_production_assignments($1, $2, $3) p`, [scope, limit, offset]);

// A dataset deliberately larger than the 1000-row cap that used to bound the
// intermediate query, and with a block of IDENTICAL assigned_at values so the
// `id` tie-breaker is actually exercised.
const BULK = 1200;
await asRole(null);
await db.query(
  `insert into production_assignments (
     item_id, item_name_snapshot, item_unit_snapshot, quantity,
     assigned_by, assigned_at
   )
   select $1, 'Bulk Job', 'UNIT', 1, $2,
          -- 400 rows share one timestamp; the rest step back a second each.
          case when g <= 400 then timestamptz '2020-01-01 00:00:00+00'
               else timestamptz '2020-01-01 00:00:00+00' - (g || ' seconds')::interval
          end
   from generate_series(1, $3) g`,
  [weed.id, memberId.m1, BULK],
);
await db.query(
  `insert into production_assignment_members
     (assignment_id, member_id, member_name_snapshot, status)
   select a.id, $1, 'Bulk Member',
          case when row_number() over (order by a.id) % 2 = 0
               then 'PAID' else 'UNPAID' end::production_assignment_status
   from production_assignments a
   where a.item_name_snapshot = 'Bulk Job'`,
  [memberId.m1],
);
// Roll the job status up to match the crew lines we just wrote by hand.
await db.query(
  `update production_assignments a set status = l.status
   from production_assignment_members l
   where l.assignment_id = a.id and a.item_name_snapshot = 'Bulk Job'`,
);

await asRole("authenticated", m1.id);
await expect(
  "a dataset past the old 1000-row cap is counted in full",
  async () => {
    const { p } = await callMine("all", 20, 0);
    assert(
      Number(p.total) >= BULK,
      `total ${p.total} — the old path capped this at 1000`,
    );
    assert(p.rows.length === 20, `page held ${p.rows.length} rows`);
  },
);
await expect("paging is deterministic across equal timestamps", async () => {
  // Walk five pages through the block of identical assigned_at values and
  // prove no row is repeated or skipped by the ordering.
  const seen = new Set();
  for (let page = 0; page < 5; page += 1) {
    const { p } = await callMine("all", 20, page * 20);
    assert(p.rows.length === 20, `page ${page} held ${p.rows.length} rows`);
    for (const row of p.rows) {
      assert(!seen.has(row.id), `row ${row.id} appeared on two pages`);
      seen.add(row.id);
    }
  }
  assert(seen.size === 100, `saw ${seen.size} distinct rows across 5 pages`);
});
await expect("ordering is newest first", async () => {
  const { p } = await callMine("all", 20, 0);
  for (let i = 1; i < p.rows.length; i += 1) {
    const prev = p.rows[i - 1];
    const cur = p.rows[i];
    const older =
      prev.assigned_at > cur.assigned_at ||
      (prev.assigned_at === cur.assigned_at && prev.id > cur.id);
    assert(older, `row ${i} is out of order`);
  }
});
await expect(
  "every row carries exactly the caller's own crew line",
  async () => {
    const { p } = await callMine("all", 20, 0);
    for (const row of p.rows) {
      assert(
        row.crew.length === 1,
        `row ${row.id} carried ${row.crew.length} lines`,
      );
      assert(
        row.crew[0].member_id === memberId.m1,
        "a crewmate's line leaked into the member payload",
      );
    }
  },
);
await expect(
  "the paid / unpaid filters read the member's OWN line",
  async () => {
    const all = await callMine("all", 1, 0);
    const paid = await callMine("paid", 100, 0);
    const unpaid = await callMine("unpaid", 100, 0);
    const cancelled = await callMine("cancelled", 100, 0);
    for (const row of paid.p.rows) {
      assert(row.crew[0].status === "PAID", `unpaid line in the paid filter`);
      assert(row.status !== "CANCELLED", "a cancelled job leaked into 'paid'");
    }
    for (const row of unpaid.p.rows) {
      assert(row.crew[0].status === "UNPAID", `paid line in the unpaid filter`);
      assert(
        row.status !== "CANCELLED",
        "a cancelled job leaked into 'unpaid'",
      );
    }
    for (const row of cancelled.p.rows) {
      assert(
        row.status === "CANCELLED",
        `${row.status} in the cancelled filter`,
      );
    }
    assert(
      Number(paid.p.total) +
        Number(unpaid.p.total) +
        Number(cancelled.p.total) ===
        Number(all.p.total),
      `filters ${paid.p.total}+${unpaid.p.total}+${cancelled.p.total} != all ${all.p.total}`,
    );
  },
);
await asRole("authenticated", admin.id);
let splitJob;
await expect("a paid member on a partly unpaid crew reads PAID", async () => {
  // The distinction the member page turns on: "have I been paid", not "has the
  // job been paid". m1 is paid, m2 is not, so the job rolls up UNPAID while
  // m1's own line is PAID — and m1's "Paid" tab must still list it.
  splitJob = await one(
    `select * from create_production_assignment($1::uuid[], $2, 7)`,
    [[memberId.m1, memberId.m2], weed.id],
  );
  const mine = await one(
    `select id from production_assignment_members
     where assignment_id = $1 and member_id = $2`,
    [splitJob.id, memberId.m1],
  );
  await db.query(`select set_assignment_member_paid($1, true)`, [mine.id]);

  const rolled = await one(
    `select status from production_assignments where id = $1`,
    [splitJob.id],
  );
  assert(rolled.status === "UNPAID", `job rollup ${rolled.status}`);

  await asRole("authenticated", m1.id);
  const { p } = await callMine("paid", 100, 0);
  const row = p.rows.find((r) => r.id === splitJob.id);
  assert(row, "m1's paid line did not appear under the paid filter");
  assert(row.status === "UNPAID", `job rollup ${row.status}`);
  assert(row.crew[0].status === "PAID", `own line ${row.crew[0].status}`);

  // And the crewmate's unpaid line is not visible anywhere in the payload.
  assert(row.crew.length === 1, `payload carried ${row.crew.length} lines`);
});
await asRole("authenticated", m2.id);
await expect("the same job reads UNPAID for the crewmate", async () => {
  const { p } = await callMine("unpaid", 100, 0);
  const row = p.rows.find((r) => r.id === splitJob.id);
  assert(row, "m2's unpaid line did not appear under the unpaid filter");
  assert(row.crew[0].member_id === memberId.m2, "m1's line leaked to m2");
  const paid = await callMine("paid", 100, 0);
  assert(
    !paid.p.rows.some((r) => r.id === splitJob.id),
    "m2 saw the job as paid because a crewmate was paid",
  );
});
await asRole("authenticated", m1.id);
await expect("pagination inputs are bounded, not trusted", async () => {
  const huge = await callMine("all", 100000, 0);
  assert(huge.p.rows.length <= 100, `returned ${huge.p.rows.length} rows`);
  const zero = await callMine("all", 0, -50);
  assert(zero.p.rows.length >= 1, "a zero limit returned nothing");
  const past = await callMine("all", 20, 999999);
  assert(past.p.rows.length === 0, "an offset past the end returned rows");
  assert(
    Number(past.p.total) === Number(huge.p.total),
    "total drifted with the offset",
  );
});
await expectThrows(
  "an unknown filter is refused",
  () => db.query(`select my_production_assignments('everything')`),
  "Unknown filter",
);

await asRole("authenticated", inactive.id);
await expect(
  "an inactive member is scoped to their own empty list",
  async () => {
    // Same boundary as the rest of the my_* family (my_distribution_summary,
    // my_submission_debt): the RPC scopes to the caller, and requireActiveMember
    // in the app layer is what keeps an inactive account off the page at all.
    // What matters here is that it cannot widen to anybody else's work.
    const { p } = await callMine("all", 100, 0);
    assert(Number(p.total) === 0, `inactive member saw ${p.total} jobs`);
  },
);
await asRole("anon", null);
await expectThrows(
  "a signed-out caller cannot read the assignment list",
  () => db.query(`select my_production_assignments('all')`),
  "permission denied|insufficient_privilege|active members",
);

await asRole("authenticated", m2.id);
await expect("a member sees only their own jobs", async () => {
  const { p } = await callMine("all", 100, 0);
  // m2 is on `assignment` only — none of m1's 1200 bulk jobs.
  for (const row of p.rows) {
    assert(
      row.crew[0].member_id === memberId.m2,
      "another member's line was returned",
    );
  }
  assert(
    Number(p.total) < BULK,
    `m2 sees ${p.total} jobs — m1's list leaked across`,
  );
});

await asRole("authenticated", admin.id);
await expect(
  "a Super Admin's personal view is their own, not everyone's",
  async () => {
    // The RPC takes no member id at all, so there is nothing to widen. A Super
    // Admin on /production sees the jobs THEY are on — here, none.
    const { p } = await callMine("all", 100, 0);
    assert(
      Number(p.total) === 0,
      `admin's personal view showed ${p.total} jobs`,
    );
    assert(
      p.rows.length === 0,
      "admin's personal view listed other people's work",
    );
  },
);
await expect("the RPC signature exposes no member parameter", async () => {
  const r = await one(
    `select oidvectortypes(p.proargtypes) args
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'my_production_assignments'`,
  );
  assert(
    r.args === "text, integer, integer",
    `signature is (${r.args}) — a member id would be trustable from the browser`,
  );
});

// Clear the bulk fixture so the delete tests below count what they expect.
await asRole(null);
await db.query(
  `delete from production_assignment_members l
   using production_assignments a
   where l.assignment_id = a.id and a.item_name_snapshot = 'Bulk Job'`,
);
await db.query(
  `delete from production_assignments where item_name_snapshot = 'Bulk Job'`,
);
await asRole("authenticated", admin.id);

// -- hard delete (0072) ----------------------------------------------------
console.log("\nItem delete");
await asRole("authenticated", admin.id);
await expect("an unreferenced item is deleted outright", async () => {
  const fresh = await one(
    `select * from create_item($1,'OTHER','UNIT',0,null,null,0,false,true,null,'OTHER')`,
    ["Disposable Crate"],
  );
  await db.query(`select delete_item($1)`, [fresh.id]);
  const gone = await one(`select count(*)::int n from items where id = $1`, [
    fresh.id,
  ]);
  assert(gone.n === 0, "item survived the delete");
  // The auto-created inventory row goes with it.
  const inv = await one(
    `select count(*)::int n from inventory where item_id = $1`,
    [fresh.id],
  );
  assert(inv.n === 0, "inventory row was orphaned");
  const logged = await one(
    `select count(*)::int n from audit_logs
     where action = 'ITEM_DELETED' and entity_id = $1`,
    [fresh.id],
  );
  assert(logged.n === 1, "delete was not audited");
});
await expect("stash history is cleared, not a blocker", async () => {
  const stashed = await one(
    `select * from create_item($1,'PRODUCT','UNIT',0,null,null,0,false,true,null,'RAW_MATERIAL')`,
    ["Doomed Batch"],
  );
  await db.query(`select record_inventory_movement($1,'IN',40,'seed')`, [
    stashed.id,
  ]);
  await db.query(`select set_distribution_rate($1, 10)`, [stashed.id]);
  await db.query(`select create_production_assignment($1::uuid[], $2, 5)`, [
    [memberId.m1],
    stashed.id,
  ]);

  await db.query(`select delete_item($1)`, [stashed.id]);

  for (const [table, col] of [
    ["items", "id"],
    ["inventory", "item_id"],
    ["inventory_movements", "item_id"],
    ["distribution_rates", "item_id"],
    ["production_assignments", "item_id"],
  ]) {
    const r = await one(
      `select count(*)::int n from ${table} where ${col} = $1`,
      [stashed.id],
    );
    assert(r.n === 0, `${table} still holds ${r.n} row(s)`);
  }
});
await expectThrows(
  "an item on a draw is still refused",
  // Blue Meth carries draws — money owed, not stock history.
  () => db.query(`select delete_item($1)`, [meth.id]),
  "Archive it instead",
);
await expect(
  "the refusal does not promise that settling a draw would help (0076)",
  async () => {
    const err = await callRolledBack(`select delete_item($1)`, [meth.id]);
    assert(err !== null, "the delete was not refused");
    assert(
      !/settle or reverse those first/i.test(err.message),
      `still advises settling: ${err.message}`,
    );
    assert(
      /permanent/i.test(err.message) && /archive/i.test(err.message),
      `refusal is not explicit: ${err.message}`,
    );
  },
);
await expect(
  "a draw blocks in every status, not just OPEN (0076)",
  async () => {
    // meth carries a SETTLED and a REVERSED draw by now as well as an OPEN one.
    const states = await db.query(
      `select distinct status from distributions where item_id = $1`,
      [meth.id],
    );
    assert(states.rows.length > 0, "no draws to test against");
    for (const { status } of states.rows) {
      const err = await callRolledBack(`select delete_item($1)`, [meth.id]);
      assert(err !== null, `a ${status} draw did not block the delete`);
    }
  },
);
await expect("an item on an order line is refused by name (0072)", async () => {
  // `item` is 9mm Rounds — it sits on the order placed at the top of the suite.
  const err = await callRolledBack(`select delete_item($1)`, [item.id]);
  assert(err !== null, "an ordered item was deleted");
  assert(/order line/i.test(err.message), `wrong refusal: ${err.message}`);
});
await expect("a configured submission material is refused", async () => {
  const mapped = await one(
    `select inventory_item_id id from submission_material_types
     where inventory_item_id is not null limit 1`,
  );
  assert(mapped?.id, "no submission material is wired to a stock item");
  const err = await callRolledBack(`select delete_item($1)`, [mapped.id]);
  assert(err !== null, "a submission material item was deleted");
  assert(
    /submission material/i.test(err.message),
    `wrong refusal: ${err.message}`,
  );
});
await expect("a blocked delete leaves no partial cleanup", async () => {
  // Blockers are checked before a single DELETE runs, but prove it: the stash
  // history the RPC would otherwise clear has to still be there afterwards.
  const before = await one(
    `select (select count(*) from inventory_movements where item_id = $1) mv,
            (select count(*) from distribution_rates where item_id = $1) rate,
            (select count(*) from inventory where item_id = $1) inv`,
    [meth.id],
  );
  await callRolledBack(`select delete_item($1)`, [meth.id]);
  const after = await one(
    `select (select count(*) from inventory_movements where item_id = $1) mv,
            (select count(*) from distribution_rates where item_id = $1) rate,
            (select count(*) from inventory where item_id = $1) inv`,
    [meth.id],
  );
  assert(
    String(before.mv) === String(after.mv) &&
      String(before.rate) === String(after.rate) &&
      String(before.inv) === String(after.inv),
    `history changed: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
  );
});
await expect("a refused delete leaves the item untouched", async () => {
  const still = await one(`select count(*)::int n from items where id = $1`, [
    meth.id,
  ]);
  assert(still.n === 1, "item disappeared despite the refusal");
});
await expect(
  "item_delete_impact previews blockers and clears (0076)",
  async () => {
    const r = await one(`select item_delete_impact($1) p`, [meth.id]);
    const p = r.p;
    assert(p.itemName === "Blue Meth", `itemName ${p.itemName}`);
    assert(Number(p.blockers.draws) > 0, `draws ${p.blockers.draws}`);
    assert(
      Number(p.clears.stockMovements) > 0,
      `stockMovements ${p.clears.stockMovements}`,
    );
  },
);

// The append-only ledger stays append-only for every path but delete_item.
// Run as the table OWNER: `authenticated` is refused by a table grant long
// before the trigger is reached, so only the owner actually exercises it.
await asRole(null);
await expect("an ordinary movement UPDATE is still refused", async () => {
  const err = await callRolledBack(
    `update inventory_movements set quantity = quantity + 1 where item_id = $1`,
    [meth.id],
  );
  assert(err !== null, "a movement was updated");
  assert(/append-only/i.test(err.message), `wrong refusal: ${err.message}`);
});
await expect("an ordinary movement DELETE is still refused", async () => {
  const err = await callRolledBack(
    `delete from inventory_movements where item_id = $1`,
    [meth.id],
  );
  assert(err !== null, "a movement was deleted");
  assert(/append-only/i.test(err.message), `wrong refusal: ${err.message}`);
});
await expect("the purge exemption is scoped to one item (0073)", async () => {
  // Even with the GUC set by hand, it only ever admits the item it names.
  const victim = await one(
    `select item_id id from inventory_movements
     where item_id <> $1 group by item_id limit 1`,
    [meth.id],
  );
  assert(victim?.id, "no second item with movements to test against");
  await db.exec("begin");
  try {
    await db.query(`select set_config('app.purging_item', $1, true)`, [
      meth.id,
    ]);
    let err = null;
    try {
      await db.query(`delete from inventory_movements where item_id = $1`, [
        victim.id,
      ]);
    } catch (e) {
      err = e;
    }
    assert(err !== null, "another item's movements were purged");
    assert(/append-only/i.test(err.message), `wrong refusal: ${err.message}`);
  } finally {
    await db.exec("rollback");
  }
});
await expect("the purge exemption never admits an UPDATE (0073)", async () => {
  await db.exec("begin");
  try {
    await db.query(`select set_config('app.purging_item', $1, true)`, [
      meth.id,
    ]);
    let err = null;
    try {
      await db.query(
        `update inventory_movements set quantity = quantity + 1 where item_id = $1`,
        [meth.id],
      );
    } catch (e) {
      err = e;
    }
    assert(err !== null, "the purge flag allowed an UPDATE");
  } finally {
    await db.exec("rollback");
  }
});
await expect("the purge flag does not survive its transaction", async () => {
  const r = await one(
    `select coalesce(current_setting('app.purging_item', true), '') v`,
  );
  assert(r.v === "", `purge flag leaked as "${r.v}"`);
});
await asRole("authenticated", m1.id);
await expect("a member cannot reach the ledger at all", async () => {
  for (const sql of [
    `update inventory_movements set quantity = quantity + 1`,
    `delete from inventory_movements`,
  ]) {
    const err = await callRolledBack(sql);
    assert(err !== null, `a member ran: ${sql}`);
  }
});

await asRole("authenticated", m1.id);
await expectThrows(
  "a member cannot delete an item",
  () => db.query(`select delete_item($1)`, [item.id]),
  "Super Admin",
);
await expectThrows(
  "a member cannot preview a delete either",
  () => db.query(`select item_delete_impact($1)`, [item.id]),
  "Super Admin",
);
await asRole(null);

// Hand the session back to the superuser role — the idempotency check below
// re-applies migrations and cannot run as `authenticated`.
await asRole(null);

console.log("\nQuery indexes + idempotency");
await expect("composite list indexes exist", async () => {
  const r = await db.query(
    `select indexname from pg_indexes where indexname = any ($1::text[])`,
    [
      [
        "orders_member_created_at_idx",
        "notifications_recipient_created_at_idx",
        "inventory_movements_item_created_at_idx",
      ],
    ],
  );
  assert(r.rows.length === 3, `found ${r.rows.map((x) => x.indexname)}`);
});
// Re-applying a migration has to happen in a THROWAWAY database, never this
// one. 0056–0058 declare admin_dashboard() and the aggregate read RPCs; later
// migrations (0063, 0075, …) redefine some of those objects. Replaying the old
// files here would quietly roll the live test schema back to its pre-Phase-19
// shape, and every assertion after this point — the whole security-boundary
// section — would then be checking functions the app no longer ships.
await expect("0056–0058 re-apply cleanly (isolated database)", async () => {
  const scratch = await PGlite.create();
  try {
    await bootstrapAuthStub(scratch);
    for (const file of files) {
      await scratch.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    }
    for (const file of files.filter((f) => /^005[6-8]_/.test(f))) {
      await scratch.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    }
  } finally {
    await scratch.close();
  }
});
await expect("0089 removes the overloads production kept", async () => {
  const scratch = await PGlite.create();
  try {
    await bootstrapAuthStub(scratch);
    for (const file of files.filter((f) => f < "0089")) {
      await scratch.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    }
    // Production's drift: 0053 and 0055 ran there without their drops.
    await scratch.exec(`
      create function public.submit_material_submission(
        p_lines jsonb, p_note text default null, p_period_month date default null
      ) returns void language sql as 'select null::void';
      create function public.record_order_payment(
        p_order_id uuid, p_note text default null
      ) returns void language sql as 'select null::void';
    `);
    const signatures = async () =>
      (
        await scratch.query(
          `select p.oid::regprocedure::text sig from pg_proc p
           where p.pronamespace = 'public'::regnamespace
             and p.proname in ('submit_material_submission', 'record_order_payment')
           order by 1`,
        )
      ).rows.map((r) => r.sig);
    const before = await signatures();
    assert(before.length === 4, `drift not reproduced: ${before}`);
    const file = files.find((f) => f.startsWith("0089_"));
    await scratch.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
    const after = await signatures();
    assert(
      after.join() ===
        "record_order_payment(uuid,text,uuid),submit_material_submission(jsonb,text,date,uuid)",
      `left: ${after}`,
    );
  } finally {
    await scratch.close();
  }
});
await expect("this database still holds the CURRENT definitions", async () => {
  // Guards the isolation above: if someone replays migrations into `db` again,
  // the post-Phase-19 marker disappears and this fails loudly.
  const r = await one(
    `select pg_get_functiondef(p.oid) def
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'admin_dashboard'`,
  );
  assert(
    /openDraws|productionUnpaid/i.test(r.def),
    "admin_dashboard() was reverted to its pre-0063 shape",
  );
});

// ── security boundaries ─────────────────────────────────────────────────────
console.log("\nSecurity boundaries");

// Every public SECURITY DEFINER function that a signed-in MEMBER may call. Any
// definer function NOT listed here must refuse a member with
// insufficient_privilege — so a new admin RPC that forgets
// app.require_super_admin() fails this suite.
const MEMBER_CALLABLE = new Set([
  "cancel_order",
  "cancel_production_log",
  "create_order",
  "list_payment_recipients",
  "list_submission_receivers",
  "member_dashboard",
  "my_earnings_summary",
  "my_distribution_summary",
  "my_payslips",
  "my_owed_submissions",
  "my_production_assignments",
  "my_submission_debt",
  "my_submission_history",
  "submit_material_submission",
  "submit_order_payment",
  "submit_production_log",
]);

await asRole(null);
const publicFns = (
  await db.query(
    `select p.proname as name, oidvectortypes(p.proargtypes) as args,
            p.prosecdef as definer
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
     order by p.proname`,
  )
).rows;
const nullCall = (fn) =>
  `select public.${fn.name}(${
    fn.args
      ? fn.args
          .split(", ")
          .map((t) => `null::${t}`)
          .join(", ")
      : ""
  })`;
/** Runs `sql` in a rolled-back transaction; returns the error, or null. */
async function callRolledBack(sql, params) {
  await db.exec("begin");
  try {
    await db.query(sql, params);
    return null;
  } catch (err) {
    return err;
  } finally {
    await db.exec("rollback");
  }
}
/** Swallows a denied write so the caller can assert nothing changed. */
async function attempt(sql, params) {
  try {
    await db.query(sql, params);
  } catch {
    // denied outright is as good as a no-op
  }
}

await expect("SECURITY DEFINER functions all pin search_path", async () => {
  const r = await db.query(
    `select p.proname from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public', 'app') and p.prosecdef
       and not exists (
         select 1 from unnest(coalesce(p.proconfig, '{}')) c
         where c like 'search_path=%'
       )`,
  );
  assert(r.rows.length === 0, `unpinned: ${r.rows.map((x) => x.proname)}`);
});
await expect("EVERY function in public/app pins search_path", async () => {
  // Wider than the check above on purpose. app.reject_movement_mutation() is
  // the trigger standing between an ordinary caller and the append-only stock
  // ledger, and it shipped in 0073 with no pinned search_path — invisible to a
  // SECURITY DEFINER-only check, because a trigger does not need to be one.
  // Pinning is the house rule for all of them (0052, 0076), so test all of them.
  const r = await db.query(
    `select n.nspname || '.' || p.proname as name from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public', 'app')
       and p.prokind = 'f'
       and not exists (
         select 1 from unnest(coalesce(p.proconfig, '{}')) c
         where c like 'search_path=%'
       )`,
  );
  assert(
    r.rows.length === 0,
    `unpinned: ${r.rows.map((x) => x.name).join(", ")}`,
  );
});
await expect("every policy calls its auth helper once per query", async () => {
  // Bare, app.is_super_admin() runs for every row the query scans and reads
  // members each time; (select app.is_super_admin()) runs once (0088). Postgres
  // prints the wrapped form as ( SELECT app.is_super_admin() AS is_super_admin),
  // so strip those and look for a call that is left over.
  const r = await db.query(
    `select c.relname || '.' || p.polname as name,
            concat_ws(' ', pg_get_expr(p.polqual, p.polrelid),
                           pg_get_expr(p.polwithcheck, p.polrelid)) as expr
     from pg_policy p
     join pg_class c on c.oid = p.polrelid
     where c.relnamespace = 'public'::regnamespace`,
  );
  const WRAPPED = /\(\s*SELECT (?:app|auth)\.\w+\(\) AS \w+\)/g;
  const calls = (expr) => /\b(?:app|auth)\.\w+\(/.test(expr);
  assert(
    r.rows.filter((p) => calls(p.expr)).length >= 36,
    "fewer policies than expected call a helper — has the query stopped matching?",
  );
  const bare = r.rows.filter((p) => calls(p.expr.replace(WRAPPED, "")));
  assert(
    bare.length === 0,
    `wrap the helper as (select …): ${bare.map((p) => p.name).join(", ")}`,
  );
});
await expect("member-callable allowlist names real functions", async () => {
  const names = new Set(publicFns.map((f) => f.name));
  const stale = [...MEMBER_CALLABLE].filter((n) => !names.has(n));
  assert(stale.length === 0, `stale allowlist entries: ${stale}`);
});

await asRole("anon", null);
await expect("anon can execute no public function", async () => {
  const leaks = [];
  for (const fn of publicFns) {
    const err = await callRolledBack(nullCall(fn));
    if (err?.code !== "42501") {
      leaks.push(`${fn.name}: ${err?.message ?? "succeeded"}`);
    }
  }
  assert(leaks.length === 0, leaks.join("; "));
});

await asRole("authenticated", m1.id);
await expect(
  "a member is refused every admin-only definer function",
  async () => {
    const leaks = [];
    for (const fn of publicFns) {
      if (!fn.definer || MEMBER_CALLABLE.has(fn.name)) continue;
      const err = await callRolledBack(nullCall(fn));
      if (err?.code !== "42501") {
        leaks.push(`${fn.name}: ${err?.message ?? "succeeded"}`);
      }
    }
    assert(leaks.length === 0, leaks.join("; "));
  },
);

await asRole("service_role", null);
await expect("service_role can drive the auth throttle", async () => {
  const r = await one(
    `select hit_auth_throttle('test:security:svc', 5, 60, 60) as wait`,
  );
  assert(Number(r.wait) === 0, `wait ${r.wait}`);
});

// Order ownership + server-side money
await asRole("authenticated", m1.id);
const secOrder = await one(`select * from create_order($1::jsonb, null)`, [
  JSON.stringify([{ item_id: item.id, quantity: 2 }]),
]);
await asRole("authenticated", m2.id);
await expectThrows("a member cannot cancel another member's order", () =>
  db.query(`select cancel_order($1, 'not mine')`, [secOrder.id]),
);
await expectThrows(
  "a member cannot report payment on another member's order",
  () =>
    db.query(`select submit_order_payment($1, $2)`, [
      secOrder.id,
      memberId.admin,
    ]),
);
await expect(
  "a member cannot rewrite order totals or price snapshots",
  async () => {
    await attempt(
      `update orders set total = 0, status = 'COMPLETED' where id = $1`,
      [secOrder.id],
    );
    await asRole("authenticated", m1.id);
    await attempt(`update orders set total = 0 where id = $1`, [secOrder.id]);
    await attempt(
      `update order_items set unit_price_snapshot = 0, line_total = 0
       where order_id = $1`,
      [secOrder.id],
    );
    await asRole(null);
    const o = await one(
      `select status, payment_status, total from orders where id = $1`,
      [secOrder.id],
    );
    const oi = await one(
      `select unit_price_snapshot from order_items where order_id = $1`,
      [secOrder.id],
    );
    assert(o.status === "PENDING", `status ${o.status}`);
    assert(o.payment_status === "UNPAID", `payment ${o.payment_status}`);
    assert(Number(o.total) === Number(secOrder.total), `total ${o.total}`);
    assert(Number(oi.unit_price_snapshot) > 0, "price snapshot rewritten");
  },
);
await asRole("authenticated", m1.id);
await expectThrows("a member cannot insert an order for someone else", () =>
  db.query(
    `insert into orders (member_id, order_number, subtotal, total)
       values ($1, 'CC-FORGED', 0, 0)`,
    [memberId.m2],
  ),
);
await expectThrows(
  "payment recipient must be a Super Admin, not a member",
  () =>
    db.query(`select submit_order_payment($1, $2)`, [secOrder.id, memberId.m2]),
);
await expectThrows("payment recipient must be a real member", () =>
  db.query(`select submit_order_payment($1, gen_random_uuid())`, [secOrder.id]),
);

// Inventory integrity
await expectThrows(
  "a member cannot record a stock movement",
  () =>
    db.query(`select record_inventory_movement($1, 'IN', 5, null)`, [item.id]),
  "Super Admin",
);
await expect("a member cannot write stock levels directly", async () => {
  await asRole(null);
  const before = await one(
    `select current_quantity q from inventory where item_id = $1`,
    [item.id],
  );
  await asRole("authenticated", m1.id);
  await attempt(
    `update inventory set current_quantity = 999999 where item_id = $1`,
    [item.id],
  );
  await attempt(
    `insert into inventory_movements (item_id, quantity, movement_type, reference_type)
     values ($1, 999999, 'IN', 'MANUAL')`,
    [item.id],
  );
  await asRole(null);
  const after = await one(
    `select current_quantity q from inventory where item_id = $1`,
    [item.id],
  );
  assert(after.q === before.q, `stock moved ${before.q} -> ${after.q}`);
});
await asRole("authenticated", admin.id);
await expectThrows(
  "order-workflow movement types cannot be posted by hand",
  () =>
    db.query(`select record_inventory_movement($1, 'ORDER', -1, null)`, [
      item.id,
    ]),
  "order workflow",
);
await expectThrows(
  "a zero-quantity stock movement is rejected",
  () =>
    db.query(`select record_inventory_movement($1, 'IN', 0, null)`, [item.id]),
  "non-zero",
);

// Production + payroll integrity
await asRole(null);
const secRate = await one(`select item_id from production_rates limit 1`);
await asRole("authenticated", m1.id);
const secLog = await one(
  `select * from submit_production_log($1, 2, null, null)`,
  [secRate.item_id],
);
await expectThrows(
  "a member cannot approve their own production log",
  () => db.query(`select review_production_log($1, true, null)`, [secLog.id]),
  "Super Admin",
);
await expect(
  "a member cannot rewrite a payout or approve directly",
  async () => {
    await attempt(
      `update production_logs set payout_amount = 999999, status = 'APPROVED'
     where id = $1`,
      [secLog.id],
    );
    await asRole(null);
    const l = await one(
      `select status, payout_amount from production_logs where id = $1`,
      [secLog.id],
    );
    await asRole("authenticated", m1.id);
    assert(l.status === "PENDING", `status ${l.status}`);
    assert(
      Number(l.payout_amount) === Number(secLog.payout_amount),
      `payout ${l.payout_amount}`,
    );
  },
);
await asRole("authenticated", m2.id);
await expectThrows(
  "a member cannot cancel another member's production log",
  () => db.query(`select cancel_production_log($1)`, [secLog.id]),
);
await expectThrows(
  "a member cannot finalize a payroll run",
  () => db.query(`select finalize_payroll_run(gen_random_uuid())`),
  "Super Admin",
);
await expectThrows(
  "a member cannot mark a payroll run paid",
  () => db.query(`select mark_payroll_run_paid(gen_random_uuid())`),
  "Super Admin",
);
await asRole(null);
const lockedLog = await one(
  `select id from production_logs where payroll_run_id is not null limit 1`,
);
await asRole("authenticated", admin.id);
await expectThrows(
  "a log locked into a payroll run cannot be reviewed again",
  () =>
    db.query(`select review_production_log($1, false, 'too late')`, [
      lockedLog.id,
    ]),
);

// RLS visibility
await asRole("authenticated", m2.id);
await expect("a member sees only their own member-scoped rows", async () => {
  for (const [table, col] of [
    ["orders", "member_id"],
    ["production_logs", "member_id"],
    ["payroll_run_lines", "member_id"],
    ["member_submissions", "member_id"],
    ["notifications", "recipient_id"],
  ]) {
    const r = await one(
      `select count(*) filter (where ${col} <> $1)::int n from ${table}`,
      [memberId.m2],
    );
    assert(r.n === 0, `${table}: ${r.n} foreign rows visible`);
  }
  const items = await one(
    `select count(*)::int n from order_items oi
     where not exists (
       select 1 from orders o where o.id = oi.order_id and o.member_id = $1
     )`,
    [memberId.m2],
  );
  assert(items.n === 0, `order_items: ${items.n} foreign rows visible`);
});
const SUPER_ADMIN_ONLY_TABLES = [
  "cash_entries",
  "cash_account",
  "audit_logs",
  "activity_logs",
  "suppliers",
  "supplier_items",
  "relations",
  "inventory",
  "inventory_movements",
  "auth_throttle",
];
async function visibleRows(table) {
  try {
    return (await one(`select count(*)::int n from ${table}`)).n;
  } catch {
    return 0; // no grant at all
  }
}
await expect("a member sees none of the Super-Admin-only tables", async () => {
  for (const table of SUPER_ADMIN_ONLY_TABLES) {
    const n = await visibleRows(table);
    assert(n === 0, `${table}: ${n} rows visible to a member`);
  }
});
// items_select (0037) shows active CATALOGUE items to any signed-in user; the
// company stash and archived items stay Super-Admin-only.
for (const [label, who] of [
  ["a member", m2],
  ["an inactive member", inactive],
]) {
  await asRole("authenticated", who.id);
  await expect(`${label} sees only active catalogue items`, async () => {
    const r = await one(
      `select count(*)::int total,
              count(*) filter (where stock_type <> 'CATALOGUE'
                               or not active
                               or archived_at is not null)::int hidden
       from items`,
    );
    assert(r.hidden === 0, `${r.hidden} stash/inactive/archived items visible`);
  });
}
await asRole("anon", null);
await expect("anon reads no application table", async () => {
  for (const table of [
    "members",
    "items",
    "orders",
    "order_items",
    "notifications",
    "production_logs",
    "payroll_runs",
    "member_submissions",
    ...SUPER_ADMIN_ONLY_TABLES,
  ]) {
    const n = await visibleRows(table);
    assert(n === 0, `${table}: ${n} rows visible to anon`);
  }
});

// Append-only audit, even for a Super Admin
await asRole(null);
const auditBefore = await one(`select count(*)::int n from audit_logs`);
await asRole("authenticated", admin.id);
await expect("a Super Admin cannot delete or rewrite audit_logs", async () => {
  await attempt(`delete from audit_logs`);
  await attempt(`update audit_logs set action = 'ITEM_CREATED'`);
  await asRole(null);
  const after = await one(
    `select count(*)::int n,
            count(*) filter (where action <> 'ITEM_CREATED')::int other
     from audit_logs`,
  );
  await asRole("authenticated", admin.id);
  assert(
    after.n === auditBefore.n,
    `audit rows ${auditBefore.n} -> ${after.n}`,
  );
  assert(after.other > 0, "audit actions were rewritten");
});
await asRole(null);

// ── member mutation quotas (0079) ─────────────────────────────────────────
// Every call below goes straight at the RPC as `authenticated`, the way a
// member holding their own JWT would call PostgREST — no Server Action, no
// app-side limiter in the way.
console.log("\nMember mutation quotas (0079)");
await asRole(null);
await db.exec(`delete from member_action_throttle`);
const gateBefore = await one(
  `select submission_gate_enabled g from organization_settings where id`,
);
await db.exec(
  `update organization_settings set submission_gate_enabled = false where id`,
);
const sideEffects = async (memberRowId) => {
  await asRole(null);
  const r = await one(
    `select
       (select count(*)::int from orders where member_id = $1) orders,
       (select count(*)::int from notifications) notifications,
       (select count(*)::int from audit_logs) audits,
       (select count(*)::int from activity_logs) activity,
       (select count(*)::int from order_timeline) timeline,
       (select count(*)::int from member_submissions) submissions`,
    [memberRowId],
  );
  return r;
};
const bucket = async (memberRowId, action) => {
  await asRole(null);
  return one(
    `select hits, window_started_at from member_action_throttle
     where member_id = $1 and action = $2`,
    [memberRowId, action],
  );
};
const oneLine = JSON.stringify([{ item_id: item.id, quantity: 1 }]);

let quotaOrders = [];
await expect(
  "a member may place 15 orders directly in one window",
  async () => {
    await asRole("authenticated", m2.id);
    for (let i = 0; i < 15; i += 1) {
      quotaOrders.push(
        await one(`select * from create_order($1::jsonb, null)`, [oneLine]),
      );
    }
    const b = await bucket(memberId.m2, "order:create");
    assert(b?.hits === 15, `bucket hits ${b?.hits}`);
  },
);
await expect(
  "the 16th direct create_order is refused with CC429 and leaves nothing",
  async () => {
    const before = await sideEffects(memberId.m2);
    await asRole("authenticated", m2.id);
    let err = null;
    try {
      await db.query(`select create_order($1::jsonb, null)`, [oneLine]);
    } catch (e) {
      err = e;
    }
    assert(err, "the call over quota succeeded");
    assert(err.code === "CC429", `code ${err.code}: ${err.message}`);
    assert(
      /too fast.*try again in about 1 minute/i.test(err.message),
      err.message,
    );
    assert(
      /retry_after_seconds=\d+/.test(err.detail ?? ""),
      `detail ${err.detail}`,
    );
    const after = await sideEffects(memberId.m2);
    assert(
      JSON.stringify(after) === JSON.stringify(before),
      `side effects changed: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`,
    );
  },
);
await expect(
  "the refusal persists: the bucket was not rolled back",
  async () => {
    const b = await bucket(memberId.m2, "order:create");
    assert(b?.hits === 15, `bucket hits ${b?.hits}`);
    await asRole("authenticated", m2.id);
    const err = await callRolledBack(`select create_order($1::jsonb, null)`, [
      oneLine,
    ]);
    assert(err?.code === "CC429", `still allowed: ${err?.message}`);
  },
);
await expect("another member's quota is untouched", async () => {
  await asRole("authenticated", m1.id);
  const o = await one(`select * from create_order($1::jsonb, null)`, [oneLine]);
  assert(o.member_id === memberId.m1, "order not attributed to m1");
  const theirs = await bucket(memberId.m2, "order:create");
  const mine = await bucket(memberId.m1, "order:create");
  assert(
    theirs.hits === 15 && mine.hits === 1,
    `m2 ${theirs.hits}, m1 ${mine.hits}`,
  );
});
await expect(
  "a call refused for a business reason consumes nothing",
  async () => {
    await asRole(null);
    await db.exec(
      `delete from member_action_throttle where action = 'order:create'`,
    );
    await asRole("authenticated", m1.id);
    for (let i = 0; i < 20; i += 1) {
      const err = await callRolledBack(
        `select create_order('[]'::jsonb, null)`,
      );
      assert(err?.code === "23514", `unexpected: ${err?.message}`);
      // callRolledBack rolls back; do it for real too, outside a transaction
      await attempt(`select create_order('[]'::jsonb, null)`);
    }
    const b = await bucket(memberId.m1, "order:create");
    assert(!b || b.hits === 0, `failed calls counted: ${b?.hits}`);
  },
);
await expect("a new window opens once the old one has passed", async () => {
  await asRole(null);
  await db.query(
    `insert into member_action_throttle (member_id, action, window_started_at, hits)
     values ($1, 'order:create', now() - interval '61 seconds', 15)
     on conflict (member_id, action) do update
       set window_started_at = excluded.window_started_at, hits = excluded.hits`,
    [memberId.m2],
  );
  await asRole("authenticated", m2.id);
  quotaOrders.push(
    await one(`select * from create_order($1::jsonb, null)`, [oneLine]),
  );
  const b = await bucket(memberId.m2, "order:create");
  assert(b.hits === 1, `hits ${b.hits}`);
});

const fillBucket = async (memberRowId, action, hits) => {
  await asRole(null);
  await db.query(
    `insert into member_action_throttle (member_id, action, window_started_at, hits)
     values ($1, $2, clock_timestamp(), $3)
     on conflict (member_id, action) do update
       set window_started_at = excluded.window_started_at, hits = excluded.hits`,
    [memberRowId, action, hits],
  );
};
await expect(
  "cancel_order: over quota is refused and the order stays PENDING",
  async () => {
    const target = quotaOrders[0];
    await fillBucket(memberId.m2, "order:cancel", 20);
    const before = await sideEffects(memberId.m2);
    await asRole("authenticated", m2.id);
    const err = await callRolledBack(`select cancel_order($1, 'spam')`, [
      target.id,
    ]);
    assert(err?.code === "CC429", `code ${err?.code}: ${err?.message}`);
    await attempt(`select cancel_order($1, 'spam')`, [target.id]);
    const after = await sideEffects(memberId.m2);
    assert(
      JSON.stringify(after) === JSON.stringify(before),
      "side effects changed",
    );
    await asRole(null);
    const o = await one(`select status from orders where id = $1`, [target.id]);
    assert(o.status === "PENDING", `status ${o.status}`);
  },
);
await expect(
  "cancel_order: a Super Admin is not throttled by the member quota",
  async () => {
    await fillBucket(memberId.admin, "order:cancel", 20);
    await asRole("authenticated", admin.id);
    const o = await one(`select * from cancel_order($1, 'admin cleanup')`, [
      quotaOrders[1].id,
    ]);
    assert(o.status === "CANCELLED", `status ${o.status}`);
  },
);
await expect(
  "submit_order_payment: over quota is refused and payment is unchanged",
  async () => {
    const target = quotaOrders[2];
    await fillBucket(memberId.m2, "order:pay", 20);
    await asRole("authenticated", m2.id);
    const err = await callRolledBack(`select submit_order_payment($1, $2)`, [
      target.id,
      memberId.admin,
    ]);
    assert(err?.code === "CC429", `code ${err?.code}: ${err?.message}`);
    await asRole(null);
    const o = await one(`select payment_status from orders where id = $1`, [
      target.id,
    ]);
    assert(o.payment_status === "UNPAID", `payment ${o.payment_status}`);
    // under quota it works, and counts
    await db.exec(
      `delete from member_action_throttle where action = 'order:pay'`,
    );
    await asRole("authenticated", m2.id);
    await one(`select * from submit_order_payment($1, $2)`, [
      target.id,
      memberId.admin,
    ]);
    const b = await bucket(memberId.m2, "order:pay");
    assert(b.hits === 1, `hits ${b.hits}`);
  },
);
await expect(
  "submit_material_submission: over quota is refused with no submission written",
  async () => {
    await asRole(null);
    const mtRows = (await db.query(`select id from submission_material_types`))
      .rows;
    const lines = JSON.stringify(
      mtRows.map((r) => ({ material_type_id: r.id, quantity: 3 })),
    );
    await fillBucket(memberId.m2, "submission:submit", 15);
    const before = await sideEffects(memberId.m2);
    await asRole("authenticated", m2.id);
    const err = await callRolledBack(
      `select submit_material_submission($1::jsonb, null, null, $2::uuid)`,
      [lines, memberId.admin],
    );
    assert(err?.code === "CC429", `code ${err?.code}: ${err?.message}`);
    assert(/submitting too fast/i.test(err.message), err.message);
    const after = await sideEffects(memberId.m2);
    assert(
      JSON.stringify(after) === JSON.stringify(before),
      "side effects changed",
    );
  },
);
await expect(
  "a member cannot read, write or drive the quota table directly",
  async () => {
    await asRole("authenticated", m2.id);
    for (const sql of [
      `select app.consume_member_action('order:create')`,
      `select count(*) from member_action_throttle`,
      `delete from member_action_throttle`,
      `update member_action_throttle set hits = 0`,
      `insert into member_action_throttle (member_id, action, window_started_at, hits)
       values ('${memberId.m2}', 'order:create', now(), 0)`,
    ]) {
      const err = await callRolledBack(sql);
      assert(
        err?.code === "42501",
        `${sql.split("\n")[0]} -> ${err?.message ?? "allowed"}`,
      );
    }
    const b = await bucket(memberId.m2, "submission:submit");
    assert(b.hits === 15, "a member reset their own quota");
  },
);
await expect(
  "the quota RPCs keep their signatures and pinned search_path",
  async () => {
    await asRole(null);
    const r = await db.query(
      `select p.proname, oidvectortypes(p.proargtypes) args, p.proconfig
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where (n.nspname, p.proname) in (('public','create_order'),('public','cancel_order'),
       ('public','submit_order_payment'),('public','submit_material_submission'),
       ('app','consume_member_action'),('public','hit_auth_throttle'),('public','clear_auth_throttle'))`,
    );
    const sig = Object.fromEntries(r.rows.map((x) => [x.proname, x.args]));
    assert(
      sig.create_order === "jsonb, text",
      `create_order(${sig.create_order})`,
    );
    assert(
      sig.cancel_order === "uuid, text",
      `cancel_order(${sig.cancel_order})`,
    );
    assert(
      sig.submit_order_payment === "uuid, uuid",
      `submit_order_payment(${sig.submit_order_payment})`,
    );
    assert(
      sig.submit_material_submission === "jsonb, text, date, uuid",
      `submit_material_submission(${sig.submit_material_submission})`,
    );
    for (const x of r.rows) {
      assert(
        (x.proconfig ?? []).includes("search_path=public, pg_temp"),
        `${x.proname}: ${x.proconfig}`,
      );
    }
  },
);
await asRole(null);
await db.exec(`delete from member_action_throttle`);
await db.query(
  `update organization_settings set submission_gate_enabled = $1 where id`,
  [gateBefore.g],
);

// ── auth throttle semantics (0078) ────────────────────────────────────────
// Sequential semantics only; concurrent first hits need real connections and
// live in supabase/tests/concurrency.mjs.
console.log("\nAuth throttle (0078)");
await asRole("service_role", null);
const hit = async (key, limit = 3, win = 60, block = 120) =>
  Number(
    (
      await one(`select hit_auth_throttle($1, $2, $3, $4) w`, [
        key,
        limit,
        win,
        block,
      ])
    ).w,
  );
await expect(
  "fixed window: limit passes, the next hit blocks for block_seconds",
  async () => {
    const k = "test:0078:basic";
    const waits = [await hit(k), await hit(k), await hit(k), await hit(k)];
    assert(JSON.stringify(waits) === "[0,0,0,120]", `waits ${waits}`);
    const blocked = await hit(k);
    assert(blocked > 0 && blocked <= 120, `blocked wait ${blocked}`);
    await asRole(null);
    const r = await one(`select attempts from auth_throttle where key = $1`, [
      k,
    ]);
    assert(r.attempts === 4, `blocked hits were counted: ${r.attempts}`);
  },
);
await expect(
  "an expired block with an expired window opens a new window",
  async () => {
    const k = "test:0078:basic";
    await asRole(null);
    await db.query(
      `update auth_throttle set blocked_until = now() - interval '1 second',
       first_attempt_at = now() - interval '2 minutes' where key = $1`,
      [k],
    );
    await asRole("service_role", null);
    assert((await hit(k)) === 0, "not reopened");
    await asRole(null);
    const r = await one(
      `select attempts, blocked_until from auth_throttle where key = $1`,
      [k],
    );
    assert(r.attempts === 1 && r.blocked_until === null, JSON.stringify(r));
  },
);
await expect(
  "an expired block inside the same window blocks again",
  async () => {
    const k = "test:0078:reblock";
    await asRole("service_role", null);
    for (let i = 0; i < 4; i += 1) await hit(k);
    await asRole(null);
    await db.query(
      `update auth_throttle set blocked_until = now() - interval '1 second' where key = $1`,
      [k],
    );
    await asRole("service_role", null);
    assert((await hit(k)) === 120, "window still open, should block again");
  },
);
await expect("the window, not the first hit, decides reset", async () => {
  const k = "test:0078:window";
  await asRole("service_role", null);
  await hit(k);
  await hit(k);
  await asRole(null);
  await db.query(
    `update auth_throttle set first_attempt_at = now() - interval '61 seconds' where key = $1`,
    [k],
  );
  await asRole("service_role", null);
  assert((await hit(k)) === 0, "not allowed");
  await asRole(null);
  const r = await one(`select attempts from auth_throttle where key = $1`, [k]);
  assert(r.attempts === 1, `attempts ${r.attempts}`);
});
await expectThrows(
  "nonsense limits are refused rather than silently allowing everything",
  async () => {
    await asRole("service_role", null);
    await one(`select hit_auth_throttle('test:0078:bad', 0, 60, 60)`);
  },
  "required",
);
await asRole("authenticated", m1.id);
await expect("members cannot call or read the auth throttle", async () => {
  for (const sql of [
    `select hit_auth_throttle('x', 5, 60, 60)`,
    `select clear_auth_throttle('x')`,
    `select count(*) from auth_throttle`,
  ]) {
    const err = await callRolledBack(sql);
    assert(err?.code === "42501", `${sql} -> ${err?.message ?? "allowed"}`);
  }
});
await asRole(null);

// ── bounded read RPCs (0080) ──────────────────────────────────────────────
// PGlite has no PostgREST, so it cannot reproduce the 1000-row response cap
// itself (src/lib/db/paging.test.ts covers that boundary). What it can prove is
// that the SQL aggregates are right at a size the old app-side sum could not
// see: 400 submissions x 3 materials = 1200 lines, and 20 suppliers carrying
// 1200 listings between them.
console.log("\nBounded read RPCs (0080)");
await asRole(null);
const bulkMonth = "2024-02-01";
await db.exec(`
  insert into auth.users (email)
  select 'bulk' || g || '@test' from generate_series(1, 400) g;
  insert into members (user_id, username, display_name, role, status)
  select u.id, 'bulk_' || substr(u.email, 5, length(u.email) - 9),
         'Bulk ' || lpad(substr(u.email, 5, length(u.email) - 9), 3, '0'),
         'MEMBER', 'ACTIVE'
  from auth.users u where u.email like 'bulk%@test';
  insert into submission_periods (period_month) values ('${bulkMonth}');
  insert into member_submissions (period_id, member_id, status, submitted_at)
  select p.id, m.id,
         (array['PENDING','CONFIRMED','REJECTED'])[1 + (row_number() over (order by m.id))::int % 3]::member_submission_status,
         now()
  from members m, submission_periods p
  where m.username like 'bulk_%' and p.period_month = '${bulkMonth}';
  insert into member_submission_lines
    (member_submission_id, material_type_id, name_snapshot, unit_snapshot, quantity)
  select s.id, mt.id, mt.name, mt.unit, 7
  from member_submissions s
  join submission_periods p on p.id = s.period_id and p.period_month = '${bulkMonth}'
  cross join submission_material_types mt;
`);
const bulk = await one(
  `select count(*)::int lines, count(distinct l.member_submission_id)::int subs
   from member_submission_lines l join member_submissions s on s.id = l.member_submission_id
   join submission_periods p on p.id = s.period_id where p.period_month = $1`,
  [bulkMonth],
);
await expect("fixture exceeds the 1000-row cap (1200 lines)", async () => {
  assert(bulk.lines === 1200 && bulk.subs === 400, JSON.stringify(bulk));
});
await asRole("authenticated", admin.id);
await expect(
  "admin_submission_month totals every line, not the first 1000",
  async () => {
    const r = await one(`select admin_submission_month($1::date) p`, [
      bulkMonth,
    ]);
    const p = r.p;
    const mtCount = Number(
      (await one(`select count(*)::int n from submission_material_types`)).n,
    );
    assert(
      Object.keys(p.totals).length === mtCount,
      `totals ${JSON.stringify(p.totals)}`,
    );
    for (const [id, total] of Object.entries(p.totals)) {
      assert(Number(total) === 400 * 7, `${id}: ${total}`);
    }
    const withSub = p.rows.filter((x) => x.submissionId);
    assert(withSub.length === 400, `rows with a submission: ${withSub.length}`);
    assert(
      withSub.every((x) => Object.values(x.quantities).length === mtCount),
      "a row is missing quantities",
    );
    const c = p.counts;
    assert(c.confirmed + c.pending + c.rejected === 400, JSON.stringify(c));
    assert(
      c.members === p.rows.length,
      `members ${c.members} vs rows ${p.rows.length}`,
    );
    assert(
      c.missing === p.rows.filter((x) => !x.status).length,
      "missing miscounted",
    );
    assert(p.hasPeriod === true, "hasPeriod");
  },
);
await expect(
  "admin_submission_month orders rows deterministically",
  async () => {
    const a = (
      await one(`select admin_submission_month($1::date) p`, [bulkMonth])
    ).p;
    const names = a.rows
      .filter((x) => x.active)
      .map((x) => `${x.memberName}|${x.memberId}`);
    const sorted = [...names].sort((x, y) => {
      const [nx, ix] = x.split("|");
      const [ny, iy] = y.split("|");
      return nx < ny ? -1 : nx > ny ? 1 : ix < iy ? -1 : ix > iy ? 1 : 0;
    });
    assert(
      JSON.stringify(names) === JSON.stringify(sorted),
      "active rows not in name, id order",
    );
  },
);
await expect(
  "admin_submission_month does not open an unopened month",
  async () => {
    const r = await one(`select admin_submission_month('1999-01-01'::date) p`);
    assert(
      r.p.hasPeriod === false && r.p.counts.missing === r.p.rows.length,
      JSON.stringify(r.p.counts),
    );
    await asRole(null);
    const n = await one(
      `select count(*)::int n from submission_periods where period_month = '1999-01-01'`,
    );
    assert(n.n === 0, "reading a month created its period");
    await asRole("authenticated", admin.id);
  },
);
await asRole("authenticated", m1.id);
await expect(
  "a member cannot read the admin grid or supplier counts",
  async () => {
    for (const sql of [
      `select admin_submission_month('${bulkMonth}'::date)`,
      `select * from supplier_item_counts(array[gen_random_uuid()])`,
    ]) {
      const err = await callRolledBack(sql);
      assert(err?.code === "42501", `${sql} -> ${err?.message ?? "allowed"}`);
    }
  },
);

// history: 30 months for one member, paged 12 at a time across equal months
await asRole(null);
const histUser = await one(
  `insert into auth.users (email) values ('hist@test') returning id`,
);
const histMember = await one(
  `insert into members (user_id, username, display_name, role, status)
   values ($1, 'hist_member', 'Hist Member', 'MEMBER', 'ACTIVE') returning id`,
  [histUser.id],
);
await db.query(
  `insert into submission_periods (period_month)
   select (date '2020-01-01' + make_interval(months => g))::date
   from generate_series(0, 29) g
   on conflict (period_month) do nothing`,
);
await db.query(
  `insert into member_submissions (period_id, member_id, status, submitted_at)
   select p.id, $1, 'PENDING', now()
   from submission_periods p
   where p.period_month between '2020-01-01' and '2022-06-01'`,
  [histMember.id],
);
await asRole("authenticated", histUser.id);
await expect(
  "my_submission_history pages without repeats or gaps",
  async () => {
    const seen = [];
    let total = null;
    for (let page = 0; page < 3; page += 1) {
      const r = (
        await one(`select my_submission_history(12, $1) p`, [page * 12])
      ).p;
      total = Number(r.total);
      for (const row of r.rows) seen.push(row.submission.id);
    }
    assert(total === 30, `total ${total}`);
    assert(
      seen.length === 30 && new Set(seen).size === 30,
      `seen ${seen.length}, unique ${new Set(seen).size}`,
    );
  },
);
await expect(
  "my_submission_history is caller-scoped and clamps its inputs",
  async () => {
    const r = (await one(`select my_submission_history(100000, -5) p`)).p;
    assert(r.rows.length === 30, `rows ${r.rows.length}`);
    assert(
      r.rows.every((x) => x.submission.member_id === histMember.id),
      "another member's submission leaked",
    );
    await asRole("authenticated", admin.id);
    const a = (await one(`select my_submission_history(100, 0) p`)).p;
    assert(
      a.rows.every((x) => x.submission.member_id === memberId.admin),
      "a Super Admin got the organisation's history",
    );
  },
);

// suppliers: 20 suppliers x 60 items = 1200 listings
await asRole(null);
await db.exec(`
  insert into suppliers (name)
  select 'Bulk Supplier ' || lpad(g::text, 2, '0')
  from generate_series(1, 20) g;
  insert into items (name, category, unit, price)
  select 'Bulk Item ' || lpad(g::text, 2, '0'), 'OTHER', 'UNIT', 1
  from generate_series(1, 60) g;
  insert into supplier_items (supplier_id, item_id, buy_price, sell_price)
  select s.id, i.id, 1, case when (row_number() over (order by s.id, i.id)) % 2 = 0 then 2 else null end
  from suppliers s cross join items i
  where s.name like 'Bulk Supplier %' and i.name like 'Bulk Item %';
`);
await asRole("authenticated", admin.id);
await expect(
  "supplier_item_counts counts 1200 listings across a 20-supplier page",
  async () => {
    const ids = (
      await db.query(
        `select id from suppliers where name like 'Bulk Supplier %' order by name`,
      )
    ).rows.map((r) => r.id);
    const r = await db.query(`select * from supplier_item_counts($1::uuid[])`, [
      ids,
    ]);
    assert(r.rows.length === 20, `rows ${r.rows.length}`);
    const total = r.rows.reduce((s, x) => s + Number(x.item_count), 0);
    const orderable = r.rows.reduce((s, x) => s + Number(x.orderable_count), 0);
    assert(total === 1200, `total ${total}`);
    assert(orderable === 600, `orderable ${orderable}`);
    assert(
      r.rows.every((x) => Number(x.item_count) === 60),
      "per-supplier count wrong",
    );
  },
);
await expectThrows(
  "supplier_item_counts refuses an oversized id list",
  () =>
    db.query(
      `select * from supplier_item_counts(array(select gen_random_uuid() from generate_series(1, 101)))`,
    ),
  "Too many",
);
// ── paged admin reads (0082) ──────────────────────────────────────────────
console.log("\nPaged admin reads (0082)");
await asRole(null);
// Ties: 30 active members who share one display name, so the grid's
// (bucket, name, id) order is only unique through the id tie-breaker.
await db.exec(`
  insert into auth.users (email)
  select 'twin' || g || '@test' from generate_series(1, 30) g;
  insert into members (user_id, username, display_name, role, status)
  select u.id, 'twin_' || substr(u.email, 5, length(u.email) - 9), 'Twin',
         'MEMBER', 'ACTIVE'
  from auth.users u where u.email like 'twin%@test';
`);
await asRole("authenticated", admin.id);
/** Every page of admin_submission_month_page, in order. */
async function walkGrid(month, limit) {
  const pages = [];
  for (let offset = 0; ; offset += limit) {
    const p = (
      await one(`select admin_submission_month_page($1::date, $2, $3) p`, [
        month,
        limit,
        offset,
      ])
    ).p;
    pages.push(p);
    if (offset + limit >= Number(p.total)) return pages;
  }
}
await expect(
  "admin_submission_month_page walks the same grid as the unpaged RPC",
  async () => {
    const full = (
      await one(`select admin_submission_month($1::date) p`, [bulkMonth])
    ).p;
    const pages = await walkGrid(bulkMonth, 25);
    assert(pages.length > 16, `only ${pages.length} pages`);
    const ids = pages.flatMap((p) => p.rows.map((r) => r.memberId));
    assert(
      ids.length === full.rows.length && new Set(ids).size === ids.length,
      `paged ${ids.length} (unique ${new Set(ids).size}) vs ${full.rows.length}`,
    );
    assert(
      JSON.stringify(ids) === JSON.stringify(full.rows.map((r) => r.memberId)),
      "paged order differs from the unpaged grid",
    );
    assert(
      pages.every((p) => Number(p.total) === full.rows.length),
      "total drifts between pages",
    );
    const twins = ids.filter((id) =>
      full.rows.some((r) => r.memberId === id && r.memberName === "Twin"),
    );
    assert(twins.length === 30, `twins seen ${twins.length}`);
  },
);
await expect(
  "admin_submission_month_page totals and counts cover the whole month on every page",
  async () => {
    const full = (
      await one(`select admin_submission_month($1::date) p`, [bulkMonth])
    ).p;
    const pages = await walkGrid(bulkMonth, 25);
    for (const p of [pages[0], pages[pages.length - 1]]) {
      assert(
        JSON.stringify(p.counts) === JSON.stringify(full.counts),
        `counts ${JSON.stringify(p.counts)} vs ${JSON.stringify(full.counts)}`,
      );
      for (const [id, total] of Object.entries(full.totals)) {
        assert(Number(p.totals[id]) === Number(total), `total ${id}`);
      }
    }
    const c = pages[0].counts;
    assert(c.confirmed + c.pending + c.rejected === 400, JSON.stringify(c));
    assert(pages[0].rows.length === 25, `page size ${pages[0].rows.length}`);
  },
);
await expect(
  "admin_submission_month_page sends only the fields the grid uses",
  async () => {
    const p = (
      await one(`select admin_submission_month_page($1::date, 25, 0) p`, [
        bulkMonth,
      ])
    ).p;
    const keys = Object.keys(p.rows.find((r) => r.submissionId)).sort();
    const expected = [
      "active",
      "memberId",
      "memberName",
      "quantities",
      "rank",
      "receivedById",
      "receivedByName",
      "status",
      "submissionId",
    ];
    assert(
      JSON.stringify(keys) === JSON.stringify(expected),
      `keys ${keys.join(",")}`,
    );
  },
);
await expect(
  "admin_submission_month_page clamps its inputs and never opens a month",
  async () => {
    const big = (
      await one(`select admin_submission_month_page($1::date, 100000, -9) p`, [
        bulkMonth,
      ])
    ).p;
    assert(big.rows.length === 100, `rows ${big.rows.length}`);
    const empty = (
      await one(
        `select admin_submission_month_page('1998-01-01'::date, 25, 0) p`,
      )
    ).p;
    assert(empty.hasPeriod === false, "hasPeriod");
    await asRole(null);
    const n = await one(
      `select count(*)::int n from submission_periods where period_month = '1998-01-01'`,
    );
    assert(n.n === 0, "reading a month created its period");
    await asRole("authenticated", admin.id);
  },
);

// Supplier catalogue: a supplier whose 30 lines all share one item name and
// category, plus 5 more same-named items it does not list, one archived item
// and one archived supplier.
await asRole(null);
await db.exec(`
  insert into suppliers (name) values ('Twin Supplier');
  insert into suppliers (name, archived_at) values ('Gone Supplier', now());
  insert into items (name, category, unit, price)
  select 'Same Name', 'OTHER', 'UNIT', 1 from generate_series(1, 35);
  insert into items (name, category, unit, price, archived_at)
  values ('Same Name', 'OTHER', 'UNIT', 1, now()),
         ('100% Legit_Item', 'OTHER', 'UNIT', 1, null);
  insert into supplier_items (supplier_id, item_id, buy_price, sell_price)
  select s.id, i.id, 1, case when row_number() over (order by i.id) <= 12 then 2 end
  from suppliers s,
       (select id from items where name = 'Same Name' and archived_at is null
        order by id limit 30) i
  where s.name = 'Twin Supplier';
`);
const twinSupplier = await one(
  `select id from suppliers where name = 'Twin Supplier'`,
);
const bulkSupplier = await one(
  `select id from suppliers where name = 'Bulk Supplier 01'`,
);
await asRole("authenticated", admin.id);
await expect(
  "supplier_catalogue_page pages 30 identical-looking lines without repeats",
  async () => {
    const seen = [];
    let total = null;
    let sold = null;
    for (let offset = 0; offset < 30; offset += 25) {
      const p = (
        await one(`select supplier_catalogue_page($1, 25, $2) p`, [
          twinSupplier.id,
          offset,
        ])
      ).p;
      total = Number(p.total);
      sold = Number(p.soldToMembers);
      for (const r of p.rows) seen.push(r.id);
      assert(
        p.rows.every((r) => r.item?.name === "Same Name"),
        "line not joined to its item",
      );
    }
    assert(total === 30 && sold === 12, `total ${total}, sold ${sold}`);
    assert(
      seen.length === 30 && new Set(seen).size === 30,
      `seen ${seen.length}, unique ${new Set(seen).size}`,
    );
    const sorted = [...seen].sort();
    assert(
      JSON.stringify(seen) === JSON.stringify(sorted),
      "ties not broken by line id",
    );
  },
);
await expect(
  "supplier_catalogue_page counts all 60 lines of a supplier but returns a page",
  async () => {
    const p = (
      await one(`select supplier_catalogue_page($1, 25, 0) p`, [
        bulkSupplier.id,
      ])
    ).p;
    const direct = await one(
      `select count(*) filter (where sell_price is not null)::int sold
       from supplier_items where supplier_id = $1`,
      [bulkSupplier.id],
    );
    assert(Number(p.total) === 60, `total ${p.total}`);
    assert(Number(p.soldToMembers) === direct.sold, `sold ${p.soldToMembers}`);
    assert(p.rows.length === 25, `rows ${p.rows.length}`);
  },
);
await expect(
  "supplier_catalogue_groups bounds lines per supplier and pages suppliers",
  async () => {
    const live = Number(
      (
        await one(
          `select count(*)::int n from suppliers where archived_at is null`,
        )
      ).n,
    );
    const ids = [];
    let total = null;
    for (let offset = 0; offset < live; offset += 10) {
      const p = (
        await one(`select supplier_catalogue_groups(10, $1, 5) p`, [offset])
      ).p;
      total = Number(p.total);
      for (const g of p.groups) {
        ids.push(g.supplier.id);
        assert(g.lines.length <= 5, `${g.supplier.name}: ${g.lines.length}`);
        if (g.supplier.name.startsWith("Bulk Supplier")) {
          assert(Number(g.lineCount) === 60, `lineCount ${g.lineCount}`);
          assert(g.lines.length === 5, "first lines missing");
        }
        assert(g.supplier.archived_at === null, "archived supplier listed");
      }
    }
    assert(total === live, `total ${total} vs ${live}`);
    assert(
      ids.length === live && new Set(ids).size === live,
      `seen ${ids.length}`,
    );
  },
);
await expect(
  "supplier_available_items excludes everything the supplier lists, on any page",
  async () => {
    const bulk = (
      await one(`select supplier_available_items($1, 'Bulk Item', 50, 0) p`, [
        bulkSupplier.id,
      ])
    ).p;
    assert(Number(bulk.total) === 0, `bulk available ${bulk.total}`);

    const seen = [];
    let total = null;
    for (let offset = 0; offset < 5; offset += 2) {
      const p = (
        await one(`select supplier_available_items($1, 'same name', 2, $2) p`, [
          twinSupplier.id,
          offset,
        ])
      ).p;
      total = Number(p.total);
      for (const r of p.rows) seen.push(r.id);
    }
    // 35 active 'Same Name' items, 30 listed, the archived one never offered
    assert(total === 5, `total ${total}`);
    assert(seen.length === 5 && new Set(seen).size === 5, `seen ${seen}`);
  },
);
await expect(
  "supplier_available_items matches LIKE wildcards literally",
  async () => {
    const pct = (
      await one(`select supplier_available_items($1, '100%', 50, 0) p`, [
        twinSupplier.id,
      ])
    ).p;
    assert(
      pct.rows.length === 1 && pct.rows[0].name === "100% Legit_Item",
      JSON.stringify(pct.rows),
    );
    const underscore = (
      await one(`select supplier_available_items($1, 'legi__item', 50, 0) p`, [
        twinSupplier.id,
      ])
    ).p;
    assert(Number(underscore.total) === 0, `'_' matched ${underscore.total}`);
  },
);
await asRole("authenticated", m1.id);
await expect("a member cannot call any 0082 read", async () => {
  for (const sql of [
    `select admin_submission_month_page('${bulkMonth}'::date, 25, 0)`,
    `select supplier_catalogue_page('${twinSupplier.id}', 25, 0)`,
    `select supplier_catalogue_groups(10, 0, 10)`,
    `select supplier_available_items('${twinSupplier.id}', null, 20, 0)`,
  ]) {
    const err = await callRolledBack(sql);
    assert(err?.code === "42501", `${sql} -> ${err?.message ?? "allowed"}`);
  }
});
await asRole("anon", null);
await expect("anon cannot call any 0082 read", async () => {
  for (const sql of [
    `select admin_submission_month_page('${bulkMonth}'::date, 25, 0)`,
    `select supplier_catalogue_page('${twinSupplier.id}', 25, 0)`,
    `select supplier_catalogue_groups(10, 0, 10)`,
    `select supplier_available_items('${twinSupplier.id}', null, 20, 0)`,
  ]) {
    const err = await callRolledBack(sql);
    assert(err?.code === "42501", `${sql} -> ${err?.message ?? "allowed"}`);
  }
});

await asRole(null);

// ── log retention (0081) ──────────────────────────────────────────────────
// activity_logs keeps 90 days, audit_logs 365. Both stay append-only for every
// caller; only app.purge_expired_logs() may delete, and only rows past their
// table's retention. The random sweep triggers are switched off while the
// fixture is built so a 2% sweep cannot delete a row mid-test.
console.log("\nLog retention (0081)");
await asRole(null);
await db.exec(`
  alter table activity_logs disable trigger activity_logs_sweep;
  alter table audit_logs disable trigger audit_logs_sweep;
  insert into activity_logs (verb, summary, created_at) values
    ('retention.old',    'expired',  now() - interval '100 days'),
    ('retention.edge',   'kept',     now() - interval '89 days'),
    ('retention.recent', 'kept',     now());
  insert into audit_logs (action, entity_type, created_at) values
    ('ORDER_CREATED', 'retention-old',    now() - interval '400 days'),
    ('ORDER_CREATED', 'retention-edge',   now() - interval '200 days'),
    ('ORDER_CREATED', 'retention-recent', now());
`);
const logCount = async (table, col, val) =>
  (await one(`select count(*)::int n from ${table} where ${col} = $1`, [val]))
    .n;

await expect(
  "an expired row cannot be deleted by an ordinary DELETE",
  async () => {
    const err = await callRolledBack(
      `delete from audit_logs where entity_type = 'retention-old'`,
    );
    assert(err !== null, "an audit row was deleted");
    assert(/append-only/i.test(err.message), `wrong refusal: ${err.message}`);
  },
);
await expect("UPDATE is refused, expired or not", async () => {
  for (const sql of [
    `update audit_logs set entity_type = 'x' where entity_type = 'retention-old'`,
    `update activity_logs set summary = 'x' where verb = 'retention.old'`,
  ]) {
    const err = await callRolledBack(sql);
    assert(err !== null, "a log row was updated");
    assert(/append-only/i.test(err.message), `wrong refusal: ${err.message}`);
  }
});
await expect(
  "a hand-set purge flag still cannot delete a row inside its retention",
  async () => {
    await db.exec("begin");
    try {
      await db.query(`select set_config('app.purging_logs', 'on', true)`);
      let refused = null;
      try {
        await db.query(
          `delete from audit_logs where entity_type = 'retention-edge'`,
        );
      } catch (err) {
        refused = err;
      }
      assert(refused !== null, "a 200-day-old audit row was deleted");
      assert(/append-only/i.test(refused.message), refused.message);
    } finally {
      await db.exec("rollback");
    }
  },
);
await asRole("authenticated", admin.id);
await expectThrows(
  "a signed-in Super Admin cannot call the purge directly",
  () => db.query(`select app.purge_expired_logs()`),
  "permission denied",
);
await asRole(null);
await expect(
  "the purge removes only rows past each table's retention",
  async () => {
    const r = (await one(`select app.purge_expired_logs() r`)).r;
    assert(r.activity === 1 && r.audit === 1, JSON.stringify(r));
    assert(
      (await logCount("activity_logs", "verb", "retention.old")) === 0,
      "old activity survived",
    );
    assert(
      (await logCount("activity_logs", "verb", "retention.edge")) === 1,
      "89-day activity was purged",
    );
    assert(
      (await logCount("activity_logs", "verb", "retention.recent")) === 1,
      "recent activity was purged",
    );
    assert(
      (await logCount("audit_logs", "entity_type", "retention-old")) === 0,
      "400-day audit survived",
    );
    assert(
      (await logCount("audit_logs", "entity_type", "retention-edge")) === 1,
      "200-day audit was purged (audit keeps a year)",
    );
    assert(
      (await logCount("audit_logs", "entity_type", "retention-recent")) === 1,
      "recent audit was purged",
    );
  },
);
await expect(
  "the purge is bounded per run and idempotent once clear",
  async () => {
    await db.exec(`
    insert into activity_logs (verb, summary, created_at)
    select 'retention.bulk', 'expired', now() - interval '120 days' from generate_series(1, 5);
  `);
    const runs = [];
    for (let i = 0; i < 4; i++) {
      runs.push((await one(`select app.purge_expired_logs(2) r`)).r.activity);
    }
    assert(runs.join() === "2,2,1,0", `batches ${runs.join()}`);
    assert(
      (await logCount("activity_logs", "verb", "retention.bulk")) === 0,
      "bulk rows survived",
    );
  },
);
await expect("every insert path sweeps on both tables", async () => {
  const r = await one(
    `select count(*)::int n from pg_trigger
     where tgname in ('activity_logs_sweep', 'audit_logs_sweep') and tgenabled = 'D'`,
  );
  assert(
    r.n === 2,
    `expected both sweep triggers present (disabled by this test), got ${r.n}`,
  );
  await db.exec(`
    alter table activity_logs enable trigger activity_logs_sweep;
    alter table audit_logs enable trigger audit_logs_sweep;
  `);
  const on = await one(
    `select count(*)::int n from pg_trigger
     where tgname in ('activity_logs_sweep', 'audit_logs_sweep') and tgenabled = 'O'`,
  );
  assert(on.n === 2, `sweep triggers not enabled: ${on.n}`);
});

// ── upgrade path ──────────────────────────────────────────────────────────
// A clean install proves the files compose; it does not prove an existing
// database survives them. Build the BASE branch's schema from the base
// branch's own copies of its migrations, put real rows in it, then apply only
// the migrations that are new on this branch — twice: once in version order
// (`supabase db push --include-all`) and once skipping the out-of-order 0068,
// which is what a database that reached the base tip without it would do.
console.log("\nUpgrade path");
const baseRef = resolveUpgradeBase();
if (!baseRef) {
  console.log(
    "  - SKIPPED: no git base ref (origin/main, main or BASE_REF) — upgrade path unverified",
  );
} else {
  const baseFiles = gitOut([
    "ls-tree",
    "--name-only",
    baseRef.commit,
    "supabase/migrations/",
  ])
    .split("\n")
    .filter((f) => f.endsWith(".sql"))
    .map((f) => f.split("/").pop())
    .sort();
  const newFiles = files.filter((f) => !baseFiles.includes(f));
  console.log(
    `  base ${baseRef.ref} (${baseRef.commit.slice(0, 8)}): ${baseFiles.length} migrations; new: ${newFiles.join(", ") || "none"}`,
  );

  for (const [label, applied] of [
    ["in version order", newFiles],
    ["skipping 0068", newFiles.filter((f) => !f.startsWith("0068_"))],
  ]) {
    await expect(`upgrade from the base schema (${label})`, async () => {
      const up = await PGlite.create();
      try {
        await bootstrapAuthStub(up);
        for (const f of baseFiles) {
          await up.exec(
            gitOut(["show", `${baseRef.commit}:supabase/migrations/${f}`], {
              raw: true,
            }),
          );
        }
        const upOne = async (sql, params) =>
          (await up.query(sql, params)).rows[0];
        const as = async (role, sub) => {
          await up.exec(`reset role;`);
          await up.exec(
            `select set_config('request.jwt.claim.sub', '${sub ?? ""}', false);`,
          );
          if (role) await up.exec(`set role ${role};`);
        };

        // existing data, written through the base branch's own RPCs
        const u = await upOne(
          `insert into auth.users (email) values ('up@test') returning id`,
        );
        const a = await upOne(
          `insert into auth.users (email) values ('upadmin@test') returning id`,
        );
        await up.query(
          `insert into members (user_id, username, display_name, role, status) values
           ($1, 'up_member', 'Up Member', 'MEMBER', 'ACTIVE'),
           ($2, 'up_admin', 'Up Admin', 'SUPER_ADMIN', 'ACTIVE')`,
          [u.id, a.id],
        );
        const upAdmin = await upOne(
          `select id from members where user_id = $1`,
          [a.id],
        );
        const upItem = await upOne(
          `insert into items (name, category, unit, price) values ('Up Item', 'AMMO', 'ROUND', 3) returning id`,
        );
        await as("authenticated", u.id);
        const oldOrder = await upOne(
          `select * from create_order($1::jsonb, null)`,
          [JSON.stringify([{ item_id: upItem.id, quantity: 2 }])],
        );
        const upMt = (
          await up.query(`select id from submission_material_types`)
        ).rows;
        await upOne(
          `select * from submit_material_submission($1::jsonb, null, null, $2::uuid)`,
          [
            JSON.stringify(
              upMt.map((r) => ({ material_type_id: r.id, quantity: 5 })),
            ),
            upAdmin.id,
          ],
        );
        await as(null);

        for (const f of applied) {
          await up.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
        }

        const gone = await upOne(
          `select count(*)::int n from pg_proc where proname = 'create_distributable_item'`,
        );
        assert(gone.n === 0, "create_distributable_item survived the upgrade");
        const kept = await upOne(
          `select total, status from orders where id = $1`,
          [oldOrder.id],
        );
        assert(
          Number(kept.total) === 6 && kept.status === "PENDING",
          JSON.stringify(kept),
        );

        // The quota must count the post-upgrade order. Compare before/after rather
        // than expecting 1: once this branch is merged the base schema already
        // has 0079, so the pre-upgrade order was counted too.
        const quotaHits = async () =>
          (
            await upOne(
              `select coalesce((
                 select hits from member_action_throttle m
                 join members x on x.id = m.member_id
                 where x.user_id = $1 and action = 'order:create'
               ), 0) as hits`,
              [u.id],
            )
          ).hits;
        const hitsBefore = await quotaHits();

        await as("authenticated", u.id);
        const next = await upOne(
          `select * from create_order($1::jsonb, null)`,
          [JSON.stringify([{ item_id: upItem.id, quantity: 1 }])],
        );
        assert(
          Number(next.total) === 3,
          `post-upgrade order total ${next.total}`,
        );
        const hist = (await upOne(`select my_submission_history() p`)).p;
        assert(Number(hist.total) === 1, `history total ${hist.total}`);
        await as("authenticated", a.id);
        const grid = (
          await upOne(
            `select admin_submission_month(date_trunc('month', current_date)::date) p`,
          )
        ).p;
        assert(
          grid.counts.pending === 1,
          `grid ${JSON.stringify(grid.counts)}`,
        );
        const paged = (
          await upOne(
            `select admin_submission_month_page(date_trunc('month', current_date)::date, 25, 0) p`,
          )
        ).p;
        assert(
          JSON.stringify(paged.counts) === JSON.stringify(grid.counts) &&
            paged.rows.length === grid.rows.length,
          `paged grid ${JSON.stringify(paged.counts)}`,
        );
        await as("service_role", null);
        const w = await upOne(
          `select hit_auth_throttle('up:key', 2, 60, 60) w`,
        );
        assert(Number(w.w) === 0, `throttle ${w.w}`);
        await as(null);
        const hitsAfter = await quotaHits();
        assert(
          hitsAfter === hitsBefore + 1,
          `quota after upgrade ${hitsBefore} -> ${hitsAfter}`,
        );
      } finally {
        await up.close();
      }
    });
  }
}

printSummaryAndExit();

/** git stdout, or null on failure. `raw` keeps file contents untrimmed. */
function gitOut(args, { raw = false } = {}) {
  const r = spawnSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) return null;
  return raw ? r.stdout : r.stdout.trim();
}

/** Same base resolution as scripts/check-migrations.mjs: the fork point. */
function resolveUpgradeBase() {
  const ciBase = process.env.GITHUB_BASE_REF
    ? `origin/${process.env.GITHUB_BASE_REF}`
    : null;
  for (const ref of [process.env.BASE_REF, ciBase, "origin/main", "main"]) {
    if (!ref) continue;
    if (!gitOut(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]))
      continue;
    const commit = gitOut(["merge-base", "HEAD", ref]);
    if (commit) return { ref, commit };
  }
  return null;
}

function printSummaryAndExit() {
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}
