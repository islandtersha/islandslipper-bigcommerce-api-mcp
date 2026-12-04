import { test } from "node:test";
import assert from "node:assert/strict";

import { checkWriteRequest, createBcWrite, BC_WRITE_BLOCKED } from "../src/lib/bc-write.js";

const TOKEN = "tok_SECRET_should_never_appear";
const ENV = { BC_STORE_HASH: "abc123", BC_ORDERS_WRITE_TOKEN: TOKEN };

/** A fetch that records every call. Any call reaching it in a "blocked" test is a failure. */
function recordingFetch(responder = () => new Response("{}", { status: 200 })) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, ...init });
    return responder(url, init, calls.length);
  };
  f.calls = calls;
  return f;
}

async function expectBlocked(method, path, body) {
  const f = recordingFetch();
  const bcWrite = createBcWrite(ENV, { fetchImpl: f, sleepImpl: async () => {} });
  await assert.rejects(bcWrite(method, path, body), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.code, BC_WRITE_BLOCKED);
    assert.match(err.message, /403 Forbidden by bcWrite allowlist/);
    assert.ok(!err.message.includes(TOKEN));
    return true;
  });
  assert.equal(f.calls.length, 0, `${method} ${path} reached fetch`);
}

// --- The required blocked cases --------------------------------------------

test("blocks a refund", async () => {
  await expectBlocked("POST", "/v3/orders/53115/payment_actions/refunds", { items: [] });
  await expectBlocked("POST", "/v3/orders/payment_actions/refunds", {});
  await expectBlocked("GET", "/v3/orders/53115/payment_actions/refunds");
  await expectBlocked("GET", "/v3/orders/refunds");
});

test("blocks a refund quote", async () => {
  await expectBlocked("POST", "/v3/orders/53115/payment_actions/refund_quotes", { items: [] });
  await expectBlocked("POST", "/v3/orders/payment_actions/refund_quotes", {});
});

test("blocks a void", async () => {
  await expectBlocked("POST", "/v3/orders/53115/payment_actions/void");
  await expectBlocked("POST", "/v3/orders/53115/payment_actions/void", {});
});

test("blocks every DELETE, even on allowlisted paths", async () => {
  await expectBlocked("DELETE", "/v2/orders/53115");
  await expectBlocked("DELETE", "/v2/orders");
  await expectBlocked("delete", "/v2/orders/53115/shipments/1");
});

test("blocks a PUT with extra keys (status_id 4 + refunded_amount)", async () => {
  await expectBlocked("PUT", "/v2/orders/53115", { status_id: 4, refunded_amount: "10.00" });
  await expectBlocked("PUT", "/v2/orders/53115", { staff_notes: "W1203-1", billing_address: {} });
  await expectBlocked("PUT", "/v2/orders/53115", { status_id: 11, products: [] });
});

// --- Other things the wrapper refuses --------------------------------------

test("blocks payment actions other than capture, and encoded tricks", async () => {
  await expectBlocked("POST", "/v3/orders/53115/payment_actions/cancel");
  await expectBlocked("POST", "/v3/orders/53115/payment_actions");
  await expectBlocked("POST", "/v3/orders/53115/payment_actions/capture/../refunds");
  await expectBlocked("POST", "/v3/orders/53115/payment_actions/%72efunds");
  await expectBlocked("POST", "/v3/orders/53115/payment_actions%2Fvoid");
  await expectBlocked("GET", "/v2/orders/53115?include=refunds");
});

test("PUT may only set status_id 11, and staff_notes must be a string", async () => {
  await expectBlocked("PUT", "/v2/orders/53115", { status_id: 4 }); // Refunded
  await expectBlocked("PUT", "/v2/orders/53115", { status_id: 5 }); // Cancelled
  await expectBlocked("PUT", "/v2/orders/53115", { status_id: "11" });
  await expectBlocked("PUT", "/v2/orders/53115", { staff_notes: 5 });
  await expectBlocked("PUT", "/v2/orders/53115", {});
  await expectBlocked("PUT", "/v2/orders/53115", [{ status_id: 11 }]);
  await expectBlocked("PUT", "/v2/orders/53115/products/1", { staff_notes: "x" });
});

test("blocks capture with a body (no partial captures)", async () => {
  await expectBlocked("POST", "/v3/orders/53115/payment_actions/capture", { amount: 5 });
});

test("blocks anything not on the allowlist", async () => {
  for (const [m, p] of [
    ["GET", "/v2/orders"],
    ["GET", "/v2/orders/53115/coupons"], // dropped from get_order_details, so not allowlisted
    ["GET", "/v3/catalog/products"],
    ["GET", "/v2/customers/1"],
    ["POST", "/v2/orders"],
    ["POST", "/v2/orders/53115/shipments"],
    ["PUT", "/v3/orders/53115"],
    ["PATCH", "/v2/orders/53115"],
    ["GET", "https://evil.example/v2/orders/1"],
    ["GET", "/v2/orders/0"],
    ["GET", "/v2/orders/abc"],
    ["GET", "/v2/orders/1/"],
  ]) {
    await expectBlocked(m, p);
  }
});

// --- Allowed requests -------------------------------------------------------

test("allows exactly the six allowlisted requests", () => {
  assert.equal(checkWriteRequest("GET", "/v2/orders/53115").ok, true);
  assert.equal(checkWriteRequest("GET", "/v2/orders/53115/products").ok, true);
  assert.equal(checkWriteRequest("GET", "/v2/orders/53115/shipping_addresses").ok, true);
  assert.equal(checkWriteRequest("GET", "/v3/orders/53115/transactions").ok, true);
  assert.equal(checkWriteRequest("PUT", "/v2/orders/53115", { staff_notes: "W1203-4" }).ok, true);
  assert.equal(checkWriteRequest("PUT", "/v2/orders/53115", { status_id: 11 }).ok, true);
  assert.equal(checkWriteRequest("POST", "/v3/orders/53115/payment_actions/capture").ok, true);
  assert.equal(checkWriteRequest("POST", "/v3/orders/53115/payment_actions/capture", {}).ok, true);
});

test("sends the token only in the X-Auth-Token header and builds the store URL", async () => {
  const f = recordingFetch(() => new Response(JSON.stringify({ id: 53115 }), { status: 200 }));
  const bcWrite = createBcWrite(ENV, { fetchImpl: f, sleepImpl: async () => {} });
  const out = await bcWrite("GET", "/v2/orders/53115");
  assert.deepEqual(out, { id: 53115 });
  assert.equal(f.calls[0].url, "https://api.bigcommerce.com/stores/abc123/v2/orders/53115");
  assert.equal(f.calls[0].headers["X-Auth-Token"], TOKEN);
  assert.equal(f.calls[0].body, undefined);
});

test("errors never include the token", async () => {
  const f = recordingFetch(() => new Response("bad token", { status: 401 }));
  const bcWrite = createBcWrite(ENV, { fetchImpl: f, sleepImpl: async () => {} });
  await assert.rejects(bcWrite("GET", "/v2/orders/1"), (e) => !e.message.includes(TOKEN) && e.status === 401);
});

test("missing token is a clear error that does not fall back to BC_ACCESS_TOKEN", () => {
  assert.throws(
    () => createBcWrite({ BC_STORE_HASH: "abc", BC_ACCESS_TOKEN: "read-token" }),
    /BC_ORDERS_WRITE_TOKEN/
  );
});

test("429 waits for X-Rate-Limit-Time-Reset-Ms and resends; other errors are not retried", async () => {
  const waits = [];
  const f = recordingFetch((_u, _i, n) =>
    n === 1
      ? new Response("", { status: 429, headers: { "X-Rate-Limit-Time-Reset-Ms": "750" } })
      : new Response("{}", { status: 200 })
  );
  const bcWrite = createBcWrite(ENV, { fetchImpl: f, sleepImpl: async (ms) => waits.push(ms), gapMs: 0 });
  await bcWrite("PUT", "/v2/orders/1", { status_id: 11 });
  assert.equal(f.calls.length, 2);
  assert.ok(waits.includes(750));

  const f2 = recordingFetch(() => new Response("oops", { status: 500 }));
  const bcWrite2 = createBcWrite(ENV, { fetchImpl: f2, sleepImpl: async () => {} });
  await assert.rejects(bcWrite2("POST", "/v3/orders/1/payment_actions/capture"), /HTTP 500/);
  assert.equal(f2.calls.length, 1, "a write that may have succeeded must not be retried");
});
