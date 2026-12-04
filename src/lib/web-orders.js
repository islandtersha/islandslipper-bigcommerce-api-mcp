/**
 * Pure rules for the Web Order Clerk tools (no network): address
 * normalization, the order flags, web-tag rules, money, and the write log.
 */

import { hstDateOf, todayHst } from "./new-arrivals.js";

export const STATUS = { ORDER_RECEIVED: 7, IN_PRODUCTION: 11 };
/** Statuses an order may be in for capture: In Production, Awaiting Shipment, Awaiting Pickup, Partially Shipped. */
export const CAPTURABLE_STATUS_IDS = [11, 9, 8, 3];

export const WEB_TAG_RE = /^W\d{4}-\d{1,3}$/;
export const EXISTING_W_TAG_RE = /^W\d{4}-\d+/;

/**
 * Shipping addresses that are known fraud. Add more entries here.
 * Matching uses street_1 + street_2 + city + zip, normalized (state is not compared,
 * because BC stores it as a full name, e.g. "Colorado").
 */
export const KNOWN_FRAUD_ADDRESSES = [
  { street_1: "1365 N Washington St Apt 26", street_2: "", city: "Denver", state: "CO", zip: "80203" },
];

// Words that mean the same thing. Unit markers are dropped entirely, so
// "Apt 26", "Apartment 26", "#26", "Unit 26" and a bare "26" in street_2 all match.
const UNIT_WORDS = new Set(["apt", "apartment", "unit", "#"]);
const SYNONYMS = {
  street: "st",
  avenue: "ave",
  road: "rd",
  boulevard: "blvd",
  north: "n",
  south: "s",
  east: "e",
  west: "w",
};

/** Lowercase, collapse spaces, unify st/street etc., drop apt/apartment/#/unit. */
export function normalizeStreet(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/#/g, " # ")
    .replace(/[.,]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .filter((w) => !UNIT_WORDS.has(w))
    .map((w) => SYNONYMS[w] || w)
    .join(" ");
}

/** US ZIP+4 compares as the 5-digit ZIP; anything else is lowercased with spaces removed. */
export function normalizeZip(z) {
  const s = String(z ?? "").toLowerCase().replace(/\s+/g, "");
  const us = s.match(/^(\d{5})-?\d{4}$/);
  return us ? us[1] : s;
}

/** One comparable string for street_1 + street_2 + city + zip. */
export function addressKey(a) {
  if (!a) return "";
  const street = normalizeStreet(`${a.street_1 ?? ""} ${a.street_2 ?? ""}`);
  const city = String(a.city ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  return `${street}|${city}|${normalizeZip(a.zip)}`;
}

const FRAUD_KEYS = new Set(KNOWN_FRAUD_ADDRESSES.map(addressKey));

export function isKnownFraudAddress(a, list = null) {
  const keys = list ? new Set(list.map(addressKey)) : FRAUD_KEYS;
  return keys.has(addressKey(a));
}

export function pickAddress(a) {
  if (!a) return null;
  return {
    name: [a.first_name, a.last_name].filter(Boolean).join(" ").trim(),
    company: a.company || "",
    street_1: a.street_1 || "",
    street_2: a.street_2 || "",
    city: a.city || "",
    state: a.state || "",
    zip: a.zip || "",
    country_iso2: a.country_iso2 || "",
    phone: a.phone || "",
    email: a.email || "",
  };
}

export function pickLineItem(p) {
  const options = {};
  for (const o of p.product_options || []) {
    if (o && o.display_name) options[o.display_name] = o.display_value ?? "";
  }
  return { sku: p.sku || "", name: p.name || "", quantity: p.quantity, product_options: options };
}

/**
 * The computed flags.
 * triangle is null when either country is missing (BC can't compare either).
 */
export function orderFlags(order, shippingAddresses) {
  const geo = String(order.geoip_country_iso2 || "").trim().toUpperCase();
  const bill = String(order.billing_address?.country_iso2 || "").trim().toUpperCase();
  const billKey = addressKey(order.billing_address);
  const ships = shippingAddresses || [];
  return {
    triangle: geo && bill ? geo !== bill : null,
    bill_ship_differ: ships.some((s) => addressKey(s) !== billKey),
    known_fraud_address: ships.some((s) => isKnownFraudAddress(s)),
    has_note: Boolean(String(order.customer_message || "").trim() || String(order.staff_notes || "").trim()),
  };
}

/**
 * Plan a staff-notes change. Returns one of:
 *   { action: "set", before, after }         notes were empty
 *   { action: "prepend", before, after }     tag + blank line + the existing notes, unchanged
 *   { action: "already_tagged", before, existing_tag }
 */
export function planStaffNotes(existing, webTag) {
  const before = existing == null ? "" : String(existing);
  if (before.trim() === "") return { action: "set", before, after: webTag };
  const m = before.trimStart().match(EXISTING_W_TAG_RE);
  if (m) return { action: "already_tagged", before, existing_tag: m[0] };
  return { action: "prepend", before, after: `${webTag}\r\n\r\n${before}` };
}

/** Money string/number to integer cents, or null when it isn't a number. */
export function toCents(v) {
  if (typeof v !== "number" && typeof v !== "string") return null;
  if (typeof v === "string" && !/^\s*-?\d+(\.\d+)?\s*$/.test(v)) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

export function centsToString(c) {
  return (c / 100).toFixed(2);
}

/**
 * Decide whether one order may be captured. Returns { ok: true, amount_cents }
 * or { ok: false, reason }.
 */
export function captureEligibility(order, transactions, expectedAmount) {
  const status = String(order.payment_status || "").toLowerCase();
  if (status !== "authorized") return { ok: false, reason: `payment_status is "${order.payment_status}", not "authorized"` };
  if (!CAPTURABLE_STATUS_IDS.includes(Number(order.status_id))) {
    return {
      ok: false,
      reason: `order status is ${order.status_id} (${order.custom_status || order.status}); capture needs 11, 9, 8 or 3`,
    };
  }
  const total = toCents(order.total_inc_tax);
  const expected = toCents(expectedAmount);
  if (expected === null) return { ok: false, reason: `expected_amount ${JSON.stringify(expectedAmount)} is not a number` };
  if (total === null || total !== expected) {
    return { ok: false, reason: `expected_amount ${centsToString(expected)} does not match total_inc_tax ${order.total_inc_tax}` };
  }
  if ((toCents(order.refunded_amount) || 0) > 0) {
    return { ok: false, reason: `order already has a refund (refunded_amount ${order.refunded_amount})` };
  }
  const events = (transactions || []).map((t) => String(t.event || "").toLowerCase());
  if (events.includes("refund")) return { ok: false, reason: "order has a refund transaction" };
  if (events.includes("void")) return { ok: false, reason: "the authorization was voided" };
  if (events.includes("capture")) return { ok: false, reason: "order already has a capture transaction" };
  return { ok: true, amount_cents: total };
}

/** True when BigCommerce says this gateway can't capture through the API. */
export function isUnsupportedCaptureError(err) {
  const text = `${err?.message || ""} ${err?.body || ""}`.toLowerCase();
  return /not support|unsupported|does not allow|not available|cannot be captured|can't be captured|not capturable/.test(text);
}

// --- Write log (KV: ORDER_WRITE_LOG_KV) -------------------------------------
// Keys are "log:<HST date>:<ISO timestamp>:<tool>:<order_id>:<rand>" so a day
// can be listed by prefix. Values hold notes/status/payment values only, never
// addresses, emails or phone numbers.

export const LOG_TTL_SECONDS = 400 * 24 * 60 * 60;
export const MAX_LOG_DAYS = 31;
export const MAX_LOG_ENTRIES = 500;

export function hasWriteLog(env) {
  return Boolean(env && env.ORDER_WRITE_LOG_KV);
}

export async function appendWriteLog(env, { tool, order_id, before, after, result }, now = new Date()) {
  const ts = now.toISOString();
  const key = `log:${hstDateOf(now)}:${ts}:${tool}:${order_id}:${Math.random().toString(36).slice(2, 8)}`;
  const entry = { timestamp: ts, tool, order_id, before, after, result };
  await env.ORDER_WRITE_LOG_KV.put(key, JSON.stringify(entry), { expirationTtl: LOG_TTL_SECONDS });
  return entry;
}

/** HST dates from `since` to today inclusive, or an error string. */
export function logDays(since, now = new Date()) {
  if (typeof since !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(`${since}T00:00:00Z`))) {
    return { error: "since_date must be YYYY-MM-DD (HST)." };
  }
  const today = todayHst(now);
  if (since > today) return { error: `since_date ${since} is after today (${today} HST).` };
  const days = [];
  for (let d = new Date(`${since}T00:00:00Z`); ; d.setUTCDate(d.getUTCDate() + 1)) {
    const s = d.toISOString().slice(0, 10);
    days.push(s);
    if (s >= today) break;
    if (days.length > MAX_LOG_DAYS) return { error: `since_date can be at most ${MAX_LOG_DAYS} days back.` };
  }
  return { days };
}
