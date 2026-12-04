import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase";
import { requireAuth, requireRole } from "../middleware/auth";
import { sendError, parseOrFail, idSchema } from "../utils/http";

const router = Router();
router.use(requireAuth);

// One query returns the product + its category name + its stock row
const productSelect =
  "id, category_id, name, sku, selling_price, cost_price, min_stock, image_url, is_active, categories(name), inventory(on_hand, reserved)";

type ProductRow = {
  id: string;
  category_id: string | null;
  name: string;
  sku: string | null;
  selling_price: number;
  cost_price: number;
  min_stock: number;
  image_url: string | null;
  is_active: boolean;
  categories: { name: string } | null;
  inventory: { on_hand: number; reserved: number } | null;
};

// Customers and cashiers get the public shape. Only the manager sees costs and raw stock.
function shape(row: ProductRow, isManager: boolean) {
  const onHand = row.inventory?.on_hand ?? 0;
  const reserved = row.inventory?.reserved ?? 0;
  const available = onHand - reserved; // the business rule from section 9

  const base = {
    id: row.id,
    name: row.name,
    sku: row.sku,
    price: Number(row.selling_price),
    imageUrl: row.image_url,
    categoryId: row.category_id,
    category: row.categories?.name ?? null,
    available,
    inStock: available > 0,
  };
  if (!isManager) return base;

  return {
    ...base,
    costPrice: Number(row.cost_price),
    minStock: row.min_stock,
    onHand,
    reserved,
    isActive: row.is_active,
  };
}

// Translate database error codes into clean API errors
function dbFail(res: Parameters<typeof sendError>[0], error: { code?: string }) {
  if (error.code === "23505") {
    return sendError(res, 409, "DUPLICATE", "A product with this SKU already exists");
  }
  if (error.code === "23503") {
    return sendError(res, 400, "INVALID_CATEGORY", "That category does not exist");
  }
  if (error.code === "23514") {
    return sendError(res, 400, "INVALID_VALUE", "A value breaks a database rule");
  }
  console.error(error);
  return sendError(res, 500, "DB_ERROR", "Database error");
}

async function fetchProduct(id: string) {
  const { data, error } = await supabaseAdmin
    .from("products")
    .select(productSelect)
    .eq("id", id)
    .maybeSingle();
  return { row: data as unknown as ProductRow | null, error };
}

// ---------- validation ----------
// Money: 0 to 1,000,000 with at most 2 decimals
const money = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, "Use at most 2 decimals");

const base = z.object({
  name: z.string().trim().min(2).max(120),
  categoryId: z.string().uuid().nullable(),
  sku: z.string().trim().min(1).max(40).nullable(),
  sellingPrice: money,
  costPrice: money,
  minStock: z.number().int().min(0).max(1_000_000),
  imageUrl: z.string().url().nullable(),
});

// Create: name and sellingPrice are required, the rest optional
const createSchema = base.partial().required({ name: true, sellingPrice: true });

// Update: any field, but at least one
const updateSchema = base
  .partial()
  .refine((o) => Object.keys(o).length > 0, "Send at least one field to change");

const activeSchema = z.object({ isActive: z.boolean() });
const minStockSchema = z.object({ minStock: z.number().int().min(0).max(1_000_000) });

const listSchema = z.object({
  categoryId: z.string().uuid().optional(),
  search: z.string().trim().max(60).optional(),
  includeInactive: z.enum(["true", "false"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// ---------- routes ----------

// GET /products?search=&categoryId=&page=&limit=
router.get("/", async (req, res) => {
  const q = parseOrFail(listSchema, req.query, res);
  if (!q) return;

  const isManager = req.user?.role === "manager";
  const showInactive = isManager && q.includeInactive === "true";
  const from = (q.page - 1) * q.limit;
  const to = from + q.limit - 1;

  let query = supabaseAdmin
    .from("products")
    .select(productSelect, { count: "exact" })
    .order("name")
    .range(from, to);

  if (!showInactive) query = query.eq("is_active", true);
  if (q.categoryId) query = query.eq("category_id", q.categoryId);
  if (q.search) {
    // escape % and _ so a customer typing them is not treated as a wildcard
    const safe = q.search.replace(/[%_\\]/g, "\\$&");
    query = query.ilike("name", `%${safe}%`);
  }

  const { data, error, count } = await query;
  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not load products");
  }

  const rows = data as unknown as ProductRow[];
  res.json({
    items: rows.map((r) => shape(r, isManager)),
    page: q.page,
    limit: q.limit,
    total: count ?? 0,
  });
});

// GET /products/:id
router.get("/:id", async (req, res) => {
  const id = parseOrFail(idSchema, req.params.id, res);
  if (!id) return;

  const isManager = req.user?.role === "manager";
  const { row, error } = await fetchProduct(id);
  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not load product");
  }
  // Non-managers get 404 for inactive products: they simply do not exist for them
  if (!row || (!isManager && !row.is_active)) {
    return sendError(res, 404, "NOT_FOUND", "Product not found");
  }
  res.json(shape(row, isManager));
});

// POST /products : manager. The database trigger creates its inventory row.
router.post("/", requireRole("manager"), async (req, res) => {
  const b = parseOrFail(createSchema, req.body, res);
  if (!b) return;

  const { data, error } = await supabaseAdmin
    .from("products")
    .insert({
      name: b.name,
      category_id: b.categoryId ?? null,
      sku: b.sku ?? null,
      selling_price: b.sellingPrice,
      cost_price: b.costPrice ?? 0,
      min_stock: b.minStock ?? 0,
      image_url: b.imageUrl ?? null,
    })
    .select("id")
    .single();
  if (error) return dbFail(res, error);

  const newId = (data as { id: string }).id;
  const { row } = await fetchProduct(newId);
  res.status(201).json(row ? shape(row, true) : { id: newId });
});

// PUT /products/:id : manager edits any fields
router.put("/:id", requireRole("manager"), async (req, res) => {
  const id = parseOrFail(idSchema, req.params.id, res);
  if (!id) return;
  const b = parseOrFail(updateSchema, req.body, res);
  if (!b) return;

  // Only touch the fields that were actually sent
  const patch: Record<string, unknown> = {};
  if (b.name !== undefined) patch.name = b.name;
  if (b.categoryId !== undefined) patch.category_id = b.categoryId;
  if (b.sku !== undefined) patch.sku = b.sku;
  if (b.sellingPrice !== undefined) patch.selling_price = b.sellingPrice;
  if (b.costPrice !== undefined) patch.cost_price = b.costPrice;
  if (b.minStock !== undefined) patch.min_stock = b.minStock;
  if (b.imageUrl !== undefined) patch.image_url = b.imageUrl;

  const { data, error } = await supabaseAdmin
    .from("products")
    .update(patch)
    .eq("id", id)
    .select("id")
    .maybeSingle();
  if (error) return dbFail(res, error);
  if (!data) return sendError(res, 404, "NOT_FOUND", "Product not found");

  const { row } = await fetchProduct(id);
  res.json(row ? shape(row, true) : { id });
});

// PATCH /products/:id/active : manager activates or deactivates (never deletes)
router.patch("/:id/active", requireRole("manager"), async (req, res) => {
  const id = parseOrFail(idSchema, req.params.id, res);
  if (!id) return;
  const b = parseOrFail(activeSchema, req.body, res);
  if (!b) return;

  const { data, error } = await supabaseAdmin
    .from("products")
    .update({ is_active: b.isActive })
    .eq("id", id)
    .select("id")
    .maybeSingle();
  if (error) return dbFail(res, error);
  if (!data) return sendError(res, 404, "NOT_FOUND", "Product not found");

  const { row } = await fetchProduct(id);
  res.json(row ? shape(row, true) : { id });
});

// PATCH /products/:id/min-stock : manager sets the low-stock threshold (FR-M4)
router.patch("/:id/min-stock", requireRole("manager"), async (req, res) => {
  const id = parseOrFail(idSchema, req.params.id, res);
  if (!id) return;
  const b = parseOrFail(minStockSchema, req.body, res);
  if (!b) return;

  const { data, error } = await supabaseAdmin
    .from("products")
    .update({ min_stock: b.minStock })
    .eq("id", id)
    .select("id")
    .maybeSingle();
  if (error) return dbFail(res, error);
  if (!data) return sendError(res, 404, "NOT_FOUND", "Product not found");

  const { row } = await fetchProduct(id);
  res.json(row ? shape(row, true) : { id });
});

export default router;