import "dotenv/config";
import express from "express";
import cors from "cors";
import type { Request, Response, NextFunction } from "express";
import { supabaseAdmin } from "./config/supabase";
import authRoutes from "./routes/auth";
import categoryRoutes from "./routes/categories";   // NEW
import productRoutes from "./routes/products";      // NEW

const app = express();

// ---------- Middleware: runs on every request, in this order ----------
app.use(cors());
app.use(express.json());

// ---------- Routes ----------
app.get("/api/v1/health", (_req, res) => {
  res.json({ status: "ok", service: "smart-supermarket-api" });
});

// TEMPORARY: proves the server can reach the database
app.get("/api/v1/health/db", async (_req, res) => {
  const { error, count } = await supabaseAdmin
    .from("categories")
    .select("id", { count: "exact", head: true });

  if (error) {
    console.error(error);
    res.status(500).json({ status: "error", message: "Database not reachable" });
    return;
  }
  res.json({ status: "ok", categories: count });
});

app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/categories", categoryRoutes);      // NEW
app.use("/api/v1/products", productRoutes);         // NEW

// ---------- Unknown URL -> clean 404 ----------
app.use((_req, res) => {
  res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
});

// ---------- Any unexpected crash -> clean 500, never leak details ----------
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: { code: "SERVER_ERROR", message: "Something went wrong" } });
});

const port = Number(process.env.PORT) || 4000;
app.listen(port, () => {
  console.log(`API running on http://localhost:${port}`);
});