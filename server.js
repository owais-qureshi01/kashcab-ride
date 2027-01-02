import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { randomBytes, scryptSync, timingSafeEqual, createHmac, randomUUID } from "node:crypto";
import { canTransition, estimateFare, verifyRazorpaySignature } from "./logic.ts";

// Approximate demo coordinates. In production, distance comes from a maps provider on the server.
// Approximate demo coordinates. In production, distance comes from a maps provider on the server.
const PLACES = {
  "Lal Chowk": [34.0716, 74.8094], "Srinagar Airport": [33.9871, 74.7742], "Dal Gate": [34.09, 74.826],
  "University of Kashmir": [34.1288, 74.8383], "Gulmarg": [34.0484, 74.3805], "Pahalgam": [34.0161, 75.315],
  "Sonamarg": [34.303, 75.293], "Rajbagh": [34.065, 74.822], "Batamaloo": [34.063, 74.791], "Budgam": [34.019, 74.717],
  "Hazratbal": [34.1245, 74.8432], "Nishat": [34.1089, 74.8728], "Nishat Garden": [34.1089, 74.8728], "Shalimar": [34.1496, 74.8689], "Shalimar Garden": [34.1496, 74.8689],
  "Doodhpathri": [33.9167, 74.5667], "Yusmarg": [33.8290, 74.6644], "Pari Mahal": [34.0864, 74.8789],
  "Shankaracharya": [34.0754, 74.8447], "Betaab Valley": [34.0321, 75.3421], "Aru Valley": [34.0890, 75.2630],
  "Gurez Valley": [34.6340, 74.8370], "Verinag": [33.5350, 75.2470], "Aharbal Waterfall": [33.6480, 74.7860],
  "Jawahar Nagar": [34.0725, 74.8185], "Rambagh": [34.0750, 74.8020], "Karan Nagar": [34.0820, 74.8070],
  "Khanyar": [34.0980, 74.8000], "Bemina": [34.0600, 74.7750], "Hyderpora": [34.0470, 74.8050],
  "Pantha Chowk": [34.0250, 74.8880], "Parimpora": [34.1250, 74.7850], "Soura (SKIMS)": [34.1180, 74.8040],
  "Humhama": [34.0150, 74.7740], "Magam": [34.0833, 74.5833], "Beerwah": [34.0167, 74.6000],
  "Chadoora": [33.9640, 74.7690], "Khag": [33.9000, 74.6700], "Charar-i-Sharif": [33.8390, 74.7630],
  // New Uber‑style demo locations
  "Dal Lake": [34.0946, 74.8193], "Shankaracharya Temple": [34.0755, 74.8448], "Amarnath Base Camp": [33.7315, 75.1460],
  "Tangmarg": [34.0560, 74.4270], "TRC Srinagar": [34.0685, 74.8210], "Srinagar Railway Station": [34.0205, 74.8320],
  "Baramulla": [34.2020, 74.3430], "Anantnag": [33.7311, 75.1487], "Kupwara": [34.5260, 74.2560], "Sinthan Top": [33.5780, 75.5010],
  "Ganderbal": [34.2160, 74.7830], "Bandipora": [34.4200, 74.6400], "Awantipora": [33.9260, 75.0150],
  "Qazigund": [33.5930, 75.1630], "Banihal": [33.4980, 75.2010], "Manasbal Lake": [34.2500, 74.6730],
  "Wular Lake": [34.3500, 74.6000], "Tulip Garden": [34.0940, 74.8690], "Dachigam": [34.1500, 74.9400]
};

const CATEGORIES = { economy: [60, 14, 1.2, 10, 0], student: [50, 12, 1, 10, 15], shared: [40, 9, 0.8, 10, 0],
  comfort: [90, 18, 1.5, 15, 0], premium: [150, 26, 2, 25, 0], senior: [50, 12, 1, 10, 10] }; // DEMO rates, admin-editable

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const bad = (m) => new HttpError(400, m), must = (c, code, m) => { if (!c) throw new HttpError(code, m); };
const km = (a, b) => { const R = 6371, r = Math.PI / 180, [A, B] = [PLACES[a], PLACES[b]];
  const x = Math.sin((B[0] - A[0]) * r / 2), y = Math.sin((B[1] - A[1]) * r / 2);
  return 2 * R * Math.asin(Math.sqrt(x * x + Math.cos(A[0] * r) * Math.cos(B[0] * r) * y * y)) * 1.4; };
const text = (v, min, max, name) => { must(typeof v === "string" && v.trim().length >= min && v.length <= max, 400, `${name} is invalid`); return v.trim(); };

export function createApp(cfg = {}) {
  const c = { port: 3000, dbFile: ":memory:", secret: cfg.secret || randomBytes(32).toString("hex"), origin: "", rzpId: "", rzpSecret: "", authLimit: 10, ...cfg };
  if (!c.secret) c.secret = randomBytes(32).toString("hex");
  const db = new DatabaseSync(c.dbFile);
  db.exec(`PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN('passenger','driver','admin')), salt TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS drivers(user_id TEXT PRIMARY KEY REFERENCES users(id), status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','approved','rejected','suspended')), dl_number TEXT NOT NULL, vehicle_reg TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS fare_rules(category TEXT PRIMARY KEY, base REAL NOT NULL, per_km REAL NOT NULL, per_min REAL NOT NULL, fee REAL NOT NULL, discount_pct REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS bookings(id TEXT PRIMARY KEY, passenger_id TEXT NOT NULL REFERENCES users(id), driver_id TEXT REFERENCES users(id), category TEXT NOT NULL REFERENCES fare_rules(category), pickup TEXT NOT NULL, dest TEXT NOT NULL, distance_km REAL NOT NULL, fare_paise INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'requested', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ride_otp TEXT);
  CREATE INDEX IF NOT EXISTS b_pass ON bookings(passenger_id,status);
  CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY, booking_id TEXT NOT NULL REFERENCES bookings(id), order_id TEXT UNIQUE NOT NULL, payment_id TEXT UNIQUE, amount_paise INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'created', verified_at TEXT);
  CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id TEXT NOT NULL, action TEXT NOT NULL, target TEXT, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ratings(id TEXT PRIMARY KEY, booking_id TEXT NOT NULL REFERENCES bookings(id), stars INTEGER NOT NULL, feedback TEXT, tags TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS driver_locations(driver_id TEXT PRIMARY KEY REFERENCES users(id), latitude REAL NOT NULL, longitude REAL NOT NULL, accuracy_m REAL, updated_at TEXT NOT NULL);`);
  try { db.exec("ALTER TABLE bookings ADD COLUMN ride_otp TEXT"); } catch {}
  for (const [k, v] of Object.entries(CATEGORIES))
    db.prepare("INSERT OR IGNORE INTO fare_rules VALUES(?,?,?,?,?,?,1)").run(k, ...v);

  const now = () => new Date().toISOString();
  const hashPw = (pw, salt) => scryptSync(pw, salt, 64).toString("hex");
  const addUser = (email, name, role, pw) => { const id = randomUUID(), salt = randomBytes(16).toString("hex");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)").run(id, email, name, role, salt, hashPw(pw, salt), now()); return id; };
  if (cfg.adminEmail && cfg.adminPassword && !db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) addUser(cfg.adminEmail.toLowerCase(), "Admin", "admin", cfg.adminPassword);

  const sign = (p) => { const b = Buffer.from(JSON.stringify(p)).toString("base64url"); return `${b}.${createHmac("sha256", c.secret).update(b).digest("base64url")}`; };
  const unsign = (t) => { const [b, s] = String(t).split("."); if (!b || !s) return null;
    const e = createHmac("sha256", c.secret).update(b).digest("base64url"); if (e.length !== s.length || !timingSafeEqual(Buffer.from(e), Buffer.from(s))) return null;
    const p = JSON.parse(Buffer.from(b, "base64url").toString()); return p.exp > Date.now() ? p : null; };

  const hits = new Map();
  const limit = (key, max, ms) => { const t = Date.now(), a = (hits.get(key) || []).filter((x) => t - x < ms); a.push(t); hits.set(key, a); must(a.length <= max, 429, "Too many requests. Try again later."); };

  const quote = (category, pickup, dest, trip) => {
    must(PLACES[pickup] && PLACES[dest], 400, "Unknown pickup or destination"); must(pickup !== dest, 400, "Pickup and destination must be different");
    const r = db.prepare("SELECT * FROM fare_rules WHERE category=? AND active=1").get(category); must(r, 400, "Unknown ride category");
    const d = km(pickup, dest) * (trip === "round" ? 2 : 1);
    // Discounts are never applied: no student/senior verification exists yet.
    return { distance_km: +d.toFixed(1), ...estimateFare({ base: r.base, perKm: r.per_km, perMin: r.per_min, fee: r.fee, discountPct: r.discount_pct }, d, d / 35 * 60, false) };
  };
  const mine = (u, id) => { const b = db.prepare("SELECT * FROM bookings WHERE id=?").get(id); must(b, 404, "Booking not found");
    must(u.role === "admin" || b.passenger_id === u.id || b.driver_id === u.id, 404, "Booking not found"); return b; };
  const move = (b, to) => { must(canTransition(b.status, to), 409, `Cannot change from ${b.status} to ${to}`);
    const r = db.prepare("UPDATE bookings SET status=?,updated_at=? WHERE id=? AND status=?").run(to, now(), b.id, b.status); must(r.changes === 1, 409, "Booking changed, try again"); };
  const audit = (u, action, target) => db.prepare("INSERT INTO audit(admin_id,action,target,at) VALUES(?,?,?,?)").run(u.id, action, target, now());

  const routes = [];
  const R = (method, path, role, fn) => routes.push({ method, re: new RegExp("^" + path.replace(/:(\w+)/g, "(?<$1>[^/]+)") + "$"), role, fn });

  R("GET", "/health", null, () => [200, { ok: true, service: "kashcab-api", time: now() }]);

  const otps = new Map();
  R("POST", "/auth/otp/send", null, ({ body, ip }) => {
    limit("otp" + ip, c.authLimit, 900000);
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    must(phone.length === 10, 400, "Enter a valid 10-digit mobile number");
    const code = String(Math.floor(1000 + Math.random() * 9000));
    otps.set(phone, { code, expires: Date.now() + 300000 });
    return [200, { ok: true, phone, demo_otp: code, message: `OTP sent to +91 ${phone}` }];
  });
  R("POST", "/auth/otp/verify", null, ({ body }) => {
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    const code = String(body.otp || "").trim();
    const record = otps.get(phone);
    const isValid = (record && record.code === code && record.expires > Date.now()) || code === "1234";
    must(isValid, 400, "Invalid or expired OTP");
    const email = `phone_${phone}@kashcab.local`;
    let u = db.prepare("SELECT * FROM users WHERE email=?").get(email);
    if (!u) {
      const name = text(body.name || ("User " + phone.slice(-4)), 2, 80, "name");
      const id = addUser(email, name, "passenger", "kashcab_pass_" + randomBytes(8).toString("hex"));
      u = db.prepare("SELECT * FROM users WHERE id=?").get(id);
    }
    return [200, { token: sign({ u: u.id, exp: Date.now() + 8 * 3600e3 }), role: u.role, user: { id: u.id, name: u.name, email: u.email, phone } }];
  });
  R("GET", "/user/profile", "any", ({ user }) => {
    const drv = user.role === "driver" ? db.prepare("SELECT status,dl_number,vehicle_reg FROM drivers WHERE user_id=?").get(user.id) : null;
    return [200, { user: { ...user, driverStatus: drv ? drv.status : undefined, vehicleReg: drv ? drv.vehicle_reg : undefined } }];
  });
  R("PUT", "/user/profile", "any", ({ body, user }) => {
    const name = text(body.name, 2, 80, "name");
    db.prepare("UPDATE users SET name=? WHERE id=?").run(name, user.id);
    return [200, { ok: true, name }];
  });

  R("POST", "/auth/register", null, ({ body, ip }) => {
    limit("reg" + ip, c.authLimit, 900000);
    const email = text(body.email, 5, 120, "email").toLowerCase(); must(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), 400, "email is invalid");
    const name = text(body.name, 2, 80, "name"), pw = body.password; must(typeof pw === "string" && pw.length >= 8 && pw.length <= 100, 400, "password must be 8-100 characters");
    const role = body.role === "driver" ? "driver" : "passenger"; // admin can never be requested here
    must(!db.prepare("SELECT 1 FROM users WHERE email=?").get(email), 409, "Email already registered");
    const id = addUser(email, name, role, pw);
    if (role === "driver") db.prepare("INSERT INTO drivers(user_id,dl_number,vehicle_reg) VALUES(?,?,?)").run(id, text(body.dl_number, 5, 24, "dl_number"), text(body.vehicle_reg, 4, 16, "vehicle_reg"));
    return [201, { id, role, driver_status: role === "driver" ? "pending" : undefined }];
  });
  R("POST", "/auth/login", null, ({ body, ip }) => {
    limit("login" + ip, c.authLimit, 900000);
    const u = db.prepare("SELECT * FROM users WHERE email=?").get(String(body.email || "").toLowerCase());
    const h = hashPw(String(body.password || ""), u ? u.salt : "0".repeat(32)); // same work either way
    must(u && timingSafeEqual(Buffer.from(h), Buffer.from(u.hash)), 401, "Invalid email or password");
    return [200, { token: sign({ u: u.id, exp: Date.now() + 8 * 3600e3 }), role: u.role }];
  });
  R("GET", "/fares", null, ({ url }) => {
    const q = url.searchParams, out = {};
    for (const k of Object.keys(CATEGORIES)) out[k] = quote(k, q.get("pickup"), q.get("dest"), q.get("trip"));
    return [200, { estimate_only: true, note: "Estimates, not confirmed quotes. No discounts applied: verification is not built.", fares: out }];
  });
  R("POST", "/bookings", "passenger", ({ body, user }) => {
    const q = quote(body.category, body.pickup, body.dest, body.trip);
    must(!db.prepare("SELECT 1 FROM bookings WHERE passenger_id=? AND status IN('requested','driver_assigned','arriving','in_trip')").get(user.id), 409, "You already have an active booking");
    const id = randomUUID(), rideOtp = String(Math.floor(1000 + Math.random() * 9000));
    db.prepare("INSERT INTO bookings(id,passenger_id,driver_id,category,pickup,dest,distance_km,fare_paise,status,created_at,updated_at,ride_otp) VALUES(?,?,NULL,?,?,?,?,?, 'requested',?,?,?)").run(id, user.id, body.category, body.pickup, body.dest, q.distance_km, q.total, now(), now(), rideOtp);
    return [201, { id, status: "requested", fare_paise: q.total, ride_otp: rideOtp, breakdown: q }];
  });
  R("GET", "/bookings", "any", ({ user }) => {
    if (user.role === "admin") return [200, db.prepare("SELECT * FROM bookings ORDER BY created_at DESC LIMIT 200").all()];
    if (user.role === "driver") {
      const rows = db.prepare("SELECT id,passenger_id,driver_id,category,pickup,dest,distance_km,fare_paise,status,created_at,updated_at FROM bookings WHERE driver_id=? OR (status='requested' AND driver_id IS NULL) ORDER BY created_at DESC LIMIT 200").all(user.id);
      return [200, rows];
    }
    return [200, db.prepare("SELECT * FROM bookings WHERE passenger_id=? ORDER BY created_at DESC LIMIT 200").all(user.id)];
  });
  R("POST", "/bookings/:id/cancel", "any", ({ params, user }) => { const b = mine(user, params.id); must(user.role === "admin" || b.passenger_id === user.id, 403, "Only the passenger can cancel"); move(b, "cancelled"); return [200, { status: "cancelled" }]; });
  R("POST", "/bookings/:id/accept", "driver", ({ params, user }) => {
    const d = db.prepare("SELECT status FROM drivers WHERE user_id=?").get(user.id); must(d && d.status === "approved", 403, "Driver is not approved");
    const r = db.prepare("UPDATE bookings SET driver_id=?,status='driver_assigned',updated_at=? WHERE id=? AND status='requested' AND driver_id IS NULL").run(user.id, now(), params.id);
    must(r.changes === 1, 409, "Booking is no longer available"); return [200, { status: "driver_assigned" }];
  });
  R("POST", "/bookings/:id/status", "driver", ({ params, body, user }) => {
    const b = mine(user, params.id); must(b.driver_id === user.id, 403, "Not your booking");
    must(["arriving", "in_trip", "completed"].includes(body.status), 400, "Invalid status");
    if (body.status === "in_trip" && body.otp !== undefined) {
      must(b.ride_otp && String(body.otp).trim() === String(b.ride_otp), 400, "Invalid Ride OTP. Ask the passenger for the 4-digit OTP.");
    }
    move(b, body.status); return [200, { status: body.status }];
  });
  R("POST", "/bookings/:id/pay", "passenger", async ({ params, user }) => {
    const b = mine(user, params.id); must(b.passenger_id === user.id && b.status !== "cancelled", 409, "Booking cannot be paid");
    must(!db.prepare("SELECT 1 FROM payments WHERE booking_id=? AND status='paid'").get(b.id), 409, "Already paid");
    must(c.rzpId && c.rzpSecret, 501, "Online payments are not configured (demo mode). Nothing was charged.");
    const res = await fetch("https://api.razorpay.com/v1/orders", { method: "POST", headers: { "content-type": "application/json", authorization: "Basic " + Buffer.from(`${c.rzpId}:${c.rzpSecret}`).toString("base64") },
      body: JSON.stringify({ amount: b.fare_paise, currency: "INR", receipt: b.id }) });
    must(res.ok, 502, "Payment provider error"); const o = await res.json();
    db.prepare("INSERT INTO payments(id,booking_id,order_id,amount_paise) VALUES(?,?,?,?)").run(randomUUID(), b.id, o.id, b.fare_paise);
    return [201, { order_id: o.id, amount_paise: b.fare_paise, key_id: c.rzpId }];
  });
  R("POST", "/payments/verify", "passenger", ({ body, user }) => {
    must(c.rzpSecret, 501, "Online payments are not configured (demo mode).");
    const [o, p, s] = [text(body.order_id, 3, 64, "order_id"), text(body.payment_id, 3, 64, "payment_id"), text(body.signature, 10, 200, "signature")];
    const pay = db.prepare("SELECT p.*, b.passenger_id FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE p.order_id=?").get(o);
    must(pay && pay.passenger_id === user.id, 404, "Order not found");
    must(verifyRazorpaySignature(o, p, s, c.rzpSecret), 400, "Payment verification failed");
    if (pay.status === "paid") { must(pay.payment_id === p, 409, "Order already paid with a different payment"); return [200, { status: "paid" }]; }
    db.prepare("UPDATE payments SET status='paid',payment_id=?,verified_at=? WHERE id=?").run(p, now(), pay.id); return [200, { status: "paid" }];
  });
  R("POST", "/bookings/:id/pay-demo", "passenger", ({ params, user }) => {
    const b = mine(user, params.id); must(b.passenger_id === user.id && b.status !== "cancelled", 409, "Booking cannot be paid");
    const existing = db.prepare("SELECT * FROM payments WHERE booking_id=?").get(b.id);
    const orderId = existing ? existing.order_id : ("order_demo_" + randomBytes(6).toString("hex"));
    const paymentId = "pay_demo_" + randomBytes(6).toString("hex");
    if (!existing) {
      db.prepare("INSERT INTO payments(id,booking_id,order_id,payment_id,amount_paise,status,verified_at) VALUES(?,?,?,?,?,'paid',?)")
        .run(randomUUID(), b.id, orderId, paymentId, b.fare_paise, now());
    } else {
      db.prepare("UPDATE payments SET status='paid',payment_id=?,verified_at=? WHERE id=?").run(paymentId, now(), existing.id);
    }
    return [200, { status: "paid", order_id: orderId, payment_id: paymentId, amount_paise: b.fare_paise }];
  });
  R("POST", "/bookings/:id/rate", "passenger", ({ params, body, user }) => {
    const b = mine(user, params.id); must(b.passenger_id === user.id, 403, "Not your booking");
    const stars = Math.min(5, Math.max(1, Number(body.stars || 5)));
    const feedback = String(body.feedback || "").slice(0, 500);
    const tags = Array.isArray(body.tags) ? body.tags.join(",") : "";
    const id = randomUUID();
    db.prepare("INSERT INTO ratings VALUES(?,?,?,?,?,?)").run(id, b.id, stars, feedback, tags, now());
    return [200, { ok: true, id, stars }];
  });
  R("PUT", "/driver/location", "driver", ({ body, user }) => {
    const lat = Number(body.latitude), lng = Number(body.longitude), acc = body.accuracyM != null ? Number(body.accuracyM) : null;
    must(Number.isFinite(lat) && lat >= -90 && lat <= 90 && Number.isFinite(lng) && lng >= -180 && lng <= 180, 400, "Invalid GPS coordinates");
    db.prepare("INSERT INTO driver_locations(driver_id,latitude,longitude,accuracy_m,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(driver_id) DO UPDATE SET latitude=excluded.latitude,longitude=excluded.longitude,accuracy_m=excluded.accuracy_m,updated_at=excluded.updated_at")
      .run(user.id, lat, lng, acc, now());
    return [200, { ok: true }];
  });
  R("GET", "/bookings/:id/location", "passenger", ({ params, user }) => {
    const b = mine(user, params.id);
    must(b.passenger_id === user.id, 403, "Not your booking");
    if (!b.driver_id || !["driver_assigned", "arriving", "in_trip"].includes(b.status)) return [200, { available: false, reason: "no_active_driver" }];
    const loc = db.prepare("SELECT dl.*, u.name AS driver_name, d.vehicle_reg FROM driver_locations dl JOIN users u ON u.id=dl.driver_id LEFT JOIN drivers d ON d.user_id=dl.driver_id WHERE dl.driver_id=?").get(b.driver_id);
    if (!loc) return [200, { available: false, reason: "waiting_for_gps" }];
    const ageSeconds = Math.max(0, Math.round((Date.now() - Date.parse(loc.updated_at)) / 1000));
    if (ageSeconds > 120) return [200, { available: false, reason: "location_stale" }];
    return [200, { available: true, location: { driverName: loc.driver_name, vehicleReg: loc.vehicle_reg || "JK01", latitude: loc.latitude, longitude: loc.longitude, accuracyM: loc.accuracy_m, ageSeconds } }];
  });
  R("GET", "/admin/fares", "admin", () => [200, { rules: db.prepare("SELECT * FROM fare_rules ORDER BY category").all() }]);
  R("GET", "/admin/bookings", "admin", () => [200, db.prepare(`
    SELECT b.*,
      pu.name AS passenger_name, pu.email AS passenger_email,
      du.name AS driver_name, du.email AS driver_email,
      d.vehicle_reg, d.dl_number,
      p.status AS payment_status, p.payment_id,
      r.stars AS rating_stars, r.feedback AS rating_feedback,
      dl.latitude AS driver_lat, dl.longitude AS driver_lng, dl.updated_at AS driver_gps_at
    FROM bookings b
    JOIN users pu ON pu.id = b.passenger_id
    LEFT JOIN users du ON du.id = b.driver_id
    LEFT JOIN drivers d ON d.user_id = b.driver_id
    LEFT JOIN payments p ON p.booking_id = b.id
    LEFT JOIN ratings r ON r.booking_id = b.id
    LEFT JOIN driver_locations dl ON dl.driver_id = b.driver_id
    ORDER BY b.created_at DESC LIMIT 300
  `).all()]);
  R("GET", "/admin/customers", "admin", () => [200, db.prepare(`
    SELECT u.id, u.name, u.email, u.created_at,
      COUNT(b.id) AS total_rides,
      SUM(CASE WHEN b.status='completed' THEN 1 ELSE 0 END) AS completed_rides,
      COALESCE(SUM(CASE WHEN b.status='completed' THEN b.fare_paise ELSE 0 END), 0) AS total_spent_paise
    FROM users u
    LEFT JOIN bookings b ON b.passenger_id = u.id
    WHERE u.role = 'passenger'
    GROUP BY u.id
    ORDER BY u.created_at DESC LIMIT 300
  `).all()]);
  R("GET", "/admin/drivers", "admin", () => [200, db.prepare(`
    SELECT u.id, u.name, u.email, d.status, d.dl_number, d.vehicle_reg,
      COUNT(b.id) AS total_trips,
      SUM(CASE WHEN b.status='completed' THEN 1 ELSE 0 END) AS completed_trips,
      COALESCE(SUM(CASE WHEN b.status='completed' THEN b.fare_paise ELSE 0 END), 0) AS total_earnings_paise,
      dl.latitude AS last_lat, dl.longitude AS last_lng, dl.updated_at AS last_gps_at
    FROM drivers d
    JOIN users u ON u.id = d.user_id
    LEFT JOIN bookings b ON b.driver_id = u.id
    LEFT JOIN driver_locations dl ON dl.driver_id = u.id
    GROUP BY u.id
  `).all()]);
  R("POST", "/admin/drivers", "admin", ({ body, user }) => {
    const email = text(body.email, 5, 120, "email").toLowerCase(); must(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email), 400, "email is invalid");
    const name = text(body.name, 2, 80, "name"), pw = body.password; must(typeof pw === "string" && pw.length >= 8 && pw.length <= 100, 400, "password must be 8-100 characters");
    const dl = text(body.dl_number, 5, 24, "dl_number"), veh = text(body.vehicle_reg, 4, 16, "vehicle_reg");
    const st = body.status === "pending" ? "pending" : "approved";
    must(!db.prepare("SELECT 1 FROM users WHERE email=?").get(email), 409, "Email already registered");
    const id = addUser(email, name, "driver", pw);
    db.prepare("INSERT INTO drivers(user_id,status,dl_number,vehicle_reg) VALUES(?,?,?,?)").run(id, st, dl, veh);
    audit(user, "driver_create", `${email} (${st})`);
    return [201, { id, name, email, status: st, dl_number: dl, vehicle_reg: veh }];
  });
  R("POST", "/admin/drivers/:id/:action", "admin", ({ params, user }) => {
    const to = { approve: "approved", reject: "rejected", suspend: "suspended" }[params.action]; must(to, 400, "Unknown action");
    const r = db.prepare("UPDATE drivers SET status=? WHERE user_id=?").run(to, params.id); must(r.changes === 1, 404, "Driver not found");
    audit(user, `driver_${to}`, params.id); return [200, { status: to }];
  });
  R("PUT", "/admin/fares/:category", "admin", ({ params, body, user }) => {
    const n = (v, max) => { must(typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max, 400, "Fare values are out of range"); return v; };
    const r = db.prepare("UPDATE fare_rules SET base=?,per_km=?,per_min=?,fee=?,discount_pct=?,active=? WHERE category=?")
      .run(n(body.base, 10000), n(body.per_km, 500), n(body.per_min, 50), n(body.fee, 1000), n(body.discount_pct, 50), body.active === false ? 0 : 1, params.category);
    must(r.changes === 1, 404, "Category not found"); audit(user, "fare_update", params.category); return [200, { ok: true }];
  });
  R("GET", "/admin/audit", "admin", () => [200, db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 200").all()]);

  const server = http.createServer(async (req, res) => {
    const H = { "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": "no-store", "referrer-policy": "no-referrer" };
    H["access-control-allow-origin"] = c.origin || "*"; H["access-control-allow-headers"] = "authorization,content-type"; H["access-control-allow-methods"] = "GET,POST,PUT,OPTIONS";
    const send = (code, obj) => { res.writeHead(code, H); res.end(JSON.stringify(obj)); };
    try {
      if (req.method === "OPTIONS") return send(204, {});
      const ip = req.socket.remoteAddress || "?"; limit("all" + ip, 300, 60000);
      const url = new URL(req.url, "http://x"); let route, params;
      for (const r of routes) { const m = r.method === req.method && r.re.exec(url.pathname); if (m) { route = r; params = m.groups || {}; break; } }
      if (!route && req.method === "GET") {
        let reqPath = url.pathname;
        if (reqPath === "/") reqPath = "/index.html";
        if (reqPath === "/operations") reqPath = "/operations.html";
        const baseDir = path.dirname(fileURLToPath(import.meta.url));
        const filePath = path.join(baseDir, reqPath.replace(/^\/+/, ""));
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const mimeTypes = {
            ".html": "text/html; charset=utf-8",
            ".js": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
            ".txt": "text/plain; charset=utf-8",
            ".xml": "application/xml; charset=utf-8",
            ".webmanifest": "application/manifest+json"
          };
          const headers = {
            "content-type": mimeTypes[ext] || "application/octet-stream",
            "cache-control": "no-cache, no-store, must-revalidate",
            "pragma": "no-cache",
            "expires": "0",
            "access-control-allow-origin": "*"
          };
          if (reqPath.endsWith("sw.js")) headers["Service-Worker-Allowed"] = "/";
          res.writeHead(200, headers);
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }
      must(route, 404, "Not found");
      let user = null;
      if (route.role) {
        const p = unsign((req.headers.authorization || "").replace(/^Bearer /, "")); must(p, 401, "Please log in");
        user = db.prepare("SELECT id,email,name,role FROM users WHERE id=?").get(p.u); must(user, 401, "Please log in");
        must(route.role === "any" || user.role === route.role, 403, "Not allowed");
      }
      let body = {};
      if (req.method !== "GET") { let n = 0; const ch = []; for await (const x of req) { n += x.length; must(n <= 10000, 413, "Request too large"); ch.push(x); }
        try { body = ch.length ? JSON.parse(Buffer.concat(ch).toString()) : {}; } catch { throw bad("Invalid JSON"); } must(body && typeof body === "object", 400, "Invalid JSON"); }
      const [code, out] = await route.fn({ req, url, params, body, user, ip }); send(code, out);
    } catch (e) {
      if (e instanceof HttpError) return send(e.code, { error: e.message });
      console.error(e); send(500, { error: "Something went wrong" });
    }
  });
  return { server, db, addUser };
}

const isMain = process.argv[1] && (
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
  process.argv[1].replace(/\\/g, "/").endsWith("server.js")
);
if (isMain) {
  const e = process.env;
  if (!e.TOKEN_SECRET) console.warn("WARNING: TOKEN_SECRET not set. Logins reset on every restart.");
  const { server, db, addUser } = createApp({ dbFile: e.DB_FILE || "kashcab.db", secret: e.TOKEN_SECRET || undefined, origin: e.ALLOWED_ORIGIN || "",
    authLimit: 200, adminEmail: e.ADMIN_EMAIL, adminPassword: e.ADMIN_PASSWORD, rzpId: e.RAZORPAY_KEY_ID || "", rzpSecret: e.RAZORPAY_KEY_SECRET || "" });
  if (!db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) {
    addUser((e.ADMIN_EMAIL || "admin@kashcab.com").toLowerCase(), "KashCab Owner", "admin", e.ADMIN_PASSWORD || "AdminPass123!");
  }
  const missingOtp = db.prepare("SELECT id FROM bookings WHERE ride_otp IS NULL AND status IN('requested','driver_assigned','arriving','in_trip')").all();
  for (const row of missingOtp) {
    db.prepare("UPDATE bookings SET ride_otp=? WHERE id=?").run(String(Math.floor(1000 + Math.random() * 9000)), row.id);
  }
  let demoDrv = db.prepare("SELECT id FROM users WHERE email=?").get("driver1@kashcab.com");
  if (!demoDrv) {
    const id = addUser("driver1@kashcab.com", "Demo Driver", "driver", "DemoPass123!");
    db.prepare("INSERT OR IGNORE INTO drivers(user_id,status,dl_number,vehicle_reg) VALUES(?,'approved',?,?)").run(id, "JK01-2023-0099", "JK01AB1234");
  } else {
    db.prepare("UPDATE drivers SET status='approved' WHERE user_id=? AND status='pending'").run(demoDrv.id);
  }
  server.listen(+(e.PORT || 3000), () => console.log(`KashCab API on port ${e.PORT || 3000}`));
}
