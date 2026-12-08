import "dotenv/config";
import express from "express";
import cors from "cors";
import type { Request, Response, NextFunction } from "express";
import { supabaseAdmin } from "./config/supabase";
import authRoutes from "./routes/auth";
import categoryRoutes from "./routes/categories";
import productRoutes from "./routes/products";
import inventoryRoutes from "./routes/inventory";            // NEW
import stockMovementRoutes from "./routes/stockMovements";   // NEW

const app = express();

app.use(cors());
app.use(express.json());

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
app.use("/api/v1/categories", categoryRoutes);
app.use("/api/v1/products", productRoutes);
app.use("/api/v1/inventory", inventoryRoutes);                 // NEW
app.use("/api/v1/stock-movements", stockMovementRoutes);       // NEW

app.use((_req, res) => {
  res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: { code: "SERVER_ERROR", message: "Something went wrong" } });
});

const port = Number(process.env.PORT) || 4000;
app.listen(port, () => {
  console.log(`API running on http://localhost:${port}`);
});