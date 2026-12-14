import http from "node:http";
import { randomBytes, scryptSync, timingSafeEqual, createHash, createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canTransition, estimateFare, verifyRazorpaySignature } from "./logic.ts";
import type { BookingStatus } from "./logic.ts";
import { PLACES, roadKm } from "./places.ts";

export type Config = { serverSecret: string; corsOrigin?: string; razorpay?: { keyId: string; keySecret: string }; trustProxy?: boolean };
type Row = Record<string, any>;
type Role = "passenger" | "driver" | "admin";
type Ctx = { req: http.IncomingMessage; user: Row | null; params: string[]; body: Row; ip: string };
type Route = { method: string; re: RegExp; auth: "none" | "optional" | Role[]; status?: number; fn: (c: Ctx) => unknown };

class HttpError extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message?: string) { super(message ?? code); this.status = status; this.code = code; }
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => Date.now();
const SESSION_MS = 7 * 24 * 3600 * 1000;

function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(pw, salt, 64).toString("hex")}`;
}
function checkPassword(pw: string, stored: string): boolean {
  const [, salt, hash] = stored.split("$");
  const a = scryptSync(pw, salt, 64), b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
const DUMMY_HASH = hashPassword("dummy-password-for-timing");

// ---------- validation ----------
function str(v: unknown, field: string, min: number, max: number): string {
  if (typeof v !== "string") throw new HttpError(400, "invalid_input", `${field} is required`);
  const s = v.trim();
  if (s.length < min || s.length > max) throw new HttpError(400, "invalid_input", `${field} must be ${min}-${max} characters`);
  return s;
}
function num(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new HttpError(400, "invalid_input", `${field} must be a number from ${min} to ${max}`);
  return v;
}
function email(v: unknown): string {
  const e = str(v, "email", 5, 254).toLowerCase();
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e)) throw new HttpError(400, "invalid_input", "email is not valid");
  return e;
}
const isUnique = (e: unknown) => String((e as Error)?.message ?? "").includes("UNIQUE");

function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
}
function audit(db: DatabaseSync, adminId: number, action: string, target: string) {
  db.prepare("INSERT INTO audit_logs(admin_id,action,target,at) VALUES(?,?,?,?)").run(adminId, action, target, now());
}

export function seedAdmin(db: DatabaseSync, adminEmail: string, password: string) {
  if (db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) return;
  db.prepare("INSERT INTO users(email,name,password_hash,role,created_at) VALUES(?,?,?,?,?)").run(adminEmail.toLowerCase(), "Administrator", hashPassword(password), "admin", now());
}

export function createApp(db: DatabaseSync, cfg: Config) {
  const hits = new Map<string, { n: number; t: number }>();
  function limit(key: string, max: number, windowMs: number) {
    const t = now(), h = hits.get(key);
    if (!h || t - h.t > windowMs) { hits.set(key, { n: 1, t }); return; }
    if (++h.n > max) throw new HttpError(429, "too_many_requests", "Too many attempts. Try again later.");
  }

  function hasVerification(userId: number, kind: string): boolean {
    return !!db.prepare("SELECT 1 FROM verifications WHERE user_id=? AND kind=? AND status='approved' AND expires_at>?").get(userId, kind, now());
  }

  // All money is computed here on the server, in paise. The client never sends a price or a distance.
  function computeFare(user: Row | null, b: Row, category: string) {
    const pickup = str(b.pickup, "pickup", 1, 60), dest = str(b.dest, "dest", 1, 60);
    if (!Object.hasOwn(PLACES, pickup) || !Object.hasOwn(PLACES, dest)) throw new HttpError(400, "invalid_location", "Unknown pickup or destination");
    if (pickup === dest) throw new HttpError(400, "same_location", "Pickup and destination must be different");
    if (b.trip !== undefined && b.trip !== "oneway" && b.trip !== "round") throw new HttpError(400, "invalid_input", "trip must be oneway or round");
    const trip = b.trip === "round" ? "round" : "oneway";
    const rule = db.prepare("SELECT * FROM fare_rules WHERE category=? AND active=1").get(category) as Row | undefined;
    if (!rule) throw new HttpError(400, "unknown_category", "Unknown ride category");
    const km = Math.max(0.1, Math.round(roadKm(pickup, dest) * (trip === "round" ? 2 : 1) * 10) / 10);
    const minutes = Math.round((km / 35) * 60);
    const verified = rule.discount_pct > 0 && !!user && hasVerification(user.id, category);
    const fare = estimateFare({ base: rule.base, perKm: rule.per_km, perMin: rule.per_min, fee: rule.fee, discountPct: rule.discount_pct }, km, minutes, verified);
    return { pickup, dest, category, trip, km, minutes, fare, discountApplied: verified };
  }

  const bookingOut = (b: Row) => ({ id: b.id, category: b.category, pickup: b.pickup, dest: b.dest, trip: b.trip, distanceKm: b.distance_km, farePaise: b.fare_paise, status: b.status, driverId: b.driver_id, createdAt: b.created_at });
  const getBooking = (id: number) => db.prepare("SELECT * FROM bookings WHERE id=?").get(id) as Row | undefined;
  const ACTIVE = "('requested','driver_assigned','arriving','in_trip')";

  function newSession(userId: number): string {
    const token = randomBytes(32).toString("hex");
    db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").run(sha(token), userId, now() + SESSION_MS);
    return token;
  }

  const routes: Route[] = [
    { method: "GET", re: /^\/api\/health$/, auth: "none", fn: () => ({ ok: true }) },
    { method: "GET", re: /^\/api\/places$/, auth: "none", fn: () => ({ places: Object.keys(PLACES) }) },

    // ----- auth -----
    { method: "POST", re: /^\/api\/auth\/register$/, auth: "none", status: 201, fn: (c) => {
      limit(`reg:${c.ip}`, 20, 3600_000);
      const addr = email(c.body.email), name = str(c.body.name, "name", 2, 80), pw = str(c.body.password, "password", 8, 128);
      const role = c.body.role ?? "passenger";
      if (role !== "passenger" && role !== "driver") throw new HttpError(400, "invalid_role", "role must be passenger or driver");
      let phone: string | null = null;
      if (c.body.phone !== undefined) { phone = str(c.body.phone, "phone", 10, 14); if (!/^\+?[0-9]{10,13}$/.test(phone)) throw new HttpError(400, "invalid_input", "phone is not valid"); }
      const licence = role === "driver" ? str(c.body.licenceNo, "licenceNo", 5, 20) : "";
      const vehicle = role === "driver" ? str(c.body.vehicleReg, "vehicleReg", 5, 15) : "";
      try {
        const id = tx(db, () => {
          const r = db.prepare("INSERT INTO users(email,name,phone,password_hash,role,created_at) VALUES(?,?,?,?,?,?)").run(addr, name, phone, hashPassword(pw), role, now());
          const uid = Number(r.lastInsertRowid);
          if (role === "driver") db.prepare("INSERT INTO driver_profiles(user_id,licence_no,vehicle_reg) VALUES(?,?,?)").run(uid, licence, vehicle);
          return uid;
        });
        return { token: newSession(id), role, driverStatus: role === "driver" ? "pending" : undefined };
      } catch (e) { if (isUnique(e)) throw new HttpError(409, "email_taken", "An account with this email already exists"); throw e; }
    } },
    { method: "POST", re: /^\/api\/auth\/login$/, auth: "none", fn: (c) => {
      const addr = email(c.body.email), pw = str(c.body.password, "password", 1, 128);
      limit(`login:${c.ip}:${addr}`, 10, 15 * 60_000);
      const u = db.prepare("SELECT * FROM users WHERE email=?").get(addr) as Row | undefined;
      const ok = checkPassword(pw, u ? u.password_hash : DUMMY_HASH); // same work whether or not the user exists
      if (!u || !ok) throw new HttpError(401, "invalid_credentials", "Wrong email or password");
      return { token: newSession(u.id), role: u.role };
    } },
    { method: "POST", re: /^\/api\/auth\/logout$/, auth: ["passenger", "driver", "admin"], fn: (c) => {
      db.prepare("DELETE FROM sessions WHERE token_hash=?").run(sha(String(c.req.headers.authorization).slice(7)));
      return { ok: true };
    } },
    { method: "GET", re: /^\/api\/me$/, auth: ["passenger", "driver", "admin"], fn: (c) => {
      const u = c.user!;
      const d = u.role === "driver" ? (db.prepare("SELECT status FROM driver_profiles WHERE user_id=?").get(u.id) as Row) : undefined;
      return { id: u.id, name: u.name, email: u.email, role: u.role, driverStatus: d?.status };
    } },

    // ----- fares and bookings -----
    { method: "POST", re: /^\/api\/fares\/quote$/, auth: "optional", fn: (c) => {
      const cats = c.body.category !== undefined ? [str(c.body.category, "category", 1, 30)] : (db.prepare("SELECT category FROM fare_rules WHERE active=1").all() as Row[]).map((r) => r.category);
      return { estimate: true, notice: "Estimate only, not a confirmed quote.", currency: "INR", quotes: cats.map((cat) => {
        const q = computeFare(c.user, c.body, cat);
        return { category: cat, km: q.km, minutes: q.minutes, discountApplied: q.discountApplied, breakdownPaise: q.fare };
      }) };
    } },
    { method: "POST", re: /^\/api\/bookings$/, auth: ["passenger"], status: 201, fn: (c) => {
      limit(`book:${c.user!.id}`, 20, 3600_000);
      const q = computeFare(c.user, c.body, str(c.body.category, "category", 1, 30));
      return tx(db, () => {
        if (db.prepare(`SELECT 1 FROM bookings WHERE passenger_id=? AND status IN ${ACTIVE}`).get(c.user!.id)) throw new HttpError(409, "active_booking_exists", "You already have an active booking");
        const t = now();
        const r = db.prepare("INSERT INTO bookings(passenger_id,category,pickup,dest,trip,distance_km,fare_paise,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(c.user!.id, q.category, q.pickup, q.dest, q.trip, q.km, q.fare.total, t, t);
        return { booking: bookingOut(getBooking(Number(r.lastInsertRowid))!), breakdownPaise: q.fare, estimate: true };
      });
    } },
    { method: "GET", re: /^\/api\/bookings$/, auth: ["passenger", "driver"], fn: (c) => {
      const col = c.user!.role === "driver" ? "driver_id" : "passenger_id";
      return { bookings: (db.prepare(`SELECT * FROM bookings WHERE ${col}=? ORDER BY id DESC LIMIT 100`).all(c.user!.id) as Row[]).map(bookingOut) };
    } },
    { method: "POST", re: /^\/api\/bookings\/(\d+)\/cancel$/, auth: ["passenger", "admin"], fn: (c) => {
      const b = getBooking(Number(c.params[0]));
      if (!b || (c.user!.role !== "admin" && b.passenger_id !== c.user!.id)) throw new HttpError(404, "not_found");
      if (!canTransition(b.status as BookingStatus, "cancelled")) throw new HttpError(409, "cannot_cancel", `A booking that is ${b.status} cannot be cancelled`);
      db.prepare("UPDATE bookings SET status='cancelled', updated_at=? WHERE id=? AND status=?").run(now(), b.id, b.status);
      if (c.user!.role === "admin") audit(db, c.user!.id, "cancel_booking", String(b.id));
      return { booking: bookingOut(getBooking(b.id)!) };
    } },

    // ----- student / senior verification -----
    { method: "POST", re: /^\/api\/verification$/, auth: ["passenger"], status: 201, fn: (c) => {
      const kind = c.body.kind;
      if (kind !== "student" && kind !== "senior") throw new HttpError(400, "invalid_input", "kind must be student or senior");
      const detail = str(c.body.detail, "detail", 2, 100), idNo = str(c.body.idNumber, "idNumber", 4, 30).toUpperCase().replace(/\s+/g, "");
      const idHash = createHmac("sha256", cfg.serverSecret).update(`${kind}:${idNo}`).digest("hex"); // raw ID number is never stored
      try {
        const r = db.prepare("INSERT INTO verifications(user_id,kind,detail,id_hash,created_at) VALUES(?,?,?,?,?)").run(c.user!.id, kind, detail, idHash, now());
        return { id: Number(r.lastInsertRowid), status: "pending" };
      } catch (e) { if (isUnique(e)) throw new HttpError(409, "duplicate_claim", "This ID or account already has a pending or approved claim"); throw e; }
    } },

    // ----- payments -----
    { method: "POST", re: /^\/api\/payments\/order$/, auth: ["passenger"], status: 201, fn: async (c) => {
      if (!cfg.razorpay) throw new HttpError(503, "payments_not_configured", "Razorpay keys are not set. Payments are disabled.");
      limit(`pay:${c.user!.id}`, 30, 3600_000);
      const b = getBooking(Number(c.body.bookingId));
      if (!b || b.passenger_id !== c.user!.id) throw new HttpError(404, "not_found");
      if (b.status === "cancelled") throw new HttpError(409, "booking_cancelled");
      if (db.prepare("SELECT 1 FROM payments WHERE booking_id=? AND status='paid'").get(b.id)) throw new HttpError(409, "already_paid");
      const res = await fetch("https://api.razorpay.com/v1/orders", { method: "POST",
        headers: { "content-type": "application/json", authorization: "Basic " + Buffer.from(`${cfg.razorpay.keyId}:${cfg.razorpay.keySecret}`).toString("base64") },
        body: JSON.stringify({ amount: b.fare_paise, currency: "INR", receipt: `bk_${b.id}` }) }); // amount comes from the database, never the client
      if (!res.ok) throw new HttpError(502, "payment_provider_error");
      const order = (await res.json()) as Row;
      db.prepare("INSERT INTO payments(booking_id,order_id,amount_paise) VALUES(?,?,?)").run(b.id, String(order.id), b.fare_paise);
      return { orderId: order.id, amountPaise: b.fare_paise, keyId: cfg.razorpay.keyId };
    } },
    { method: "POST", re: /^\/api\/payments\/verify$/, auth: ["passenger"], fn: (c) => {
      if (!cfg.razorpay) throw new HttpError(503, "payments_not_configured");
      const orderId = str(c.body.orderId, "orderId", 5, 60), paymentId = str(c.body.paymentId, "paymentId", 5, 60), sig = str(c.body.signature, "signature", 10, 200);
      const p = db.prepare("SELECT p.* FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE p.order_id=? AND b.passenger_id=?").get(orderId, c.user!.id) as Row | undefined;
      if (!p) throw new HttpError(404, "not_found");
      if (p.status === "paid") return { status: "paid" };
      if (!verifyRazorpaySignature(orderId, paymentId, sig, cfg.razorpay.keySecret)) throw new HttpError(400, "invalid_signature", "Payment could not be verified");
      try { db.prepare("UPDATE payments SET payment_id=?, status='paid', verified_at=? WHERE order_id=? AND status='created'").run(paymentId, now(), orderId); }
      catch (e) { if (isUnique(e)) throw new HttpError(409, "payment_already_used"); throw e; }
      return { status: "paid" };
    } },

    // ----- driver -----
    { method: "GET", re: /^\/api\/driver\/requests$/, auth: ["driver"], fn: (c) => {
      requireApproved(c.user!.id);
      return { requests: (db.prepare("SELECT * FROM bookings WHERE status='requested' ORDER BY id LIMIT 50").all() as Row[]).map(bookingOut) };
    } },
    { method: "POST", re: /^\/api\/driver\/bookings\/(\d+)\/accept$/, auth: ["driver"], fn: (c) => {
      requireApproved(c.user!.id);
      return tx(db, () => {
        if (db.prepare(`SELECT 1 FROM bookings WHERE driver_id=? AND status IN ${ACTIVE}`).get(c.user!.id)) throw new HttpError(409, "driver_busy", "Finish your current trip first");
        const r = db.prepare("UPDATE bookings SET driver_id=?, status='driver_assigned', updated_at=? WHERE id=? AND status='requested'").run(c.user!.id, now(), Number(c.params[0]));
        if (r.changes !== 1) throw new HttpError(409, "not_available", "This booking is no longer available");
        return { booking: bookingOut(getBooking(Number(c.params[0]))!) };
      });
    } },
    { method: "POST", re: /^\/api\/driver\/bookings\/(\d+)\/status$/, auth: ["driver"], fn: (c) => {
      const next = c.body.status as BookingStatus;
      if (!["arriving", "in_trip", "completed"].includes(next)) throw new HttpError(400, "invalid_input", "status must be arriving, in_trip or completed");
      const b = getBooking(Number(c.params[0]));
      if (!b || b.driver_id !== c.user!.id) throw new HttpError(404, "not_found");
      if (!canTransition(b.status as BookingStatus, next)) throw new HttpError(409, "invalid_transition", `Cannot move from ${b.status} to ${next}`);
      db.prepare("UPDATE bookings SET status=?, updated_at=? WHERE id=? AND status=?").run(next, now(), b.id, b.status);
      return { booking: bookingOut(getBooking(b.id)!) };
    } },

    // ----- admin (every route checked on the server) -----
    { method: "GET", re: /^\/api\/admin\/drivers$/, auth: ["admin"], fn: () => ({ drivers: db.prepare("SELECT u.id,u.name,u.email,d.status,d.licence_no AS licenceNo,d.vehicle_reg AS vehicleReg FROM driver_profiles d JOIN users u ON u.id=d.user_id ORDER BY u.id DESC LIMIT 200").all() }) },
    { method: "POST", re: /^\/api\/admin\/drivers\/(\d+)\/(approve|reject|suspend)$/, auth: ["admin"], fn: (c) => {
      const d = db.prepare("SELECT status FROM driver_profiles WHERE user_id=?").get(Number(c.params[0])) as Row | undefined;
      if (!d) throw new HttpError(404, "not_found");
      const allowed: Record<string, [string[], string]> = { approve: [["pending", "suspended"], "approved"], reject: [["pending"], "rejected"], suspend: [["approved"], "suspended"] };
      const [from, to] = allowed[c.params[1]];
      if (!from.includes(d.status)) throw new HttpError(409, "invalid_transition", `Cannot ${c.params[1]} a ${d.status} driver`);
      db.prepare("UPDATE driver_profiles SET status=?, reviewed_by=?, reviewed_at=? WHERE user_id=?").run(to, c.user!.id, now(), Number(c.params[0]));
      audit(db, c.user!.id, `driver_${to}`, c.params[0]);
      return { driverId: Number(c.params[0]), status: to };
    } },
    { method: "GET", re: /^\/api\/admin\/bookings$/, auth: ["admin"], fn: () => ({ bookings: (db.prepare("SELECT * FROM bookings ORDER BY id DESC LIMIT 200").all() as Row[]).map(bookingOut) }) },
    { method: "GET", re: /^\/api\/admin\/fare-rules$/, auth: ["admin"], fn: () => ({ rules: db.prepare("SELECT * FROM fare_rules").all() }) },
    { method: "PUT", re: /^\/api\/admin\/fare-rules\/([a-z]{1,30})$/, auth: ["admin"], fn: (c) => {
      if (!db.prepare("SELECT 1 FROM fare_rules WHERE category=?").get(c.params[0])) throw new HttpError(404, "not_found");
      const v = [num(c.body.base, "base", 0, 10000), num(c.body.perKm, "perKm", 0, 1000), num(c.body.perMin, "perMin", 0, 100), num(c.body.fee, "fee", 0, 1000), num(c.body.discountPct, "discountPct", 0, 50)];
      db.prepare("UPDATE fare_rules SET base=?,per_km=?,per_min=?,fee=?,discount_pct=? WHERE category=?").run(...v, c.params[0]);
      audit(db, c.user!.id, "update_fare_rule", c.params[0]);
      return { ok: true };
    } },
    { method: "GET", re: /^\/api\/admin\/verifications$/, auth: ["admin"], fn: () => ({ verifications: db.prepare("SELECT v.id,v.user_id AS userId,u.name,v.kind,v.detail,v.status FROM verifications v JOIN users u ON u.id=v.user_id ORDER BY v.id DESC LIMIT 200").all() }) },
    { method: "POST", re: /^\/api\/admin\/verifications\/(\d+)\/(approve|reject)$/, auth: ["admin"], fn: (c) => {
      const to = c.params[1] === "approve" ? "approved" : "rejected";
      const r = db.prepare("UPDATE verifications SET status=?, reviewed_by=?, reviewed_at=?, expires_at=? WHERE id=? AND status='pending'")
        .run(to, c.user!.id, now(), to === "approved" ? now() + 365 * 24 * 3600_000 : null, Number(c.params[0]));
      if (r.changes !== 1) throw new HttpError(409, "not_pending", "Only pending claims can be reviewed");
      audit(db, c.user!.id, `verification_${to}`, c.params[0]);
      return { status: to };
    } },
    { method: "GET", re: /^\/api\/admin\/audit$/, auth: ["admin"], fn: () => ({ logs: db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200").all() }) },
  ];

  function requireApproved(userId: number) {
    const d = db.prepare("SELECT status FROM driver_profiles WHERE user_id=?").get(userId) as Row | undefined;
    if (d?.status !== "approved") throw new HttpError(403, "driver_not_approved", "Only approved drivers can use this");
  }
  function sessionUser(req: http.IncomingMessage): Row | null {
    const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "");
    if (!m) return null;
    return (db.prepare("SELECT u.id,u.email,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?").get(sha(m[1]), now()) as Row | undefined) ?? null;
  }
  async function readJson(req: http.IncomingMessage): Promise<Row> {
    const chunks: Buffer[] = []; let size = 0;
    for await (const ch of req) { size += (ch as Buffer).length; if (size > 100_000) throw new HttpError(413, "payload_too_large"); chunks.push(ch as Buffer); }
    if (!chunks.length) return {};
    let v: unknown;
    try { v = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "invalid_json"); }
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new HttpError(400, "invalid_json", "Body must be a JSON object");
    return v as Row;
  }

  return http.createServer(async (req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
        ...(cfg.corsOrigin && req.headers.origin === cfg.corsOrigin ? { "access-control-allow-origin": cfg.corsOrigin, "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET,POST,PUT,OPTIONS", vary: "origin" } : {}) });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.method === "OPTIONS") return send(204, {});
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const ip = (cfg.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "") || req.socket.remoteAddress || "unknown";
      let pathMatched = false;
      for (const r of routes) {
        const m = r.re.exec(path);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== req.method) continue;
        limit(`ip:${ip}`, 600, 60_000);
        const user = r.auth === "none" ? null : sessionUser(req);
        if (Array.isArray(r.auth)) {
          if (!user) throw new HttpError(401, "unauthenticated", "Please log in");
          if (!r.auth.includes(user.role as Role)) throw new HttpError(403, "forbidden", "You are not allowed to do this");
        }
        const body = req.method === "GET" ? {} : await readJson(req);
        return send(r.status ?? 200, await r.fn({ req, user, params: m.slice(1), body, ip }));
      }
      throw pathMatched ? new HttpError(405, "method_not_allowed") : new HttpError(404, "not_found");
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.code, message: e.message });
      console.error("Unhandled error:", (e as Error).message);
      send(500, { error: "server_error", message: "Something went wrong" });
    }
  });
}
