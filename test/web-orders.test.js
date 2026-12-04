import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

import {
  normalizeStreet,
  addressKey,
  isKnownFraudAddress,
  orderFlags,
  planStaffNotes,
  captureEligibility,
  toCents,
  isUnsupportedCaptureError,
  logDays,
} from "../src/lib/web-orders.js";
import { apiTool as getOrderDetails, MAX_ORDERS } from "../src/tools/get-order-details.js";
import { apiTool as setStaffNotes } from "../src/tools/set-staff-notes.js";
import { apiTool as setOrderStatus } from "../src/tools/set-order-status.js";
import { apiTool as captureOrderPayments, MAX_CAPTURES } from "../src/tools/capture-order-payments.js";
import { apiTool as getWriteLog } from "../src/tools/get-write-log.js";
import { tools } from "../src/tools/index.js";

const TOKEN = "tok_SECRET_should_never_appear";

// --- Fake BigCommerce + KV ---------------------------------------------------

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function fakeKv() {
  const store = new Map();
  return {
    store,
    async put(k, v) {
      store.set(k, v);
    },
    async get(k, type) {
      const v = store.get(k);
      return v === undefined ? null : type === "json" ? JSON.parse(v) : v;
    },
    async list({ prefix }) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true };
    },
  };
}

/** Installs a fetch that serves orders from `db` and records calls. */
function installBc(db, { captureError } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = url.replace(/^https:\/\/api\.bigcommerce\.com\/stores\/[^/]+/, "");
    calls.push({ method: init.method, path, body: init.body, token: init.headers["X-Auth-Token"] });
    let m;
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s });
    if ((m = path.match(/^\/v2\/orders\/(\d+)$/))) {
      const o = db[m[1]];
      if (!o) return new Response("[]", { status: 404 });
      if (init.method === "PUT") {
        Object.assign(o.order, JSON.parse(init.body));
        return json(o.order);
      }
      return json(o.order);
    }
    if ((m = path.match(/^\/v2\/orders\/(\d+)\/products$/))) return json(db[m[1]].products);
    if ((m = path.match(/^\/v2\/orders\/(\d+)\/shipping_addresses$/))) return json(db[m[1]].shipping);
    if ((m = path.match(/^\/v3\/orders\/(\d+)\/transactions$/))) return json({ data: db[m[1]].transactions || [] });
    if ((m = path.match(/^\/v3\/orders\/(\d+)\/payment_actions\/capture$/))) {
      if (captureError) return new Response(captureError.body, { status: captureError.status });
      db[m[1]].order.payment_status = "capture pending";
      return json({ data: {} }, 201);
    }
    throw new Error(`unexpected ${init.method} ${path}`);
  };
  return calls;
}

const addr = (o = {}) => ({
  first_name: "Kai",
  last_name: "Lee",
  street_1: "1 Ala Moana Blvd",
  street_2: "",
  city: "Honolulu",
  state: "Hawaii",
  zip: "96814",
  country_iso2: "US",
  phone: "808",
  email: "k@example.com",
  ...o,
});

function orderRow(id, o = {}) {
  return {
    order: {
      id,
      date_created: "Wed, 02 Dec 2026 10:00:00 +0000",
      status_id: 7,
      status: "Awaiting Fulfillment",
      custom_status: "Order Received",
      payment_method: "Credit Card",
      payment_status: "authorized",
      total_inc_tax: "129.9500",
      refunded_amount: "0.0000",
      staff_notes: "",
      customer_message: "",
      geoip_country_iso2: "US",
      billing_address: addr(),
      ...o,
    },
    products: [
      {
        sku: "M-KAI-BRN-10",
        name: "Kai",
        quantity: 1,
        product_options: [
          { display_name: "Size", display_value: "10" },
          { display_name: "Ships", display_value: "In 4-6 weeks" },
        ],
      },
    ],
    shipping: [addr()],
    transactions: [{ event: "authorization", amount: 129.95 }],
  };
}

/** A bc client that fails the test if any tool uses the READ token client. */
const forbiddenBc = new Proxy({}, { get: () => { throw new Error("new tools must not use the BC_ACCESS_TOKEN client"); } });
const env = (kv = fakeKv()) => ({ BC_STORE_HASH: "abc123", BC_ORDERS_WRITE_TOKEN: TOKEN, BC_ACCESS_TOKEN: "read", ORDER_WRITE_LOG_KV: kv });
const run = (tool, args, e) => tool.function(args, { bc: forbiddenBc, env: e });

// --- Normalization and flags ------------------------------------------------

test("normalizeStreet treats apt/#/unit and st/ave/rd/blvd as equivalent", () => {
  assert.equal(normalizeStreet("1365 N. Washington Street,  Apartment 26"), "1365 n washington st 26");
  assert.equal(normalizeStreet("1365 n washington st #26"), "1365 n washington st 26");
  assert.equal(normalizeStreet("1365 N Washington St Unit 26"), "1365 n washington st 26");
  assert.equal(normalizeStreet("5 Kapiolani Boulevard"), normalizeStreet("5 kapiolani blvd"));
  assert.equal(normalizeStreet("9 Pali Road"), normalizeStreet("9 pali rd"));
  assert.equal(normalizeStreet("2 Kalakaua Avenue"), normalizeStreet("2 kalakaua ave"));
});

test("addressKey compares street_1+street_2+city+zip (ZIP+4 = ZIP)", () => {
  const a = { street_1: "1 Ala Moana Blvd", street_2: "Apt 5", city: "Honolulu", zip: "96814" };
  const b = { street_1: "1 ala moana boulevard #5", street_2: "", city: " honolulu ", zip: "96814-1234" };
  assert.equal(addressKey(a), addressKey(b));
});

test("known fraud address matches common spellings and nothing nearby", () => {
  assert.ok(isKnownFraudAddress({ street_1: "1365 N Washington St Apt 26", city: "Denver", state: "Colorado", zip: "80203" }));
  assert.ok(isKnownFraudAddress({ street_1: "1365 North Washington Street", street_2: "#26", city: "DENVER", zip: "80203" }));
  assert.ok(isKnownFraudAddress({ street_1: "1365 n. washington st.", street_2: "Apartment 26", city: "Denver", zip: "80203-0000" }));
  assert.ok(!isKnownFraudAddress({ street_1: "1365 N Washington St Apt 27", city: "Denver", zip: "80203" }));
  assert.ok(!isKnownFraudAddress({ street_1: "1365 N Washington St Apt 26", city: "Denver", zip: "80204" }));
});

test("orderFlags: triangle, bill_ship_differ, has_note", () => {
  const base = orderRow(1).order;
  assert.deepEqual(orderFlags(base, [addr()]), { triangle: false, bill_ship_differ: false, known_fraud_address: false, has_note: false });
  assert.equal(orderFlags({ ...base, geoip_country_iso2: "CA" }, [addr()]).triangle, true);
  assert.equal(orderFlags({ ...base, geoip_country_iso2: "" }, [addr()]).triangle, null);
  assert.equal(orderFlags(base, [addr({ street_1: "1 Ala Moana Boulevard" })]).bill_ship_differ, false);
  assert.equal(orderFlags(base, [addr({ street_1: "2 Ala Moana Blvd" })]).bill_ship_differ, true);
  assert.equal(orderFlags({ ...base, customer_message: "gift" }, []).has_note, true);
  assert.equal(orderFlags({ ...base, staff_notes: "  " }, []).has_note, false);
});

// --- Staff notes rules ------------------------------------------------------

test("planStaffNotes: set when empty, prepend otherwise, never rewrite a W tag", () => {
  assert.deepEqual(planStaffNotes("", "W1203-7"), { action: "set", before: "", after: "W1203-7" });
  assert.deepEqual(planStaffNotes(null, "W1203-7"), { action: "set", before: "", after: "W1203-7" });
  assert.deepEqual(planStaffNotes("call before shipping\nline 2", "W1203-7"), {
    action: "prepend",
    before: "call before shipping\nline 2",
    after: "W1203-7\r\n\r\ncall before shipping\nline 2",
  });
  assert.deepEqual(planStaffNotes("W1202-15\r\n\r\nold", "W1203-7"), {
    action: "already_tagged",
    before: "W1202-15\r\n\r\nold",
    existing_tag: "W1202-15",
  });
  // "Wholesale" is not a W tag.
  assert.equal(planStaffNotes("Wholesale order", "W1203-7").action, "prepend");
});

// --- Capture rules ----------------------------------------------------------

test("captureEligibility covers every skip reason", () => {
  const o = { ...orderRow(1).order, status_id: 11 };
  const auth = [{ event: "authorization" }];
  assert.deepEqual(captureEligibility(o, auth, 129.95), { ok: true, amount_cents: 12995 });
  assert.match(captureEligibility({ ...o, payment_status: "captured" }, auth, 129.95).reason, /not "authorized"/);
  assert.match(captureEligibility({ ...o, status_id: 7 }, auth, 129.95).reason, /capture needs/);
  for (const s of [9, 8, 3]) assert.equal(captureEligibility({ ...o, status_id: s }, auth, 129.95).ok, true);
  assert.match(captureEligibility(o, auth, 129.94).reason, /does not match/);
  assert.match(captureEligibility(o, auth, "abc").reason, /not a number/);
  assert.match(captureEligibility({ ...o, refunded_amount: "5.00" }, auth, 129.95).reason, /refund/);
  assert.match(captureEligibility(o, [...auth, { event: "refund" }], 129.95).reason, /refund/);
  assert.match(captureEligibility(o, [...auth, { event: "void" }], 129.95).reason, /voided/);
  assert.equal(toCents("129.9500"), 12995);
  assert.equal(toCents(0.1 + 0.2), 30);
});

test("isUnsupportedCaptureError recognizes gateway-not-supported messages", () => {
  assert.ok(isUnsupportedCaptureError({ message: "HTTP 422", body: '{"title":"The payment gateway does not support this action"}' }));
  assert.ok(isUnsupportedCaptureError({ message: "Capture is not available for this order" }));
  assert.ok(!isUnsupportedCaptureError({ message: "HTTP 500: Internal error" }));
});

// --- Tools end to end against the fake ---------------------------------------

test("get_order_details: 3 allowlisted GETs per order, shaped output, write token only", async () => {
  const db = {
    53115: orderRow(53115, { customer_message: "Aloha", geoip_country_iso2: "JP" }),
    53127: orderRow(53127),
  };
  db[53127].shipping = [addr({ street_1: "1365 N Washington St", street_2: "Apt 26", city: "Denver", state: "Colorado", zip: "80203" })];
  const calls = installBc(db);
  const out = await run(getOrderDetails, { order_ids: [53115, 53127, 99999] }, env());
  assert.equal(calls.length, 7); // 3 + 3 + the one failing GET
  assert.ok(calls.every((c) => c.method === "GET" && c.token === TOKEN));
  const [a, b, c] = out.orders;
  assert.deepEqual(a.line_items[0].product_options, { Size: "10", Ships: "In 4-6 weeks" });
  assert.equal(a.billing_address.name, "Kai Lee");
  assert.deepEqual(a.flags, { triangle: true, bill_ship_differ: false, known_fraud_address: false, has_note: true });
  assert.equal(b.flags.known_fraud_address, true);
  assert.equal(b.flags.bill_ship_differ, true);
  assert.match(c.error, /HTTP 404/);
  assert.equal(out.errors, 1);
  assert.ok(!JSON.stringify(out).includes(TOKEN));
});

test("get_order_details enforces the batch limit", async () => {
  const out = await run(getOrderDetails, { order_ids: Array.from({ length: MAX_ORDERS + 1 }, (_, i) => i + 1) }, env());
  assert.match(out.error, /At most 14/);
});

test("set_staff_notes: dry run writes nothing; live prepends, verifies, logs", async () => {
  const db = { 53115: orderRow(53115, { staff_notes: "Customer called re size" }) };
  const kv = fakeKv();
  let calls = installBc(db);
  const dry = await run(setStaffNotes, { order_id: 53115, web_tag: "W1203-7" }, env(kv));
  assert.equal(dry.result, "would_update");
  assert.equal(dry.after, "W1203-7\r\n\r\nCustomer called re size");
  assert.ok(calls.every((c) => c.method === "GET"));
  assert.equal(kv.store.size, 0);

  calls = installBc(db);
  const live = await run(setStaffNotes, { order_id: 53115, web_tag: "W1203-7", dry_run: false }, env(kv));
  assert.equal(live.result, "updated");
  assert.deepEqual(JSON.parse(calls.find((c) => c.method === "PUT").body), { staff_notes: "W1203-7\r\n\r\nCustomer called re size" });
  assert.equal(kv.store.size, 1);
  const entry = JSON.parse([...kv.store.values()][0]);
  assert.equal(entry.tool, "set_staff_notes");
  assert.equal(entry.before, "Customer called re size");

  // Second run: already tagged, no write.
  calls = installBc(db);
  const again = await run(setStaffNotes, { order_id: 53115, web_tag: "W1203-8", dry_run: false }, env(kv));
  assert.equal(again.result, "already_tagged");
  assert.equal(again.existing_tag, "W1203-7");
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("set_staff_notes rejects bad tags and refuses live writes without the log", async () => {
  installBc({});
  assert.match((await run(setStaffNotes, { order_id: 1, web_tag: "W123-1" }, env())).error, /must match/);
  assert.match((await run(setStaffNotes, { order_id: 1, web_tag: "W1203-1000" }, env())).error, /must match/);
  const noLog = { ...env(), ORDER_WRITE_LOG_KV: undefined };
  assert.match((await run(setStaffNotes, { order_id: 1, web_tag: "W1203-1", dry_run: false }, noLog)).error, /ORDER_WRITE_LOG_KV/);
});

test("set_order_status: only 7 -> 11, refuses anything else, logs live writes", async () => {
  const db = { 53115: orderRow(53115), 53127: orderRow(53127, { status_id: 11, custom_status: "In Production" }) };
  const kv = fakeKv();
  let calls = installBc(db);
  assert.equal((await run(setOrderStatus, { order_id: 53115 }, env(kv))).result, "would_update");
  assert.ok(calls.every((c) => c.method === "GET"));

  const refused = await run(setOrderStatus, { order_id: 53127, dry_run: false }, env(kv));
  assert.equal(refused.result, "refused");
  assert.equal(refused.before.status_id, 11);

  calls = installBc(db);
  const live = await run(setOrderStatus, { order_id: 53115, dry_run: false, status_id: 5 }, env(kv));
  assert.equal(live.result, "updated");
  assert.deepEqual(JSON.parse(calls.find((c) => c.method === "PUT").body), { status_id: 11 }); // extra arg ignored
  assert.equal(kv.store.size, 1);
  assert.ok(!("status_id" in setOrderStatus.definition.function.parameters.properties));
});

test("capture_order_payments: dry run lists amounts and total, skips with reasons", async () => {
  const db = {
    53115: orderRow(53115, { status_id: 11 }),
    53127: orderRow(53127, { status_id: 7 }),
    53128: orderRow(53128, { status_id: 11, total_inc_tax: "50.0000" }),
  };
  const calls = installBc(db);
  const out = await run(
    captureOrderPayments,
    { captures: [{ order_id: 53115, expected_amount: 129.95 }, { order_id: 53127, expected_amount: 129.95 }, { order_id: 53128, expected_amount: 50 }] },
    env()
  );
  assert.equal(out.would_capture_count, 2);
  assert.equal(out.would_capture_total, "179.95");
  assert.equal(out.results[1].result, "skipped");
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("capture_order_payments live: captures, reports capture pending, logs; unsupported is not retried", async () => {
  const db = { 53115: orderRow(53115, { status_id: 11 }) };
  const kv = fakeKv();
  let calls = installBc(db);
  const out = await run(captureOrderPayments, { captures: [{ order_id: 53115, expected_amount: "129.95" }], dry_run: false }, env(kv));
  assert.equal(out.results[0].result, "capture pending");
  assert.equal(out.captured_total, "129.95");
  const post = calls.filter((c) => c.method === "POST");
  assert.equal(post.length, 1);
  assert.equal(post[0].body, undefined); // no amount: full capture only
  assert.equal(kv.store.size, 1);

  const db2 = { 53127: orderRow(53127, { status_id: 11, payment_method: "Amazon Pay" }) };
  calls = installBc(db2, { captureError: { status: 422, body: '{"title":"The payment gateway does not support this action"}' } });
  const out2 = await run(captureOrderPayments, { captures: [{ order_id: 53127, expected_amount: 129.95 }], dry_run: false }, env(fakeKv()));
  assert.equal(out2.results[0].result, "unsupported – capture manually");
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});

test("capture_order_payments: a 500 on capture is reported, not retried, and the next order still runs", async () => {
  const db = { 1: orderRow(1, { status_id: 11 }), 2: orderRow(2, { status_id: 11 }) };
  const calls = installBc(db, { captureError: { status: 500, body: "gateway timeout" } });
  const out = await run(
    captureOrderPayments,
    { captures: [{ order_id: 1, expected_amount: 129.95 }, { order_id: 2, expected_amount: 129.95 }], dry_run: false },
    env()
  );
  assert.equal(out.results[0].result, "error");
  assert.match(out.results[0].error_message, /Not retried/);
  assert.equal(out.results[1].result, "error");
  assert.equal(calls.filter((c) => c.method === "POST").length, 2);
});

test("capture_order_payments enforces the batch limit and unique orders", async () => {
  const many = Array.from({ length: MAX_CAPTURES + 1 }, (_, i) => ({ order_id: i + 1, expected_amount: 1 }));
  assert.match((await run(captureOrderPayments, { captures: many }, env())).error, /At most 12/);
  const dup = [{ order_id: 1, expected_amount: 1 }, { order_id: 1, expected_amount: 1 }];
  assert.match((await run(captureOrderPayments, { captures: dup }, env())).error, /more than once/);
});

test("get_write_log returns entries since a date, oldest first", async () => {
  const kv = fakeKv();
  const db = { 7: orderRow(7) };
  installBc(db);
  await run(setOrderStatus, { order_id: 7, dry_run: false }, env(kv));
  const out = await run(getWriteLog, { since_date: logDays("2026-12-01").days[0] }, env(kv));
  assert.equal(out.count, 1);
  assert.deepEqual(Object.keys(out.entries[0]).sort(), ["after", "before", "order_id", "result", "timestamp", "tool"]);
  assert.match((await run(getWriteLog, { since_date: "12/01/2026" }, env(kv))).error, /YYYY-MM-DD/);
});

// --- Structural guarantees ----------------------------------------------------

test("no refund, void, cancel, delete or line-item tool exists", () => {
  // get_refunds_summary is the existing read-only report (read token, GETs only).
  const names = tools.map((t) => t.definition.function.name).filter((n) => n !== "get_refunds_summary");
  assert.ok(!names.some((n) => /refund|void|cancel|delete|line_item/i.test(n)), names.join(", "));
});

test("BC_ORDERS_WRITE_TOKEN is read only in src/lib/bc-write.js", () => {
  const files = [
    ...readdirSync("src").filter((f) => f.endsWith(".js")).map((f) => `src/${f}`),
    ...readdirSync("src/lib").map((f) => `src/lib/${f}`),
    ...readdirSync("src/tools").map((f) => `src/tools/${f}`),
  ];
  const users = files.filter((f) => /BC_ORDERS_WRITE_TOKEN/.test(readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").replace(/"[^"]*BC_ORDERS_WRITE_TOKEN[^"]*"/g, "")));
  assert.deepEqual(users, ["src/lib/bc-write.js"]);
});

test("the new tools never call fetch directly", () => {
  for (const f of ["get-order-details", "set-staff-notes", "set-order-status", "capture-order-payments", "get-write-log", "web-order-common"]) {
    assert.ok(!/\bfetch\(/.test(readFileSync(`src/tools/${f}.js`, "utf8")), f);
  }
});
