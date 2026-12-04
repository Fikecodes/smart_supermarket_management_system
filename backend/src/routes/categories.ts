import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../config/supabase";
import { requireAuth, requireRole } from "../middleware/auth";
import { sendError, parseOrFail, idSchema } from "../utils/http";

const router = Router();
router.use(requireAuth); // every route below needs a login

type CategoryRow = { id: string; name: string; is_active: boolean };

const nameSchema = z.object({ name: z.string().trim().min(2).max(60) });
const activeSchema = z.object({ isActive: z.boolean() });

// Database names (snake_case) -> API names (camelCase)
const shape = (c: CategoryRow) => ({ id: c.id, name: c.name, isActive: c.is_active });

// GET /categories : everyone logged in (non-managers see only active ones)
router.get("/", async (req, res) => {
  let query = supabaseAdmin.from("categories").select("id, name, is_active").order("name");
  if (req.user?.role !== "manager") query = query.eq("is_active", true);

  const { data, error } = await query;
  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not load categories");
  }
  res.json((data as unknown as CategoryRow[]).map(shape));
});

// POST /categories : manager creates
router.post("/", requireRole("manager"), async (req, res) => {
  const body = parseOrFail(nameSchema, req.body, res);
  if (!body) return;

  const { data, error } = await supabaseAdmin
    .from("categories")
    .insert({ name: body.name })
    .select("id, name, is_active")
    .single();

  if (error) {
    if (error.code === "23505") {
      return sendError(res, 409, "DUPLICATE", "A category with this name already exists");
    }
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not create category");
  }
  res.status(201).json(shape(data as unknown as CategoryRow));
});

// PUT /categories/:id : manager renames
router.put("/:id", requireRole("manager"), async (req, res) => {
  const id = parseOrFail(idSchema, req.params.id, res);
  if (!id) return;
  const body = parseOrFail(nameSchema, req.body, res);
  if (!body) return;

  const { data, error } = await supabaseAdmin
    .from("categories")
    .update({ name: body.name })
    .eq("id", id)
    .select("id, name, is_active")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") {
      return sendError(res, 409, "DUPLICATE", "A category with this name already exists");
    }
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not update category");
  }
  if (!data) return sendError(res, 404, "NOT_FOUND", "Category not found");
  res.json(shape(data as unknown as CategoryRow));
});

// PATCH /categories/:id/active : manager activates or deactivates
router.patch("/:id/active", requireRole("manager"), async (req, res) => {
  const id = parseOrFail(idSchema, req.params.id, res);
  if (!id) return;
  const body = parseOrFail(activeSchema, req.body, res);
  if (!body) return;

  const { data, error } = await supabaseAdmin
    .from("categories")
    .update({ is_active: body.isActive })
    .eq("id", id)
    .select("id, name, is_active")
    .maybeSingle();

  if (error) {
    console.error(error);
    return sendError(res, 500, "DB_ERROR", "Could not update category");
  }
  if (!data) return sendError(res, 404, "NOT_FOUND", "Category not found");
  res.json(shape(data as unknown as CategoryRow));
});

export default router;