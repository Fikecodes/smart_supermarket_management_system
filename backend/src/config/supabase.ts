import "dotenv/config";
import { createClient } from "@supabase/supabase-js";

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const anonKey = process.env.SUPABASE_ANON_KEY;

// Fail fast: better to crash at startup than to fail mysteriously later.
if (!url || !serviceKey || !anonKey) {
  throw new Error(
    "Missing SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY or SUPABASE_ANON_KEY in backend/.env"
  );
}

// The server keeps no login session; every request carries its own token.
const options = { auth: { autoRefreshToken: false, persistSession: false } };

// Full access, bypasses RLS. Server only. Never send this key to a browser.
export const supabaseAdmin = createClient(url, serviceKey, options);

// A fresh public client per use, so one person's login never leaks into another's.
export const createAnonClient = () => createClient(url, anonKey, options);