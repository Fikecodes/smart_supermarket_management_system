import { Router } from "express";
import { z } from "zod";
import { supabaseAdmin, createAnonClient } from "../config/supabase";
import { requireAuth } from "../middleware/auth";
import { parseOrFail, sendError } from "../utils/http";

const router = Router();

const registerSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8, "Password must be at least 8 characters"),
  fullName: z.string().trim().min(2, "Name is too short").max(80),
  phone: z.string().trim().min(5).max(20).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

// POST /api/v1/auth/register  (public)
router.post("/register", async (req, res) => {
  const body = parseOrFail(registerSchema, req.body, res);
  if (!body) return;

  const { data, error } = await supabaseAdmin.auth.admin.createUser({
    email: body.email,
    password: body.password,
    email_confirm: true, // learning setup: no email verification step
    user_metadata: { full_name: body.fullName, phone: body.phone },
  });

  if (error) {
    if (error.code === "email_exists") {
      return sendError(res, 409, "EMAIL_EXISTS", "This email is already registered");
    }
    return sendError(res, 400, "REGISTER_FAILED", error.message);
  }

  // The database trigger from Step 2 has already created the profile,
  // always with role "customer".
  res.status(201).json({ id: data.user.id, email: body.email, role: "customer" });
});

// POST /api/v1/auth/login  (public; handy for Postman testing)
router.post("/login", async (req, res) => {
  const body = parseOrFail(loginSchema, req.body, res);
  if (!body) return;

  const { data, error } = await createAnonClient().auth.signInWithPassword(body);
  if (error || !data.session) {
    // Same message for "no such email" and "wrong password": reveals nothing.
    return sendError(res, 401, "INVALID_CREDENTIALS", "Wrong email or password");
  }

  res.json({
    accessToken: data.session.access_token,
    expiresIn: data.session.expires_in,
  });
});

// GET /api/v1/auth/me  (any logged-in user)
router.get("/me", requireAuth, (req, res) => {
  res.json(req.user);
});

export default router;