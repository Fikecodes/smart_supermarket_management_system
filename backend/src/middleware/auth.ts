import type { Request, Response, NextFunction } from "express";
import { supabaseAdmin } from "../config/supabase";
import { sendError } from "../utils/http";

export type Role = "customer" | "cashier" | "manager" | "delivery";

export interface AuthUser {
  id: string;
  email: string | undefined;
  fullName: string;
  role: Role;
}

// Lets us write req.user in any route, fully typed
declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

// 1. Is the person logged in? Verify the token, then read the role from the DB.
export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return sendError(res, 401, "UNAUTHORIZED", "Missing login token");
  }

  const token = header.slice(7);
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data.user) {
    return sendError(res, 401, "UNAUTHORIZED", "Invalid or expired token");
  }

  const { data: profile } = await supabaseAdmin
    .from("profiles")
    .select("full_name, role, is_active")
    .eq("id", data.user.id)
    .single();

  if (!profile) {
    return sendError(res, 403, "NO_PROFILE", "No profile for this account");
  }
  if (!profile.is_active) {
    return sendError(res, 403, "ACCOUNT_DISABLED", "This account is deactivated");
  }

  req.user = {
    id: data.user.id,
    email: data.user.email,
    fullName: profile.full_name,
    role: profile.role as Role,
  };
  next();
}

// 2. Is the person allowed? Always use AFTER requireAuth.
export function requireRole(...allowed: Role[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      return sendError(res, 401, "UNAUTHORIZED", "Not signed in");
    }
    if (!allowed.includes(req.user.role)) {
      return sendError(res, 403, "FORBIDDEN", "You are not allowed to do this");
    }
    next();
  };
}