/**
 * bcWrite — the ONLY way any code in this Worker may use BC_ORDERS_WRITE_TOKEN.
 *
 * Every request is checked against a fixed allowlist before it is sent. Anything
 * not on the list is rejected with a 403-style error and never reaches
 * BigCommerce. Refunds, refund quotes, voids, deletes, and every payment action
 * other than capture are impossible through this module by construction, not by
 * an instruction to the agent.
 *
 *   GET  /v2/orders/{id}
 *   GET  /v2/orders/{id}/products
 *   GET  /v2/orders/{id}/shipping_addresses
 *   GET  /v3/orders/{id}/transactions
 *   PUT  /v2/orders/{id}       body: only staff_notes (string) and/or status_id (must be 11)
 *   POST /v3/orders/{id}/payment_actions/capture   (no body: full authorized amount)
 *
 * The token is read from env inside createBcWrite and is never put into an
 * error message, a log line, or a return value.
 */

const BASE_URL = "https://api.bigcommerce.com/stores";

/** Per tool call. Below Cloudflare's Free-plan ceiling of 50 subrequests. */
export const WRITE_SUBREQUEST_CAP = 45;

/** Pause between consecutive BigCommerce calls (keeps everything sequential and gentle). */
export const DEFAULT_GAP_MS = 150;

/** The only status a PUT may set: 11 = In Production. */
export const ALLOWED_TARGET_STATUS_ID = 11;

export const BC_WRITE_BLOCKED = "BC_WRITE_BLOCKED";

const ID = "[1-9]\\d{0,11}";
const ALLOWLIST = [
  { method: "GET", re: new RegExp(`^/v2/orders/${ID}$`), name: "get_order" },
  { method: "GET", re: new RegExp(`^/v2/orders/${ID}/products$`), name: "get_order_products" },
  { method: "GET", re: new RegExp(`^/v2/orders/${ID}/shipping_addresses$`), name: "get_order_shipping_addresses" },
  { method: "GET", re: new RegExp(`^/v3/orders/${ID}/transactions$`), name: "get_order_transactions" },
  { method: "PUT", re: new RegExp(`^/v2/orders/${ID}$`), name: "update_order" },
  { method: "POST", re: new RegExp(`^/v3/orders/${ID}/payment_actions/capture$`), name: "capture" },
];

const ALLOWED_PUT_KEYS = new Set(["staff_notes", "status_id"]);
const FORBIDDEN_WORDS = ["refund", "refund_quotes", "void"];

/**
 * Pure check of one request. Returns { ok: true, route } or { ok: false, reason }.
 * Exported so the tests can prove what is blocked without any network.
 */
export function checkWriteRequest(method, path, body) {
  const m = typeof method === "string" ? method.toUpperCase() : "";
  if (typeof path !== "string" || path === "") return deny("path must be a non-empty string");

  // Look at the raw path AND a decoded copy, so %2F / %72efund tricks are caught too.
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return deny("path is not valid URL encoding");
  }
  const lower = `${path} ${decoded}`.toLowerCase();

  if (m === "DELETE") return deny("DELETE is never allowed");
  for (const w of FORBIDDEN_WORDS) {
    if (lower.includes(w)) return deny(`path contains "${w}"`);
  }
  if (lower.includes("payment_actions") && !/^\/v3\/orders\/\d+\/payment_actions\/capture$/.test(decoded)) {
    return deny("the only payment action allowed is /capture");
  }
  if (path !== decoded) return deny("encoded characters are not allowed in the path");
  if (/[?#\s]|\.\./.test(path)) return deny("query strings, fragments, spaces and '..' are not allowed");

  const route = ALLOWLIST.find((r) => r.method === m && r.re.test(path));
  if (!route) return deny(`${m || "(no method)"} ${path} is not on the allowlist`);

  if (m === "GET" && body !== undefined) return deny("GET requests take no body");

  if (m === "POST") {
    const empty =
      body === undefined ||
      body === null ||
      (isPlainObject(body) && Object.keys(body).length === 0);
    if (!empty) return deny("capture takes no body (full authorized amount only, no partial captures)");
  }

  if (m === "PUT") {
    if (!isPlainObject(body)) return deny("PUT body must be an object");
    const keys = Object.keys(body);
    if (keys.length === 0) return deny("PUT body is empty");
    const extra = keys.filter((k) => !ALLOWED_PUT_KEYS.has(k));
    if (extra.length) return deny(`PUT body may contain only staff_notes and status_id (got ${extra.join(", ")})`);
    if ("staff_notes" in body && typeof body.staff_notes !== "string") {
      return deny("staff_notes must be a string");
    }
    if ("status_id" in body && body.status_id !== ALLOWED_TARGET_STATUS_ID) {
      return deny(`status_id may only be set to ${ALLOWED_TARGET_STATUS_ID} (In Production)`);
    }
  }

  return { ok: true, route: route.name };
}

function deny(reason) {
  return { ok: false, reason };
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function blockedError(method, path, reason) {
  const err = new Error(`403 Forbidden by bcWrite allowlist: ${String(method).toUpperCase()} ${path} — ${reason}. Nothing was sent.`);
  err.status = 403;
  err.code = BC_WRITE_BLOCKED;
  return err;
}

/**
 * Build bcWrite(method, path, body) for one tool call.
 * Options exist for tests: fetchImpl, sleepImpl, gapMs.
 */
export function createBcWrite(env, { fetchImpl = fetch, sleepImpl = sleep, gapMs = DEFAULT_GAP_MS } = {}) {
  const storeHash = env && env.BC_STORE_HASH;
  const token = env && env.BC_ORDERS_WRITE_TOKEN;
  if (!storeHash || !token) {
    throw new Error("Missing credentials: set BC_STORE_HASH and BC_ORDERS_WRITE_TOKEN as Workers secrets.");
  }

  let count = 0;
  let lastAt = 0;

  async function bcWrite(method, path, body) {
    const check = checkWriteRequest(method, path, body);
    if (!check.ok) throw blockedError(method, path, check.reason);
    const m = method.toUpperCase();
    const url = `${BASE_URL}/${storeHash}${path}`;
    const sendBody = m === "PUT" ? JSON.stringify(body) : undefined;

    for (let attempt = 0; ; attempt++) {
      if (count >= WRITE_SUBREQUEST_CAP) {
        const err = new Error(`Request budget for this call is spent (${WRITE_SUBREQUEST_CAP}); split the batch.`);
        err.code = "WRITE_BUDGET_EXHAUSTED";
        throw err;
      }
      const wait = lastAt ? gapMs - (Date.now() - lastAt) : 0;
      if (wait > 0) await sleepImpl(wait);
      count++;
      lastAt = Date.now();

      const res = await fetchImpl(url, {
        method: m,
        headers: { "X-Auth-Token": token, "Content-Type": "application/json", Accept: "application/json" },
        body: sendBody,
      });

      // A 429 means BigCommerce did not process the request, so waiting and
      // resending is safe even for a write. Any other failure is never retried.
      if (res.status === 429 && attempt < 3) {
        await sleepImpl(resetDelayMs(res));
        continue;
      }

      const text = await safeText(res);
      if (!res.ok) {
        const err = new Error(`BigCommerce ${m} ${path} -> HTTP ${res.status}: ${truncate(text)}`);
        err.status = res.status;
        err.body = text;
        throw err;
      }
      if (!text || !text.trim()) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`BigCommerce ${m} ${path} returned non-JSON (HTTP ${res.status}); check the API account scopes.`);
      }
    }
  }

  Object.defineProperty(bcWrite, "subrequestCount", { get: () => count });
  return bcWrite;
}

function resetDelayMs(res) {
  const reset = Number(res.headers.get("X-Rate-Limit-Time-Reset-Ms"));
  if (Number.isFinite(reset) && reset >= 0) return reset;
  const ra = Number(res.headers.get("Retry-After"));
  if (Number.isFinite(ra) && ra >= 0) return ra * 1000;
  return 1000;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeText(res) {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function truncate(s, n = 300) {
  if (!s) return "";
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
