import type { Response } from "express";
import { z } from "zod";

// One error shape for the whole API: { error: { code, message, details? } }
export function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  details?: unknown
): void {
  res.status(status).json({ error: { code, message, ...(details ? { details } : {}) } });
}

// Validates data against a Zod schema.
// Returns the clean data, or sends a 400 error and returns null.
export function parseOrFail<S extends z.ZodType>(
  schema: S,
  data: unknown,
  res: Response
): z.infer<S> | null {
  const result = schema.safeParse(data);
  if (!result.success) {
    sendError(res, 400, "INVALID_INPUT", "Invalid input", result.error.issues);
    return null;
  }
  return result.data;
}

export const idSchema = z.string().uuid();

// Shared money validator: non-negative, at most 1,000,000, and at most 2 decimals.
export const money = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine(
    (value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6,
    "Use at most 2 decimals"
  );
