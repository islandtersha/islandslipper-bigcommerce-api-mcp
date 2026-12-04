/**
 * set_staff_notes — put the web tag at the top of an order's Staff Notes.
 *
 * Empty notes      -> notes become the tag.
 * Starts with W tag -> nothing changes; returns already_tagged with that tag.
 * Otherwise        -> "{tag}\r\n\r\n{existing notes}". Existing text is never deleted or reordered.
 *
 * Requests (bcWrite): GET /v2/orders/{id}; live also PUT { staff_notes } and a read-back GET.
 * Defaults to dry_run=true. A live write is logged to ORDER_WRITE_LOG_KV.
 */

import { createBcWrite } from "../lib/bc-write.js";
import { WEB_TAG_RE, planStaffNotes, hasWriteLog, appendWriteLog } from "../lib/web-orders.js";
import { isOrderId } from "./web-order-common.js";

const TOOL = "set_staff_notes";

const executeFunction = async ({ order_id, web_tag, dry_run = true } = {}, { env }) => {
  const dryRun = dry_run !== false;
  if (!isOrderId(order_id)) return { error: "order_id must be a positive integer." };
  if (typeof web_tag !== "string" || !WEB_TAG_RE.test(web_tag)) {
    return { error: `web_tag ${JSON.stringify(web_tag)} must match W####-# to W####-### (e.g. W1203-7).` };
  }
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

  const plan = planStaffNotes(order.staff_notes, web_tag);
  const base = { order_id, dry_run: dryRun, web_tag, before: plan.before };

  if (plan.action === "already_tagged") {
    return { ...base, result: "already_tagged", existing_tag: plan.existing_tag, after: plan.before };
  }
  if (dryRun) {
    return { ...base, result: "would_update", action: plan.action, after: plan.after };
  }

  let result;
  let error_message;
  try {
    await bcWrite("PUT", `/v2/orders/${order_id}`, { staff_notes: plan.after });
    try {
      const check = await bcWrite("GET", `/v2/orders/${order_id}`);
      result = (check.staff_notes || "") === plan.after ? "updated" : "updated_but_readback_differs";
      if (result !== "updated") error_message = "Read-back notes differ from what was sent; check the order in BC admin.";
    } catch (e) {
      result = "updated_unverified";
      error_message = `Write was accepted but the read-back failed: ${e.message}`;
    }
  } catch (e) {
    result = "error";
    error_message = `${e.message}. Do not retry automatically; check the order's notes in BC admin first.`;
  }

  const out = { ...base, result, action: plan.action, after: plan.after, ...(error_message ? { error_message } : {}) };
  try {
    await appendWriteLog(env, { tool: TOOL, order_id, before: plan.before, after: plan.after, result });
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
        "Write the web tag to one order's Staff Notes. web_tag must match ^W\\d{4}-\\d{1,3}$. Empty notes become the tag. If the notes already start with a W tag, nothing changes and result is already_tagged with existing_tag. Otherwise the tag is prepended as '{web_tag}\\r\\n\\r\\n{existing notes}'; existing text is never deleted or reordered. WRITE TOOL: defaults to dry_run=true, which returns before/after without writing. A live write is read back to verify and logged (see get_write_log). Returns { order_id, dry_run, web_tag, before, after, result: 'would_update'|'already_tagged'|'updated'|'updated_unverified'|'updated_but_readback_differs'|'error', action?, existing_tag?, error_message? }.",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "integer", description: "BigCommerce order id." },
          web_tag: { type: "string", description: "Web tag, e.g. W1203-7." },
          dry_run: { type: "boolean", description: "When true (default), show before/after without writing." },
        },
        required: ["order_id", "web_tag"],
      },
    },
  },
};

export { apiTool };
