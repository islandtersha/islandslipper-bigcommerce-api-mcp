/**
 * get_order_details — read-only details for the Web Order Clerk.
 *
 * Uses BC_ORDERS_WRITE_TOKEN through bcWrite (allowlisted GETs only):
 *   GET /v2/orders/{id}, /v2/orders/{id}/products, /v2/orders/{id}/shipping_addresses
 * 3 requests per order, so MAX_ORDERS = 14 keeps a call under the 45-request cap.
 * Addresses, emails and phones are returned in this response only; nothing is stored.
 */

import { createBcWrite } from "../lib/bc-write.js";
import { orderFlags, pickAddress, pickLineItem } from "../lib/web-orders.js";
import { validateOrderIds, stopReason } from "./web-order-common.js";

export const MAX_ORDERS = 14;

export function shapeOrder(order, products, shipping) {
  const ships = Array.isArray(shipping) ? shipping : [];
  const items = Array.isArray(products) ? products : [];
  return {
    order_id: order.id,
    date_created: order.date_created,
    status_id: order.status_id,
    status: order.status,
    custom_status: order.custom_status,
    payment_method: order.payment_method,
    payment_status: order.payment_status,
    total_inc_tax: order.total_inc_tax,
    staff_notes: order.staff_notes || "",
    customer_message: order.customer_message || "",
    geoip_country_iso2: order.geoip_country_iso2 || "",
    billing_address: pickAddress(order.billing_address),
    shipping_addresses: ships.map(pickAddress),
    line_items: items.map(pickLineItem),
    ...(items.length >= 50 ? { line_items_note: "50 or more line items: only the first page was read." } : {}),
    flags: orderFlags(order, ships),
  };
}

const executeFunction = async ({ order_ids } = {}, { env }) => {
  const v = validateOrderIds(order_ids, MAX_ORDERS);
  if (v.error) return { error: v.error };

  let bcWrite;
  try {
    bcWrite = createBcWrite(env);
  } catch (e) {
    return { error: e.message };
  }

  const orders = [];
  let stopped = null;
  for (const id of v.ids) {
    if (stopped) {
      orders.push({ order_id: id, error: `not read: ${stopped}` });
      continue;
    }
    try {
      const order = await bcWrite("GET", `/v2/orders/${id}`);
      const products = await bcWrite("GET", `/v2/orders/${id}/products`);
      const shipping = await bcWrite("GET", `/v2/orders/${id}/shipping_addresses`);
      orders.push(shapeOrder(order, products, shipping));
    } catch (e) {
      orders.push({ order_id: id, error: e.message });
      stopped = stopReason(e);
    }
  }

  return {
    count: orders.length,
    errors: orders.filter((o) => o.error).length,
    subrequests_used: bcWrite.subrequestCount,
    orders,
  };
};

const apiTool = {
  function: executeFunction,
  definition: {
    type: "function",
    function: {
      name: "get_order_details",
      description:
        `Read-only. For up to ${MAX_ORDERS} order ids, return: order_id, date_created, status_id, status, custom_status, payment_method, payment_status, total_inc_tax, staff_notes, customer_message, geoip_country_iso2, billing_address and shipping_addresses (name, company, street_1, street_2, city, state, zip, country_iso2, phone, email), and line_items (sku, name, quantity, product_options as { display_name: display_value }, e.g. Size, Color, Ships). ` +
        `Computed flags: triangle (geoip country differs from billing country, BC's yellow triangle; null if either is missing), bill_ship_differ (normalized street_1+street_2+city+zip of any shipping address differs from billing), known_fraud_address (a shipping address matches the known-fraud list), has_note (customer_message or staff_notes is not empty). ` +
        `One order's error doesn't stop the others. Customer details are returned only in this response and never stored.`,
      parameters: {
        type: "object",
        properties: {
          order_ids: {
            type: "array",
            items: { type: "integer" },
            description: `BigCommerce order ids, 1 to ${MAX_ORDERS}, no duplicates.`,
          },
        },
        required: ["order_ids"],
      },
    },
  },
};

export { apiTool };
