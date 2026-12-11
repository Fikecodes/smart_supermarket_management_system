import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase";
import { requireAuth, requireRole } from "../middleware/auth";
import { sendError, parseOrFail, idSchema } from "../utils/http";

const router = Router();
router.use(requireAuth);

const orderStatuses = [
  "pending_payment", "approved", "preparing", "ready_for_pickup",
  "out_for_delivery", "delivered", "completed", "rejected", "cancelled", "expired",
] as const;

// One query: the order plus its items
const orderSelect =
  "id, order_number, customer_id, order_status, payment_status, fulfilment_type, payment_method, subtotal, discount, grand_total, notes, expires_at, created_at, order_items(product_id, product_name, unit_price, quantity, line_total)";

type OrderRow = {
  id: string;
  order_number: string;
  customer_id: string;
  order_status: string;
  payment_status: string;
  fulfilment_type: string;
  payment_method: string;
  subtotal: number;
  discount: number;
  grand_total: number;
  notes: string | null;
  expires_at: string;
  created_at: string;
  order_items: {
    product_id: string;
    product_name: string;
    unit_price: number;
    quantity: number;
    line_total: number;
  }[];
};

function shape(o: OrderRow) {
  return {
    id: o.id,
    orderNumber: o.order_number,
    orderStatus: o.order_status,
    paymentStatus: o.payment_status,
    fulfilmentType: o.fulfilment_type,
    paymentMethod: o.payment_method,
    subtotal: Number(o.subtotal),
    discount: Number(o.discount),
    grandTotal: Number(o.grand_total),
    notes: o.notes,
    expiresAt: o.expires_at,
    createdAt: o.created_at,
    items: [...(o.order_items ?? [])]
      .sort((a, b) => a.product_name.localeCompare(b.product_name))
      .map((i) => ({
        productId: i.product_id,
        name: i.product_name,
        unitPrice: Number(i.unit_price),
        quantity: i.quantity,
        lineTotal: Number(i.line_total),
      })),
  };
}

async function loadOrder(id: string) {
  const { data, error } = await supabaseAdmin
    .from("orders")
    .select(orderSelect)
    .eq("id", id)
    .maybeSingle();
  return { order: data as unknown as OrderRow | null, error };
}

// ---------- validation ----------
// Note: there is NO price field. A price sent by the client is ignored (T-05).
const placeSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().int().min(1).max(1000),
      })
    )
    .min(1)
    .max(50),
  fulfilmentType: z.enum(["pickup", "delivery"]),
  paymentMethod: z.enum(["cash", "bank_transfer", "mobile_money"]),
  idempotencyKey: z.string().trim().min(8).max(100),
  notes: z.string().trim().max(300).optional(),
});

const listSchema = z.object({
  status: z.enum(orderStatuses).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

type PlaceResult =
  | { ok: true; duplicate: boolean; orderId: string; orderNumber: string }
  | { ok: false; code: string; shortages: unknown[] };

// ---------- routes ----------

// POST /orders : customer places an order (FR-C5, UC-3)
router.post("/", requireRole("customer"), async (req, res) => {
  const b = parseOrFail(placeSchema, req.body, res);
  if (!b) return;

  const { data, error } = await supabaseAdmin.rpc("place_order", {
    p_customer_id: req.user!.id,
    p_items: b.items,
    p_fulfilment: b.fulfilmentType,
    p_payment_method: b.paymentMethod,
    p_idempotency_key: b.idempotencyKey,
    p_notes: b.notes ?? null,
  });

  if (error) {
    if (error.code === "22023") {
      return sendError(res, 400, "INVALID_VALUE", "The order is not valid");
    }
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not place the order");
  }

  const result = data as unknown as PlaceResult;
  if (!result.ok) {
    return sendError(
      res,
      409,
      "INSUFFICIENT_STOCK",
      "Some products are not available in the requested quantity",
      result.shortages
    );
  }

  const { order } = await loadOrder(result.orderId);
  if (!order) return sendError(res, 500, "DB_ERROR", "Order saved but could not be loaded");

  // 201 = created now, 200 = this idempotency key was used before (safe retry)
  res.status(result.duplicate ? 200 : 201).json({ ...shape(order), duplicate: result.duplicate });
});

// GET /orders?status=&page=&limit= : a customer's own orders, newest first (FR-C7)
router.get("/", requireRole("customer"), async (req, res) => {
  const q = parseOrFail(listSchema, req.query, res);
  if (!q) return;

  const from = (q.page - 1) * q.limit;
  const to = from + q.limit - 1;

  let query = supabaseAdmin
    .from("orders")
    .select(orderSelect, { count: "exact" })
    .eq("customer_id", req.user!.id)
    .order("created_at", { ascending: false })
    .range(from, to);
  if (q.status) query = query.eq("order_status", q.status);

  const { data, error, count } = await query;
  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not load orders");
  }

  res.json({
    items: (data as unknown as OrderRow[]).map(shape),
    page: q.page,
    limit: q.limit,
    total: count ?? 0,
  });
});

// GET /orders/:id : the owner, or cashier / manager
router.get("/:id", requireRole("customer", "cashier", "manager"), async (req, res) => {
  const id = parseOrFail(idSchema, req.params.id, res);
  if (!id) return;

  const { order, error } = await loadOrder(id);
  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not load the order");
  }

  // A customer asking for someone else's order gets the same 404 as a missing one
  const isOwner = order?.customer_id === req.user!.id;
  if (!order || (req.user!.role === "customer" && !isOwner)) {
    return sendError(res, 404, "NOT_FOUND", "Order not found");
  }
  res.json(shape(order));
});

// POST /orders/:id/cancel : the customer cancels an unpaid order
router.post("/:id/cancel", requireRole("customer"), async (req, res) => {
  const id = parseOrFail(idSchema, req.params.id, res);
  if (!id) return;

  const { data, error } = await supabaseAdmin.rpc("release_order", {
    p_order_id: id,
    p_to_status: "cancelled",
    p_to_payment: "cancelled",
    p_user_id: req.user!.id,
    p_note: "Cancelled by customer",
    p_only_customer: req.user!.id,
  });

  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not cancel the order");
  }

  const r = data as unknown as { ok: boolean; code?: string };
  if (!r.ok) {
    if (r.code === "NOT_FOUND") return sendError(res, 404, "NOT_FOUND", "Order not found");
    return sendError(res, 409, "NOT_CANCELLABLE", "Only orders waiting for payment can be cancelled");
  }

  const { order } = await loadOrder(id);
  res.json(order ? shape(order) : { id });
});

export default router;