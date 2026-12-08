import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase";
import { requireAuth, requireRole } from "../middleware/auth";
import { sendError, parseOrFail, money } from "../utils/http";

const router = Router();
router.use(requireAuth, requireRole("manager")); // every route here is manager-only

// ---------- validation ----------
const today = () => new Date().toISOString().slice(0, 10);

// "2027-03-31": right format, a real calendar date, not in the past
const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD")
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "Not a real date")
  .refine((s) => s >= today(), "Expiry date cannot be in the past");

const receiveSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().min(1).max(1_000_000),
  costPrice: money,
  expiryDate: dateOnly.nullable().optional(), // leave out for products that do not expire
});

const pagination = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};

const overviewSchema = z.object({
  search: z.string().trim().max(60).optional(),
  categoryId: z.string().uuid().optional(),
  lowStock: z.enum(["true", "false"]).optional(),
  includeInactive: z.enum(["true", "false"]).optional(),
  ...pagination,
});

const batchListSchema = z.object({
  productId: z.string().uuid().optional(),
  expiringInDays: z.coerce.number().int().min(0).max(3650).optional(),
  includeEmpty: z.enum(["true", "false"]).optional(),
  ...pagination,
});

// ---------- row types ----------
type OverviewRow = {
  product_id: string;
  name: string;
  sku: string | null;
  category_id: string | null;
  category: string | null;
  min_stock: number;
  is_active: boolean;
  on_hand: number;
  reserved: number;
  available: number;
  is_low: boolean;
};

type BatchRow = {
  id: string;
  product_id: string;
  quantity_received: number;
  quantity_remaining: number;
  cost_price: number;
  expiry_date: string | null;
  received_at: string;
  products: { name: string; sku: string | null } | null;
};

// ---------- routes ----------

// POST /inventory/batches : receive stock (FR-M3)
router.post("/batches", async (req, res) => {
  const b = parseOrFail(receiveSchema, req.body, res);
  if (!b) return;

  // One database function = one transaction: batch + on_hand + movement
  const { data, error } = await supabaseAdmin.rpc("receive_stock", {
    p_product_id: b.productId,
    p_quantity: b.quantity,
    p_cost_price: b.costPrice,
    p_expiry_date: b.expiryDate ?? null,
    p_user_id: req.user!.id, // set by requireAuth
  });

  if (error) {
    if (error.code === "P0002") return sendError(res, 404, "NOT_FOUND", "Product not found");
    if (error.code === "22023" || error.code === "23514") {
      return sendError(res, 400, "INVALID_VALUE", "A value breaks a database rule");
    }
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not receive stock");
  }

  const r = data as unknown as { batchId: string; onHand: number; reserved: number };
  res.status(201).json({
    batchId: r.batchId,
    productId: b.productId,
    quantity: b.quantity,
    costPrice: b.costPrice,
    expiryDate: b.expiryDate ?? null,
    onHand: r.onHand,
    reserved: r.reserved,
    available: r.onHand - r.reserved,
  });
});

// GET /inventory?search=&categoryId=&lowStock=true&page=&limit= (FR-M5, FR-M6)
router.get("/", async (req, res) => {
  const q = parseOrFail(overviewSchema, req.query, res);
  if (!q) return;

  const from = (q.page - 1) * q.limit;
  const to = from + q.limit - 1;

  let query = supabaseAdmin
    .from("inventory_overview")
    .select("*", { count: "exact" })
    .order("name")
    .range(from, to);

  if (q.includeInactive !== "true") query = query.eq("is_active", true);
  if (q.categoryId) query = query.eq("category_id", q.categoryId);
  if (q.lowStock === "true") query = query.eq("is_low", true);
  if (q.search) {
    const safe = q.search.replace(/[%_\\]/g, "\\$&");
    query = query.ilike("name", `%${safe}%`);
  }

  const { data, error, count } = await query;
  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not load inventory");
  }

  const rows = data as unknown as OverviewRow[];
  res.json({
    items: rows.map((r) => ({
      productId: r.product_id,
      name: r.name,
      sku: r.sku,
      categoryId: r.category_id,
      category: r.category,
      minStock: r.min_stock,
      isActive: r.is_active,
      onHand: r.on_hand,
      reserved: r.reserved,
      available: r.available,
      isLow: r.is_low,
    })),
    page: q.page,
    limit: q.limit,
    total: count ?? 0,
  });
});

// GET /inventory/batches?productId=&expiringInDays=&includeEmpty=
router.get("/batches", async (req, res) => {
  const q = parseOrFail(batchListSchema, req.query, res);
  if (!q) return;

  const from = (q.page - 1) * q.limit;
  const to = from + q.limit - 1;

  let query = supabaseAdmin
    .from("inventory_batches")
    .select(
      "id, product_id, quantity_received, quantity_remaining, cost_price, expiry_date, received_at, products(name, sku)",
      { count: "exact" }
    )
    // soonest expiry first; batches with no expiry go last
    .order("expiry_date", { ascending: true, nullsFirst: false })
    .order("received_at", { ascending: false })
    .range(from, to);

  if (q.includeEmpty !== "true") query = query.gt("quantity_remaining", 0);
  if (q.productId) query = query.eq("product_id", q.productId);
  if (q.expiringInDays !== undefined) {
    const limitDate = new Date(Date.now() + q.expiringInDays * 86_400_000)
      .toISOString()
      .slice(0, 10);
    query = query.lte("expiry_date", limitDate); // null expiry never matches
  }

  const { data, error, count } = await query;
  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not load batches");
  }

  const rows = data as unknown as BatchRow[];
  res.json({
    items: rows.map((r) => ({
      id: r.id,
      productId: r.product_id,
      product: r.products?.name ?? null,
      sku: r.products?.sku ?? null,
      quantityReceived: r.quantity_received,
      quantityRemaining: r.quantity_remaining,
      costPrice: Number(r.cost_price),
      expiryDate: r.expiry_date,
      receivedAt: r.received_at,
    })),
    page: q.page,
    limit: q.limit,
    total: count ?? 0,
  });
});

export default router;