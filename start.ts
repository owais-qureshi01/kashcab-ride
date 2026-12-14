import { randomBytes } from "node:crypto";
import { openDb } from "./db.ts";
import { createApp, seedAdmin } from "./app.ts";

const env = process.env;
let serverSecret = env.SERVER_SECRET ?? "";
if (serverSecret.length < 32) {
  if (env.NODE_ENV === "production") { console.error("SERVER_SECRET must be set (32+ characters) in production."); process.exit(1); }
  serverSecret = randomBytes(32).toString("hex");
  console.warn("SERVER_SECRET not set: using a temporary one. Set it in .env for real use.");
}
const db = openDb(env.DB_PATH ?? "./kashcab.db");
if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) seedAdmin(db, env.ADMIN_EMAIL, env.ADMIN_PASSWORD);
const razorpay = env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET ? { keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET } : undefined;
if (!razorpay) console.warn("Razorpay keys not set: payment endpoints return 'payments_not_configured'.");
const port = Number(env.PORT ?? 8787);
createApp(db, { serverSecret, corsOrigin: env.CORS_ORIGIN, razorpay, trustProxy: env.TRUST_PROXY === "1" }).listen(port, () => console.log(`KashCab API listening on http://localhost:${port}`));
