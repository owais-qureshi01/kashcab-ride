import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, phone TEXT,
  password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('passenger','driver','admin')), created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS driver_profiles(user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','suspended')),
  licence_no TEXT NOT NULL, vehicle_reg TEXT NOT NULL, reviewed_by INTEGER REFERENCES users(id), reviewed_at INTEGER);
CREATE TABLE IF NOT EXISTS fare_rules(category TEXT PRIMARY KEY, base REAL NOT NULL CHECK(base>=0), per_km REAL NOT NULL CHECK(per_km>=0),
  per_min REAL NOT NULL CHECK(per_min>=0), fee REAL NOT NULL CHECK(fee>=0), discount_pct REAL NOT NULL DEFAULT 0 CHECK(discount_pct BETWEEN 0 AND 50),
  active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS bookings(id INTEGER PRIMARY KEY, passenger_id INTEGER NOT NULL REFERENCES users(id), driver_id INTEGER REFERENCES users(id),
  category TEXT NOT NULL REFERENCES fare_rules(category), pickup TEXT NOT NULL, dest TEXT NOT NULL, trip TEXT NOT NULL,
  distance_km REAL NOT NULL CHECK(distance_km>0 AND distance_km<=1200), fare_paise INTEGER NOT NULL CHECK(fare_paise>=0),
  status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','driver_assigned','arriving','in_trip','completed','cancelled')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS bookings_passenger ON bookings(passenger_id, status);
CREATE INDEX IF NOT EXISTS bookings_driver ON bookings(driver_id, status);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, booking_id INTEGER NOT NULL REFERENCES bookings(id), order_id TEXT NOT NULL UNIQUE,
  payment_id TEXT UNIQUE, amount_paise INTEGER NOT NULL CHECK(amount_paise>0),
  status TEXT NOT NULL DEFAULT 'created' CHECK(status IN ('created','paid','failed','refunded')), verified_at INTEGER);
CREATE TABLE IF NOT EXISTS verifications(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK(kind IN ('student','senior')), detail TEXT NOT NULL, id_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  reviewed_by INTEGER REFERENCES users(id), reviewed_at INTEGER, expires_at INTEGER, created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS verif_unique_id ON verifications(kind, id_hash) WHERE status IN ('pending','approved');
CREATE UNIQUE INDEX IF NOT EXISTS verif_unique_user ON verifications(user_id, kind) WHERE status IN ('pending','approved');
CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES users(id), action TEXT NOT NULL, target TEXT, at INTEGER NOT NULL);
`;

// DEMO prices. An administrator changes these through the admin API.
const DEMO_FARES = [
  ["economy", 60, 14, 1.2, 10, 0], ["student", 50, 12, 1, 10, 15], ["shared", 40, 9, 0.8, 10, 0],
  ["comfort", 90, 18, 1.5, 15, 0], ["premium", 150, 26, 2, 25, 0], ["senior", 50, 12, 1, 10, 10],
];

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys=ON");
  db.exec(SCHEMA);
  const ins = db.prepare("INSERT OR IGNORE INTO fare_rules(category,base,per_km,per_min,fee,discount_pct) VALUES(?,?,?,?,?,?)");
  for (const f of DEMO_FARES) ins.run(...(f as [string, number, number, number, number, number]));
  return db;
}
