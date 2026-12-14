# KashCab Ride – Phase 1 & Backend System

Complete ride-hailing and tourist package prototype tailored for the Kashmir valley (Srinagar, Gulmarg, Pahalgam, Sonamarg, Doodhpathri, Yusmarg).

## Features
- **Frontend**: Vanilla HTML5/CSS3/JavaScript single page with dark mode, schematic SVG route preview, tourist package selector, and live tracking simulation.
- **Backend API**: Node.js 22+ with native `node:sqlite` (`DatabaseSync`), scrypt password hashing, session tokens, rate limiting, and audit logging.
- **Role Switcher**: Live Passenger, Driver, and Admin interactive personas built directly into the UI.
- **Booking Lifecycle**: Strict state-machine transitions (`requested` -> `driver_assigned` -> `arriving` -> `in_trip` -> `completed` / `cancelled`).
- **Payment Hooks**: Razorpay order generation & HMAC signature verification logic with demo mode fallback.

## Quick Start

### Start Server
Run the local server on port 3000:
```powershell
node server.js
```
Then open:
[http://localhost:3000](http://localhost:3000)

### Run Automated Tests
```powershell
npm test
```
*(Runs all 17 Node.js native test suites)*

### Files
- [index.html](file:///c:/Users/HP/Downloads/kashcab/index.html): Upgraded web app with role simulation & live SQLite integration
- [server.js](file:///c:/Users/HP/Downloads/kashcab/server.js): REST API & static file web server
- [schema.sql](file:///c:/Users/HP/Downloads/kashcab/schema.sql): SQLite database schema
- [logic.ts](file:///c:/Users/HP/Downloads/kashcab/logic.ts): Fare rules, distance formulas, state machine, and HMAC verifications
- [api.test.js](file:///c:/Users/HP/Downloads/kashcab/api.test.js): Full API test suite
