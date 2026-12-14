import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createApp } from "./server.js";

let app, base;
const call = async (method, path, body, token) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
const signup = async (email, role = "passenger", extra = {}) => {
  await call("POST", "/auth/register", { email, name: "Test User", password: "password123", role, ...extra });
  return (await call("POST", "/auth/login", { email, password: "password123" })).body.token;
};

before(async () => {
  app = createApp({ authLimit: 1000, adminEmail: "admin@test.com", adminPassword: "adminpass123", rzpSecret: "test_secret", rzpId: "test_id" });
  await new Promise((r) => app.server.listen(0, r));
  base = "http://127.0.0.1:" + app.server.address().port;
});
after(() => app.server.close());

test("register validates input and never allows admin role", async () => {
  assert.equal((await call("POST", "/auth/register", { email: "bad", name: "A", password: "short" })).status, 400);
  const r = await call("POST", "/auth/register", { email: "sneaky@test.com", name: "Sneaky", password: "password123", role: "admin" });
  assert.equal(r.status, 201); assert.equal(r.body.role, "passenger");
});
test("login rejects wrong password", async () => {
  assert.equal((await call("POST", "/auth/login", { email: "sneaky@test.com", password: "nope-nope-1" })).status, 401);
});
test("routes need a login", async () => {
  assert.equal((await call("GET", "/bookings")).status, 401);
  assert.equal((await call("GET", "/bookings", null, "fake.token")).status, 401);
});
test("fares are computed by the server and discounts are not applied", async () => {
  const r = await call("GET", "/fares?pickup=Lal%20Chowk&dest=Gulmarg");
  assert.equal(r.status, 200); assert.ok(r.body.fares.economy.total > 0); assert.equal(r.body.fares.student.discount, 0);
  assert.equal((await call("GET", "/fares?pickup=Lal%20Chowk&dest=Lal%20Chowk")).status, 400);
});
test("booking: client cannot set the price, duplicates blocked, cancel works", async () => {
  const t = await signup("p1@test.com");
  const b = await call("POST", "/bookings", { category: "economy", pickup: "Lal Chowk", dest: "Dal Gate", fare_paise: 1 }, t);
  assert.equal(b.status, 201); assert.ok(b.body.fare_paise > 100);
  assert.equal((await call("POST", "/bookings", { category: "economy", pickup: "Lal Chowk", dest: "Dal Gate" }, t)).status, 409);
  assert.equal((await call("POST", `/bookings/${b.body.id}/cancel`, null, t)).status, 200);
  assert.equal((await call("POST", `/bookings/${b.body.id}/cancel`, null, t)).status, 409);
  assert.equal((await call("POST", "/bookings", { category: "economy", pickup: "Lal Chowk", dest: "Dal Gate" }, t)).status, 201);
});
test("a passenger cannot see another passenger's booking", async () => {
  const a = await signup("pa@test.com"), b = await signup("pb@test.com");
  const bk = await call("POST", "/bookings", { category: "comfort", pickup: "Rajbagh", dest: "Budgam" }, a);
  assert.equal((await call("POST", `/bookings/${bk.body.id}/cancel`, null, b)).status, 404);
  assert.equal((await call("GET", "/bookings", null, b)).body.length, 0);
});
test("only approved drivers accept; only one driver wins; invalid moves blocked", async () => {
  const admin = (await call("POST", "/auth/login", { email: "admin@test.com", password: "adminpass123" })).body.token;
  const d1 = await signup("d1@test.com", "driver", { dl_number: "JK0120230001", vehicle_reg: "JK01AB1234" });
  const d2 = await signup("d2@test.com", "driver", { dl_number: "JK0120230002", vehicle_reg: "JK01AB5678" });
  const pax = await signup("p3@test.com");
  const bk = await call("POST", "/bookings", { category: "premium", pickup: "Srinagar Airport", dest: "Pahalgam" }, pax);
  assert.equal((await call("POST", `/bookings/${bk.body.id}/accept`, null, d1)).status, 403); // pending
  const list = (await call("GET", "/admin/drivers", null, admin)).body;
  for (const d of list) assert.equal((await call("POST", `/admin/drivers/${d.id}/approve`, null, admin)).status, 200);
  assert.equal((await call("POST", `/bookings/${bk.body.id}/accept`, null, d1)).status, 200);
  assert.equal((await call("POST", `/bookings/${bk.body.id}/accept`, null, d2)).status, 409);
  assert.equal((await call("POST", `/bookings/${bk.body.id}/status`, { status: "completed" }, d1)).status, 409);
  assert.equal((await call("POST", `/bookings/${bk.body.id}/status`, { status: "arriving" }, d1)).status, 200);
  assert.equal((await call("POST", `/bookings/${bk.body.id}/status`, { status: "in_trip" }, d1)).status, 200);
  assert.equal((await call("POST", `/bookings/${bk.body.id}/cancel`, null, pax)).status, 409); // trip started
});
test("admin routes are blocked for non-admins and write an audit log", async () => {
  const p = await signup("p4@test.com");
  assert.equal((await call("GET", "/admin/drivers", null, p)).status, 403);
  assert.equal((await call("PUT", "/admin/fares/economy", { base: 1, per_km: 1, per_min: 1, fee: 1, discount_pct: 0 }, p)).status, 403);
  const admin = (await call("POST", "/auth/login", { email: "admin@test.com", password: "adminpass123" })).body.token;
  assert.equal((await call("PUT", "/admin/fares/economy", { base: 70, per_km: 15, per_min: 1, fee: 10, discount_pct: 0 }, admin)).status, 200);
  assert.equal((await call("PUT", "/admin/fares/economy", { base: -5, per_km: 15, per_min: 1, fee: 10, discount_pct: 0 }, admin)).status, 400);
  assert.ok((await call("GET", "/admin/audit", null, admin)).body.some((a) => a.action === "fare_update"));
});
test("payment is marked paid only with a valid server-checked signature", async () => {
  const t = await signup("p5@test.com");
  const bk = await call("POST", "/bookings", { category: "economy", pickup: "Lal Chowk", dest: "Dal Gate" }, t);
  app.db.prepare("INSERT INTO payments(id,booking_id,order_id,amount_paise) VALUES('pay1',?,?,?)").run(bk.body.id, "order_T1", bk.body.fare_paise);
  const good = createHmac("sha256", "test_secret").update("order_T1|pay_T1").digest("hex");
  assert.equal((await call("POST", "/payments/verify", { order_id: "order_T1", payment_id: "pay_T1", signature: "0".repeat(64) }, t)).status, 400);
  assert.equal(app.db.prepare("SELECT status FROM payments WHERE id='pay1'").get().status, "created");
  assert.equal((await call("POST", "/payments/verify", { order_id: "order_T1", payment_id: "pay_T1", signature: good }, t)).status, 200);
  assert.equal(app.db.prepare("SELECT status FROM payments WHERE id='pay1'").get().status, "paid");
  const other = createHmac("sha256", "test_secret").update("order_T1|pay_T2").digest("hex");
  assert.equal((await call("POST", "/payments/verify", { order_id: "order_T1", payment_id: "pay_T2", signature: other }, t)).status, 409);
});
test("payments report demo mode when not configured", async () => {
  const demo = createApp({});
  await new Promise((r) => demo.server.listen(0, r));
  const b = "http://127.0.0.1:" + demo.server.address().port;
  const j = (p, o) => fetch(b + p, { method: "POST", headers: { "content-type": "application/json", ...o.h }, body: JSON.stringify(o.b) }).then(async (r) => ({ s: r.status, j: await r.json() }));
  await j("/auth/register", { b: { email: "z@test.com", name: "Zed", password: "password123" } });
  const tok = (await j("/auth/login", { b: { email: "z@test.com", password: "password123" } })).j.token;
  const bk = await j("/bookings", { h: { authorization: "Bearer " + tok }, b: { category: "economy", pickup: "Lal Chowk", dest: "Dal Gate" } });
  assert.equal((await j(`/bookings/${bk.j.id}/pay`, { h: { authorization: "Bearer " + tok }, b: {} })).s, 501);
  demo.server.close();
});
test("oversized and invalid JSON bodies are rejected", async () => {
  const r1 = await fetch(base + "/auth/login", { method: "POST", body: "{not json" });
  assert.equal(r1.status, 400);
  const r2 = await fetch(base + "/auth/login", { method: "POST", body: JSON.stringify({ x: "a".repeat(20000) }) });
  assert.equal(r2.status, 413);
});
test("login and register are rate limited by default", async () => {
  const lim = createApp({});
  await new Promise((r) => lim.server.listen(0, r));
  const b = "http://127.0.0.1:" + lim.server.address().port;
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await fetch(b + "/auth/login", { method: "POST", body: JSON.stringify({ email: "x@y.com", password: "wrongpass1" }) })).status;
  assert.equal(last, 429);
  lim.server.close();
});
