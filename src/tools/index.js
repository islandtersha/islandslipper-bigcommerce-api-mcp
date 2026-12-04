/**
 * Static tool registry. Cloudflare Workers bundles imports at build time, so
 * tools are imported explicitly here rather than discovered from the filesystem
 * at runtime (as the original Node fork did).
 */

import { apiTool as getAllProducts } from "./get-all-products.js";
import { apiTool as getProductFeed } from "./get-product-feed.js";
import { apiTool as getAllCustomers } from "./get-all-customers.js";
import { apiTool as getAllOrders } from "./get-all-orders.js";
import { apiTool as getDailySales } from "./get-daily-sales.js";
import { apiTool as getRefundsSummary } from "./get-refunds-summary.js";
import { apiTool as getInventoryLevels } from "./get-inventory-levels.js";
import { apiTool as updateInventory } from "./update-inventory.js";
import { apiTool as getCategories } from "./get-categories.js";
import { apiTool as auditNewArrivals } from "./audit-new-arrivals.js";
import { apiTool as syncNewArrivals } from "./sync-new-arrivals.js";
import { apiTool as setLaunchDate } from "./set-launch-date.js";
import { apiTool as getOrderDetails } from "./get-order-details.js";
import { apiTool as setStaffNotes } from "./set-staff-notes.js";
import { apiTool as setOrderStatus } from "./set-order-status.js";
import { apiTool as captureOrderPayments } from "./capture-order-payments.js";
import { apiTool as getWriteLog } from "./get-write-log.js";

export const tools = [
  getAllProducts,
  getProductFeed,
  getAllCustomers,
  getAllOrders,
  getDailySales,
  getRefundsSummary,
  getInventoryLevels,
  updateInventory,
  getCategories,
  auditNewArrivals,
  syncNewArrivals,
  setLaunchDate,
  // Web Order Clerk: these use BC_ORDERS_WRITE_TOKEN through src/lib/bc-write.js only.
  getOrderDetails,
  setStaffNotes,
  setOrderStatus,
  captureOrderPayments,
  getWriteLog,
];
