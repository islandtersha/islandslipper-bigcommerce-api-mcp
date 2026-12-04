/** Small helpers shared by the Web Order Clerk tools. */

import { BC_WRITE_BLOCKED } from "../lib/bc-write.js";

export function isOrderId(v) {
  return Number.isInteger(v) && v > 0 && v < 1e12;
}

export function validateOrderIds(ids, max) {
  if (!Array.isArray(ids) || ids.length === 0) return { error: "order_ids must be a non-empty array of order ids." };
  if (ids.length > max) return { error: `At most ${max} orders per call (got ${ids.length}); split the batch.` };
  const bad = ids.filter((v) => !isOrderId(v));
  if (bad.length) return { error: `Not valid order ids: ${JSON.stringify(bad)}.` };
  if (new Set(ids).size !== ids.length) return { error: "order_ids contains duplicates." };
  return { ids };
}

/**
 * After an error, should the rest of the batch stop? Only when continuing
 * can't work: the per-call request budget is spent, or the guardrail blocked
 * a request (a bug, so stop rather than push on).
 */
export function stopReason(err) {
  if (err && err.code === "WRITE_BUDGET_EXHAUSTED") return "request budget for this call is spent";
  if (err && err.code === BC_WRITE_BLOCKED) return "a request was blocked by the allowlist";
  return null;
}
