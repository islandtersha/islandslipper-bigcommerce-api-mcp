/**
 * set_order_status — the one allowed status move: 7 (Order Received) -> 11 (In Production).
 *
 * Takes no status argument. Reads the order first and refuses unless status_id is 7.
 * Requests (bcWrite): GET /v2/orders/{id}; live also PUT { status_id: 11 } and a read-back GET.
 * Defaults to dry_run=true. A live write is logged to ORDER_WRITE_LOG_KV.
 */

import { createBcWrite } from "../lib/bc-write.js";
import { STATUS, hasWriteLog, appendWriteLog } from "../lib/web-orders.js";
import { isOrderId } from "./web-order-common.js";

const TOOL = "set_order_status";

const executeFunction = async ({ order_id, dry_run = true } = {}, { env }) => {
  const dryRun = dry_run !== false;
  if (!isOrderId(order_id)) return { error: "order_id must be a positive integer." };
  if (!dryRun && !hasWriteLog(env)) {
    return { error: "ORDER_WRITE_LOG_KV is not bound, so live writes are refused (every write must be logged). Nothing was written." };
  }

  let bcWrite;
  try {
    bcWrite = createBcWrite(env);
  } catch (e) {
    return { error: e.message };
  }

  let order;
  try {
    order = await bcWrite("GET", `/v2/orders/${order_id}`);
  } catch (e) {
    return { error: `Could not read order ${order_id}: ${e.message}. Nothing was written.` };
  }

  const before = { status_id: order.status_id, status: order.custom_status || order.status };
  const after = { status_id: STATUS.IN_PRODUCTION, status: "In Production" };
  const base = { order_id, dry_run: dryRun, before };

  if (Number(order.status_id) !== STATUS.ORDER_RECEIVED) {
    return {
      ...base,
      result: "refused",
      reason: `Current status is ${order.status_id} (${before.status}). Only 7 (Order Received) -> 11 (In Production) is allowed. Nothing was written.`,
    };
  }
  if (dryRun) return { ...base, result: "would_update", after };

  let result;
  let error_message;
  try {
    await bcWrite("PUT", `/v2/orders/${order_id}`, { status_id: STATUS.IN_PRODUCTION });
    try {
      const check = await bcWrite("GET", `/v2/orders/${order_id}`);
      result = Number(check.status_id) === STATUS.IN_PRODUCTION ? "updated" : "updated_but_readback_differs";
      if (result !== "updated") error_message = `Read-back status is ${check.status_id}; check the order in BC admin.`;
    } catch (e) {
      result = "updated_unverified";
      error_message = `Write was accepted but the read-back failed: ${e.message}`;
    }
  } catch (e) {
    result = "error";
    error_message = `${e.message}. Do not retry automatically; check the order's status in BC admin first.`;
  }

  const out = { ...base, result, after, ...(error_message ? { error_message } : {}) };
  try {
    await appendWriteLog(env, { tool: TOOL, order_id, before: before.status_id, after: after.status_id, result });
  } catch (e) {
    out.log_error = `Write log append failed: ${e.message}`;
  }
  return out;
};

const apiTool = {
  function: executeFunction,
  definition: {
    type: "function",
    function: {
      name: TOOL,
      description:
        "Move one order from status 7 (Order Received) to 11 (In Production). This is the only move the tool can make and it takes no status argument. It reads the current status first and refuses (result 'refused', with the current status) unless it is 7. WRITE TOOL: defaults to dry_run=true, which shows what would change. A live write is read back to verify and logged (see get_write_log). Note: BC may email the customer on a status change, depending on that status's notification setting. Returns { order_id, dry_run, before, after?, result: 'would_update'|'refused'|'updated'|'updated_unverified'|'updated_but_readback_differs'|'error', reason?, error_message? }.",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "integer", description: "BigCommerce order id." },
          dry_run: { type: "boolean", description: "When true (default), show what would change without writing." },
        },
        required: ["order_id"],
      },
    },
  },
};

export { apiTool };
