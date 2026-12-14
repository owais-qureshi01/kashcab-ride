import { createHmac, timingSafeEqual } from "node:crypto";

export type BookingStatus = "requested" | "driver_assigned" | "arriving" | "in_trip" | "completed" | "cancelled";

export const TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  requested: ["driver_assigned", "cancelled"],
  driver_assigned: ["arriving", "cancelled"],
  arriving: ["in_trip", "cancelled"],
  in_trip: ["completed"],
  completed: [],
  cancelled: [],
};

export function canTransition(from: BookingStatus, to: BookingStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export type FareRule = { base: number; perKm: number; perMin: number; fee: number; discountPct: number };
export type FareBreakdown = { base: number; distance: number; time: number; fee: number; discount: number; total: number };

// All money is handled in paise (integers) to avoid floating point errors.
export function estimateFare(rule: FareRule, km: number, minutes: number, discountApproved: boolean): FareBreakdown {
  if (!Number.isFinite(km) || km <= 0 || km > 600) throw new Error("invalid distance");
  if (!Number.isFinite(minutes) || minutes < 0) throw new Error("invalid duration");
  const p = (rupees: number) => Math.round(rupees * 100);
  const base = p(rule.base), distance = p(rule.perKm * km), time = p(rule.perMin * minutes), fee = p(rule.fee);
  const subtotal = base + distance + time + fee;
  // The discount applies only when verification has actually been approved by an administrator.
  const discount = discountApproved ? Math.round((subtotal * rule.discountPct) / 100) : 0;
  return { base, distance, time, fee, discount, total: subtotal - discount };
}

// Run on the server only. Never mark a payment as paid from a browser response.
export function verifyRazorpaySignature(orderId: string, paymentId: string, signature: string, secret: string): boolean {
  const expected = createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
