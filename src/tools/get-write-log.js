/**
 * get_write_log — what the Web Order Clerk tools changed since a date.
 * Reads ORDER_WRITE_LOG_KV only (no BigCommerce calls).
 */

import { logDays, MAX_LOG_DAYS, MAX_LOG_ENTRIES } from "../lib/web-orders.js";

const executeFunction = async ({ since_date } = {}, { env }) => {
  const kv = env && env.ORDER_WRITE_LOG_KV;
  if (!kv) return { error: "ORDER_WRITE_LOG_KV is not bound." };
  const r = logDays(since_date);
  if (r.error) return { error: r.error };

  const keys = [];
  let truncated = false;
  outer: for (const day of r.days) {
    let cursor;
    do {
      const page = await kv.list({ prefix: `log:${day}:`, cursor });
      for (const k of page.keys) {
        if (keys.length >= MAX_LOG_ENTRIES) {
          truncated = true;
          break outer;
        }
        keys.push(k.name);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }

  const entries = [];
  for (const name of keys) {
    const v = await kv.get(name, "json");
    if (v) entries.push(v);
  }
  entries.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));

  return {
    since_date,
    days: r.days.length,
    count: entries.length,
    ...(truncated ? { truncated: `Only the first ${MAX_LOG_ENTRIES} entries are shown; use a later since_date.` } : {}),
    entries,
  };
};

const apiTool = {
  function: executeFunction,
  definition: {
    type: "function",
    function: {
      name: "get_write_log",
      description: `Read-only. List every live write made by set_staff_notes, set_order_status and capture_order_payments since since_date (YYYY-MM-DD, HST, at most ${MAX_LOG_DAYS} days back), oldest first. Each entry: { timestamp, tool, order_id, before, after, result }. Dry runs are not logged. Holds no addresses, emails or phone numbers.`,
      parameters: {
        type: "object",
        properties: {
          since_date: { type: "string", description: "First HST day to include, YYYY-MM-DD." },
        },
        required: ["since_date"],
      },
    },
  },
};

export { apiTool };
