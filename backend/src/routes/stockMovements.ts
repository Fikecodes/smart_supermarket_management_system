import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase";
import { requireAuth, requireRole } from "../middleware/auth";
import { sendError, parseOrFail } from "../utils/http";

const router = Router();
router.use(requireAuth, requireRole("manager"));

const listSchema = z.object({
  productId: z.string().uuid().optional(),
  type: z.enum(["receive", "sale", "adjustment", "write_off"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

type MovementRow = {
  id: string;
  product_id: string;
  batch_id: string | null;
  type: string;
  quantity: number;
  on_hand_after: number;
  order_id: string | null;
  reason: string | null;
  created_at: string;
  products: { name: string; sku: string | null } | null;
  profiles: { full_name: string } | null;
};

// GET /stock-movements?productId=&type=&page=&limit= : newest first
router.get("/", async (req, res) => {
  const q = parseOrFail(listSchema, req.query, res);
  if (!q) return;

  const from = (q.page - 1) * q.limit;
  const to = from + q.limit - 1;

  let query = supabaseAdmin
    .from("stock_movements")
    .select(
      "id, product_id, batch_id, type, quantity, on_hand_after, order_id, reason, created_at, products(name, sku), profiles(full_name)",
      { count: "exact" }
    )
    .order("created_at", { ascending: false })
    .range(from, to);

  if (q.productId) query = query.eq("product_id", q.productId);
  if (q.type) query = query.eq("type", q.type);

  const { data, error, count } = await query;
  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not load stock movements");
  }

  const rows = data as unknown as MovementRow[];
  res.json({
    items: rows.map((r) => ({
      id: r.id,
      productId: r.product_id,
      product: r.products?.name ?? null,
      sku: r.products?.sku ?? null,
      batchId: r.batch_id,
      type: r.type,
      quantity: r.quantity,
      onHandAfter: r.on_hand_after,
      orderId: r.order_id,
      reason: r.reason,
      createdBy: r.profiles?.full_name ?? null,
      createdAt: r.created_at,
    })),
    page: q.page,
    limit: q.limit,
    total: count ?? 0,
  });
});

export default router;