import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { canTransition, estimateFare, verifyRazorpaySignature } from "./logic.ts";

const rule = { base: 60, perKm: 14, perMin: 1, fee: 10, discountPct: 15 };

test("fare breakdown adds up in paise", () => {
  const f = estimateFare(rule, 10, 20, false);
  assert.equal(f.total, 6000 + 14000 + 2000 + 1000);
  assert.equal(f.discount, 0);
});
test("discount only applies when verified", () => {
  assert.equal(estimateFare(rule, 10, 20, false).discount, 0);
  assert.ok(estimateFare(rule, 10, 20, true).discount > 0);
});
test("rejects bad distance", () => {
  assert.throws(() => estimateFare(rule, 0, 5, false));
  assert.throws(() => estimateFare(rule, 601, 5, false));
});
test("booking transitions", () => {
  assert.ok(canTransition("requested", "driver_assigned"));
  assert.ok(canTransition("arriving", "cancelled"));
  assert.ok(!canTransition("in_trip", "cancelled"));
  assert.ok(!canTransition("completed", "requested"));
  assert.ok(!canTransition("cancelled", "driver_assigned"));
});
test("razorpay signature check", () => {
  const sig = createHmac("sha256", "secret").update("order_1|pay_1").digest("hex");
  assert.ok(verifyRazorpaySignature("order_1", "pay_1", sig, "secret"));
  assert.ok(!verifyRazorpaySignature("order_1", "pay_2", sig, "secret"));
  assert.ok(!verifyRazorpaySignature("order_1", "pay_1", "bad", "secret"));
});
