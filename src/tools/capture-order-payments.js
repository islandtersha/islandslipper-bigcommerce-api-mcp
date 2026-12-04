/**
 * capture_order_payments — capture authorized payments, one order at a time.
 *
 * For each order: re-read the order and its transactions, then capture only if
 *   payment_status is "authorized", status is 11/9/8/3, expected_amount equals
 *   total_inc_tax to the cent, and there is no refund (or void/capture) on it.
 * Full authorized amount only: the capture request has no body, and bcWrite
 * rejects one that does.
 *
 * Requests (bcWrite): GET /v2/orders/{id}, GET /v3/orders/{id}/transactions,
 * and live POST /v3/orders/{id}/payment_actions/capture. 3 per order, so
 * MAX_CAPTURES = 12 stays under the 45-request cap.
 *
 * Defaults to dry_run=true. A failed capture is never retried (it may have gone
 * through). After a capture BC sets payment_status to "capture pending"; that
 * is reported as the result without polling.
 */

import { createBcWrite } from "../lib/bc-write.js";
import {
  captureEligibility,
  centsToString,
  isUnsupportedCaptureError,
  hasWriteLog,
  appendWriteLog,
} from "../lib/web-orders.js";
import { isOrderId, stopReason } from "./web-order-common.js";

export const MAX_CAPTURES = 12;
const TOOL = "capture_order_payments";

export function validateCaptures(captures) {
  if (!Array.isArray(captures) || captures.length === 0) {
    return { error: "captures must be a non-empty array of { order_id, expected_amount }." };
  }
  if (captures.length > MAX_CAPTURES) {
    return { error: `At most ${MAX_CAPTURES} captures per call (got ${captures.length}); split the batch.` };
  }
  const seen = new Set();
  for (const [i, c] of captures.entries()) {
    if (!c || typeof c !== "object" || !isOrderId(c.order_id)) return { error: `captures[${i}].order_id must be a positive integer.` };
    if (seen.has(c.order_id)) return { error: `order ${c.order_id} appears more than once.` };
    seen.add(c.order_id);
    if (typeof c.expected_amount !== "number" && typeof c.expected_amount !== "string") {
      return { error: `captures[${i}].expected_amount is required (the order total, e.g. 129.95).` };
    }
  }
  return { captures };
}

const executeFunction = async ({ captures, dry_run = true } = {}, { env }) => {
  const dryRun = dry_run !== false;
  const v = validateCaptures(captures);
  if (v.error) return { error: `${v.error} Nothing was captured.` };
  if (!dryRun && !hasWriteLog(env)) {
    return { error: "ORDER_WRITE_LOG_KV is not bound, so live captures are refused (every write must be logged). Nothing was captured." };
  }

  let bcWrite;
  try {
    bcWrite = createBcWrite(env);
  } catch (e) {
    return { error: e.message };
  }

  const results = [];
  let stopped = null;
  for (const { order_id, expected_amount } of v.captures) {
    if (stopped) {
      results.push({ order_id, result: "skipped", reason: `not processed: ${stopped}` });
      continue;
    }

    let order;
    let transactions;
    try {
      order = await bcWrite("GET", `/v2/orders/${order_id}`);
      const t = await bcWrite("GET", `/v3/orders/${order_id}/transactions`);
      transactions = (t && t.data) || [];
    } catch (e) {
      results.push({ order_id, result: "error", error_message: `Could not read the order: ${e.message}` });
      stopped = stopReason(e);
      continue;
    }

    const base = {
      order_id,
      payment_method: order.payment_method,
      status_id: order.status_id,
      payment_status_before: order.payment_status,
      total_inc_tax: order.total_inc_tax,
      expected_amount: String(expected_amount),
    };
    const elig = captureEligibility(order, transactions, expected_amount);
    if (!elig.ok) {
      results.push({ ...base, result: "skipped", reason: elig.reason });
      continue;
    }
    const amount = centsToString(elig.amount_cents);
    if (dryRun) {
      results.push({ ...base, result: "would_capture", amount });
      continue;
    }

    let entry;
    try {
      await bcWrite("POST", `/v3/orders/${order_id}/payment_actions/capture`);
      entry = { ...base, result: "capture pending", amount, payment_status_after: "capture pending" };
    } catch (e) {
      if (isUnsupportedCaptureError(e)) {
        entry = { ...base, result: "unsupported – capture manually", amount, error_message: e.message };
      } else {
        entry = {
          ...base,
          result: "error",
          amount,
          error_message: `${e.message}. Not retried: the capture may have gone through; check the order in BC admin.`,
        };
        stopped = stopReason(e);
      }
    }
    try {
      await appendWriteLog(env, {
        tool: TOOL,
        order_id,
        before: { payment_status: order.payment_status, amount },
        after: entry.result === "capture pending" ? { payment_status: "capture pending" } : null,
        result: entry.result,
      });
    } catch (e) {
      entry.log_error = `Write log append failed: ${e.message}`;
    }
    results.push(entry);
  }

  const sum = (r) => centsToString(r.reduce((s, x) => s + Math.round(Number(x.amount) * 100), 0));
  const would = results.filter((r) => r.result === "would_capture");
  const done = results.filter((r) => r.result === "capture pending");
  return {
    dry_run: dryRun,
    ...(dryRun
      ? { would_capture_count: would.length, would_capture_total: sum(would) }
      : { captured_count: done.length, captured_total: sum(done) }),
    skipped_count: results.filter((r) => r.result === "skipped").length,
    error_count: results.filter((r) => r.result === "error" || r.result.startsWith("unsupported")).length,
    subrequests_used: bcWrite.subrequestCount,
    results,
  };
};

const apiTool = {
  function: executeFunction,
  definition: {
    type: "function",
    function: {
      name: TOOL,
      description:
        `Capture authorized payments for up to ${MAX_CAPTURES} orders, one at a time, ONLY after explicit approval. ` +
        "For each order it re-reads the order and its transactions and captures only if payment_status is 'authorized', status_id is 11, 9, 8 or 3, expected_amount equals total_inc_tax to the cent, and the order has no refund (or void or earlier capture). Otherwise the order is skipped with a reason. " +
        "Always captures the full authorized amount; partial captures are impossible. If BC says the gateway can't capture through the API (e.g. Amazon Pay, cloned orders), the result is 'unsupported – capture manually' and it is not retried. A failed capture is never retried. " +
        "WRITE TOOL: defaults to dry_run=true, which returns what would be captured with amounts and a total. After a live capture BC sets payment_status to 'capture pending', which is reported as the result (no polling). Live captures are logged (see get_write_log). " +
        "Returns { dry_run, would_capture_count/would_capture_total or captured_count/captured_total, skipped_count, error_count, results: [{ order_id, payment_method, status_id, payment_status_before, total_inc_tax, expected_amount, amount?, result: 'would_capture'|'capture pending'|'skipped'|'unsupported – capture manually'|'error', reason?, error_message? }] }.",
      parameters: {
        type: "object",
        properties: {
          captures: {
            type: "array",
            description: `Orders to capture, 1 to ${MAX_CAPTURES}, each order once.`,
            items: {
              type: "object",
              properties: {
                order_id: { type: "integer", description: "BigCommerce order id." },
                expected_amount: { type: "number", description: "The order's total_inc_tax, e.g. 129.95. Must match to the cent." },
              },
              required: ["order_id", "expected_amount"],
            },
          },
          dry_run: { type: "boolean", description: "When true (default), list what would be captured without capturing." },
        },
        required: ["captures"],
      },
    },
  },
};

export { apiTool };
