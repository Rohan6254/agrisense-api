// AgriSense mock Equipment Service API (POC)
// Storage: requests are saved to the MockAPI resource "service_requests" (POST to create, PUT to update), with an in-memory cache.
// Set DB_OFF=1 to run in memory only.
//
// Used by Equipment_Service_Agent (agent side):
//   POST /service-requests              create a request -> { request_id, status, message }
//   GET  /service-requests/:id          status           -> { request_id, status, message, ... }
//   POST /service-requests/:id/cancel   cancel           -> { request_id, status, message }
//
// Used by the Equipment Service Workflow (back office):
//   GET  /mechanics?zip=50010           mechanics that serve a ZIP
//   POST /service-requests/:id/status   set status (PENDING_APPROVAL, COMPLETED, ...)
//   POST /bookings                      create booking (idempotent per request_id) -> CONFIRMED
//   POST /notify                        mock SMS (logged to console)

const express = require("express");
const app = express();
app.use(express.json());
app.use((req, res, next) => { res.set("Access-Control-Allow-Origin", "*"); next(); });
app.set("trust proxy", true);
const path = require("path");
const fs = require("fs");
const IMG_DIR = path.join(__dirname, "public", "images");
app.use("/images", express.static(IMG_DIR, { maxAge: "7d" }));

const PORT = process.env.PORT || 3000;

// ---------- demo data ----------
const ZIPS = {
  "50010": { county: "Story County", state: "IA" },
  "50011": { county: "Story County", state: "IA" },
  "50014": { county: "Story County", state: "IA" },
  "50309": { county: "Polk County", state: "IA" },
  "68508": { county: "Lancaster County", state: "NE" },
  "61602": { county: "Peoria County", state: "IL" },
};

const MECHANICS = [
  { mechanic_id: "MECH-101", name: "Mike's Farm Repair", phone: "(515) 555-0101",
    zips: ["50010", "50011", "50014"], next_slot: "tomorrow 10:00 AM", available: true },
  { mechanic_id: "MECH-102", name: "Heartland Ag Service", phone: "(515) 555-0102",
    zips: ["50010", "50309"], next_slot: "tomorrow 2:00 PM", available: true },
  { mechanic_id: "MECH-103", name: "Prairie Tractor Works", phone: "(402) 555-0103",
    zips: ["68508"], next_slot: null, available: false },
  { mechanic_id: "MECH-104", name: "River Valley Equipment", phone: "(309) 555-0104",
    zips: ["61602"], next_slot: "Friday 9:00 AM", available: true },
];

const STATUS_TEXT = {
  REQUEST_RECEIVED: "We have your request and are finding a mechanic.",
  PENDING_APPROVAL: "A mechanic has been found and is waiting for coordinator approval.",
  CONFIRMED: "Your mechanic visit is confirmed.",
  COMPLETED: "Your repair has been completed.",
  CANCELLED: "This request was cancelled.",
  NO_MECHANIC: "We could not find a mechanic yet. A coordinator is looking into it.",
};

const requests = new Map(); // request_id -> record
const bookings = new Map(); // request_id -> booking
let counter = 1000;

// ---------- MockAPI storage: farmer service data ----------
// Each request is POSTed to the MockAPI resource "service_requests" and updated with PUT when it changes.
const MOCKAPI_BASE = (process.env.MOCKAPI_BASE || "https://6b0c08b54c1437f1e514a9e6.mockapi.io").replace(/\/$/, "");
const DB_ON = process.env.DB_OFF !== "1";
const TABLE = `${MOCKAPI_BASE}/${process.env.MOCKAPI_TABLE || "servicerequests"}`;   // set MOCKAPI_TABLE if your resource is named differently, default matches your MockAPI resource "servicerequests"
const JSON_H = { "Content-Type": "application/json" };
const midOf = new Map();      // request_id -> MockAPI row id
const saveChain = new Map();  // request_id -> promise (keeps saves for one request in order)

function toRow(r) {
  const s = (v) => (v == null ? "" : String(v));
  return {
    request_id: r.request_id, status: r.status,
    equipment: s(r.equipment), brand: s(r.brand), issue: s(r.issue),
    zip_code: s(r.zip_code), county: s(r.county), state: s(r.state),
    preferred_day: s(r.preferred_day), phone_number: s(r.phone_number), service_type: s(r.service_type),
    mechanic_id: s(r.booking?.mechanic_id), mechanic_name: s(r.booking?.mechanic_name),
    slot: s(r.booking?.slot), booking_id: s(r.booking?.booking_id),
    created_at: new Date(r.created_ms).toISOString(), updated_at: s(r.updated_at),
  };
}

function fromRow(x) {
  const r = {
    request_id: x.request_id, status: x.status, equipment: x.equipment, brand: x.brand || "",
    issue: x.issue, zip_code: x.zip_code, county: x.county, state: x.state,
    preferred_day: x.preferred_day, phone_number: x.phone_number, service_type: x.service_type,
    created_ms: Date.parse(x.created_at) || Date.now(), updated_at: x.updated_at,
  };
  if (x.booking_id) {
    r.booking = { booking_id: x.booking_id, request_id: x.request_id, mechanic_id: x.mechanic_id,
      mechanic_name: x.mechanic_name, slot: x.slot, status: "CONFIRMED" };
  }
  if (x.id) midOf.set(x.request_id, x.id);
  return r;
}

async function mGet(query) {          // MockAPI answers 404 when a filter matches nothing
  const resp = await fetch(`${TABLE}?${query}`, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) return [];
  const rows = await resp.json();
  return Array.isArray(rows) ? rows : [];
}

async function mFind(id) {            // exact match (MockAPI filters match part of a value)
  const rows = await mGet(`request_id=${encodeURIComponent(id)}`);
  return rows.find((x) => x.request_id === id) || null;
}

async function doSave(r) {
  let mid = midOf.get(r.request_id);
  if (!mid) { const f = await mFind(r.request_id); if (f) mid = f.id; }
  const resp = await fetch(mid ? `${TABLE}/${mid}` : TABLE, {
    method: mid ? "PUT" : "POST", headers: JSON_H, body: JSON.stringify(toRow(r)),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) { console.warn("[db] save failed", resp.status, await resp.text()); return; }
  const saved = await resp.json();
  if (saved?.id) midOf.set(r.request_id, saved.id);
}

function dbSave(r) {                  // never throws; saves for one request run in order
  if (!DB_ON) return Promise.resolve();
  const prev = saveChain.get(r.request_id) || Promise.resolve();
  const p = prev.then(() => doSave(r)).catch((e) => console.warn("[db] save error:", e.message));
  saveChain.set(r.request_id, p);
  return p;
}

async function dbLoad(id) {
  if (!DB_ON) return null;
  try { const x = await mFind(id); return x ? fromRow(x) : null; }
  catch (e) { console.warn("[db] load error:", e.message); return null; }
}

async function dbList(limit = 100) {  // newest first
  if (!DB_ON) return null;
  try { return (await mGet(`sortBy=created_at&order=desc&limit=${limit}`)).map(fromRow); }
  catch (e) { console.warn("[db] list error:", e.message); return null; }
}

// Memory first, then the database (so lookups still work after a restart).
async function getRequest(id) {
  if (!id) return null;
  let r = requests.get(id);
  if (!r) {
    r = await dbLoad(id);
    if (r) { requests.set(id, r); if (r.booking) bookings.set(id, r.booking); }
  }
  return r || null;
}

// Continue numbering after the highest saved request, so ids never repeat after a restart.
async function initCounter() {
  if (!DB_ON) return;
  try {
    const rows = await mGet("sortBy=request_id&order=desc&limit=1");
    const n = rows[0] ? parseInt(String(rows[0].request_id).replace(/\D/g, ""), 10) : NaN;
    if (!Number.isNaN(n) && n > counter) counter = n;
    console.log("[db] MockAPI connected, next id after", counter);
  } catch (e) { console.warn("[db] init error:", e.message); }
}

// ---------- helpers ----------
// Accepts "AGR-SRV-1001", "agr srv 1001", "1001" (handy for voice input)
function normalizeId(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  return digits ? `AGR-SRV-${digits}` : null;
}

function statusMessage(r) {
  let msg = STATUS_TEXT[r.status] || r.status;
  if (r.status === "CONFIRMED" && r.booking) {
    msg = `Your AgriSense mechanic visit is confirmed.\n` +
          `Mechanic: ${r.booking.mechanic_name}\n` +
          `Visit time: ${r.booking.slot}\n` +
          `Booking ID: ${r.booking.booking_id}\n` +
          `Request ID: ${r.request_id}`;
  }
  return msg;
}

function publicView(r) {
  return {
    request_id: r.request_id,
    status: r.status,
    message: statusMessage(r),
    equipment: r.equipment,
    brand: r.brand,
    issue: r.issue,
    zip_code: r.zip_code,
    county: r.county,
    state: r.state,
    preferred_day: r.preferred_day,
    booking: r.booking || null,
    updated_at: r.updated_at,
  };
}

async function findRequest(req, res) {
  const id = normalizeId(req.params.id);
  const r = await getRequest(id);
  if (!r) {
    res.status(404).json({ error: "not_found", message: "I can't find that request. Please check the number." });
    return null;
  }
  return r;
}

// ---------- agent endpoints ----------
app.post("/service-requests", (req, res) => {
  const { equipment, brand, issue, zip_code, preferred_day, phone_number } = req.body || {};
  const missing = ["equipment", "issue", "zip_code", "phone_number"].filter((k) => !req.body?.[k]);
  if (missing.length) {
    return res.status(400).json({ error: "missing_fields", missing });
  }
  const zip = String(zip_code).replace(/\D/g, "").slice(0, 5);
  if (zip.length !== 5) return res.status(400).json({ error: "invalid_zip" });

  // Idempotency: same phone + issue + day within 10 minutes returns the existing request
  const now = Date.now();
  for (const r of requests.values()) {
    if (r.phone_number === phone_number && r.issue === issue &&
        r.preferred_day === preferred_day && now - r.created_ms < 10 * 60 * 1000) {
      return res.status(200).json({ request_id: r.request_id, status: r.status, message: statusMessage(r), duplicate: true });
    }
  }

  counter += 1;
  const loc = ZIPS[zip] || { county: "Unknown County", state: "" };
  const record = {
    request_id: `AGR-SRV-${counter}`,
    status: "REQUEST_RECEIVED",
    equipment, brand: brand || "", issue, zip_code: zip,
    county: loc.county, state: loc.state,
    preferred_day: preferred_day || "any time",
    phone_number,
    service_type: /won.?t start|broke|not working|leak|stuck|dead/i.test(issue) ? "urgent_repair" : "repair",
    created_ms: now,
    updated_at: new Date(now).toISOString(),
  };
  requests.set(record.request_id, record);
  dbSave(record);
  console.log("[new request]", record.request_id, record.equipment, "-", record.issue, `(${zip})`);
  res.status(201).json({ request_id: record.request_id, status: record.status, message: statusMessage(record) });
});

// Live board: list recent requests. Set ADMIN_KEY on Render to require ?key=... (phone numbers are masked either way).
app.get("/service-requests", async (req, res) => {
  if (process.env.ADMIN_KEY && req.query.key !== process.env.ADMIN_KEY) return res.status(401).json({ error: "unauthorized" });
  let list = await dbList(100);
  if (!list) list = [...requests.values()].sort((a, b) => b.created_ms - a.created_ms);
  res.json({ count: list.length, items: list.map((r) => ({
    ...publicView(r),
    phone_last4: String(r.phone_number || "").replace(/\D/g, "").slice(-4),
    service_type: r.service_type,
    created_at: new Date(r.created_ms).toISOString(),
  })) });
});

app.get("/service-requests/:id", async (req, res) => {
  const r = await findRequest(req, res);
  if (r) res.json(publicView(r));
});

app.post("/service-requests/:id/cancel", async (req, res) => {
  const r = await findRequest(req, res);
  if (!r) return;
  if (r.status === "COMPLETED" || r.status === "CANCELLED") {
    return res.status(409).json({ request_id: r.request_id, status: r.status,
      message: `This request is already ${r.status.toLowerCase()} and can't be cancelled.` });
  }
  r.status = "CANCELLED";
  r.updated_at = new Date().toISOString();
  dbSave(r);
  res.json({ request_id: r.request_id, status: r.status, message: `Request ${r.request_id} is cancelled.` });
});

// Modify: change the preferred day and/or phone number of an open request.
app.post("/service-requests/:id/modify", async (req, res) => {
  const r = await findRequest(req, res);
  if (!r) return;
  if (r.status === "COMPLETED" || r.status === "CANCELLED") {
    return res.status(409).json({ request_id: r.request_id, status: r.status,
      message: `This request is already ${r.status.toLowerCase()} and can't be changed.` });
  }
  const day = String(req.body?.preferred_day || "").trim();
  const phone = String(req.body?.phone_number || "").trim();
  if (!day && !phone) return res.status(400).json({ error: "nothing_to_change", message: "Tell me a new day or phone number." });
  const changes = [];
  if (day && day !== r.preferred_day) {
    r.preferred_day = day;
    if (r.booking) { r.booking.slot = `${day} (rescheduled)`; bookings.set(r.request_id, r.booking); }
    changes.push(`visit day to ${day}`);
  }
  if (phone && phone !== r.phone_number) { r.phone_number = phone; changes.push(`phone number to ${phone}`); }
  r.updated_at = new Date().toISOString();
  dbSave(r);
  const message = changes.length
    ? `Done. I updated the ${changes.join(" and ")} for request ${r.request_id}.`
    : `Nothing changed for request ${r.request_id}. Those details were already saved.`;
  res.json({ request_id: r.request_id, status: r.status, message });
});

// ---------- workflow endpoints ----------
app.get("/mechanics", (req, res) => {
  const zip = String(req.query.zip || "");
  const list = MECHANICS.filter((m) => m.zips.includes(zip));
  res.json({ zip, count: list.length, available: list.filter((m) => m.available), all: list });
});

app.post("/service-requests/:id/status", async (req, res) => {
  const r = await findRequest(req, res);
  if (!r) return;
  const { status } = req.body || {};
  if (!STATUS_TEXT[status]) return res.status(400).json({ error: "invalid_status", allowed: Object.keys(STATUS_TEXT) });
  r.status = status;
  r.updated_at = new Date().toISOString();
  dbSave(r);
  res.json(publicView(r));
});

app.post("/bookings", async (req, res) => {
  const id = normalizeId(req.body?.request_id);
  const r = await getRequest(id);
  if (!r) return res.status(404).json({ error: "request_not_found" });
  if (r.status === "CANCELLED") return res.status(409).json({ error: "request_cancelled" });

  // Idempotent: one booking per request
  if (bookings.has(id)) return res.json({ ...bookings.get(id), duplicate: true });

  const m = MECHANICS.find((x) => x.mechanic_id === req.body?.mechanic_id);
  if (!m) return res.status(400).json({ error: "unknown_mechanic" });

  const booking = {
    booking_id: `BOOK-${4000 + parseInt(id.replace(/\D/g, ""), 10)}`,
    request_id: id,
    mechanic_id: m.mechanic_id,
    mechanic_name: m.name,
    slot: req.body?.slot || m.next_slot,
    status: "CONFIRMED",
  };
  bookings.set(id, booking);
  r.booking = booking;
  r.status = "CONFIRMED";
  r.updated_at = new Date().toISOString();
  dbSave(r);
  res.status(201).json(booking);
});

app.post("/notify", (req, res) => {
  const { phone_number, message } = req.body || {};
  console.log(`[mock SMS] to ${phone_number}: ${message}`);
  res.json({ sent: true, channel: "sms_mock" });
});


// ---------- equipment catalog (cards in chat) ----------
// GET /equipment?type=tractor|truck|combine|sprayer|atv|seeds|planter|fertilizer|any&max_price=60000
// Photos: paste a direct image link in "image" (easiest), OR put a file named like "photo" (e.g. ford-f250.jpg) in mock-api/public/images/.
const EQUIPMENT = [
  { id: "EQ-1", type: "tractor", name: "John Deere 5075E", price: 38500, spec: "75 HP", use: "Mid-size farms, mowing and hauling", unit: "",
    photo: "john-deere-5075e",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Maimarkt_Mannheim_2015_-_John_Deere_5075E.JPG?width=500" },
  { id: "EQ-2", type: "tractor", name: "Kubota Loader Tractor", price: 52900, spec: "70 HP", use: "Row crops and loader work", unit: "",
    photo: "kubota-loader",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Kubota_tractor_with_front_loader_and_backhoe.jpg?width=500" },
  { id: "EQ-8", type: "tractor", name: "New Holland T5000", price: 61500, spec: "110 HP", use: "General field work and hay", unit: "",
    photo: "new-holland-t5000",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/NewHolland_Tractor_T5000.jpg?width=500" },
  { id: "EQ-3", type: "truck", name: "Ford F-250 Super Duty", price: 46800, spec: "385 HP", use: "Hauling feed, trailers and tools", unit: "",
    photo: "ford-f250",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Ford_F-250_Crew_Cab_P558_Super_Duty_PowerStroke.jpg?width=500" },
  { id: "EQ-4", type: "truck", name: "Dodge Ram 2500 Heavy Duty", price: 49200, spec: "370 HP", use: "Heavy loads and rough farm roads", unit: "",
    photo: "ram-2500",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Dodge_Ram_2500_Heavy_Duty.jpg?width=500" },
  { id: "EQ-9", type: "truck", name: "Chevrolet Silverado 2500HD", price: 51400, spec: "401 HP", use: "Towing and daily farm work", unit: "",
    photo: "silverado-2500",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/2022_Chevrolet_Silverado_2500HD_High_Country,_Front_Left,_11-21-2021.jpg?width=500" },
  { id: "EQ-5", type: "combine", name: "Case IH AFX8010 Combine", price: 410000, spec: "330 HP", use: "Harvesting corn and soybeans", unit: "",
    photo: "case-ih-axial-flow",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Case_IH_AFX8010_combine_harvester_1.jpg?width=500" },
  { id: "EQ-6", type: "sprayer", name: "John Deere 4630 Sprayer", price: 285000, spec: "300 HP", use: "Crop spraying across large fields", unit: "",
    photo: "john-deere-sprayer",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/John_Deere_4630_Self-Propelled_Sprayer_(16269461688).jpg?width=500" },
  { id: "EQ-10", type: "sprayer", name: "John Deere 5430 Sprayer", price: 240000, spec: "275 HP", use: "Spraying row crops and pasture", unit: "",
    photo: "john-deere-5430",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/John_Deere_5430_self_propelled_sprayer_-_4768.jpg?width=500" },
  { id: "EQ-7", type: "atv", name: "Polaris Ranger XP 700", price: 17999, spec: "44 HP", use: "Fast field checks and fence work", unit: "",
    photo: "polaris-ranger",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Polaris_Ranger_XP_700.jpg?width=500" },
  { id: "EQ-11", type: "seeds", name: "Corn Seed, Hybrid", price: 285, spec: "80,000 kernels", use: "Grain corn, 105-day maturity", unit: "per bag",
    photo: "corn-seed",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Corn_seeds_(Unsplash).jpg?width=500" },
  { id: "EQ-12", type: "seeds", name: "Soybean Seed", price: 62, spec: "50 lb bag", use: "Soybeans, good yield on most soils", unit: "per bag",
    photo: "soybean-seed",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Soybeanvarieties.jpg?width=500" },
  { id: "EQ-13", type: "planter", name: "Corn Planter", price: 58000, spec: "8 rows", use: "Planting corn and soybeans", unit: "",
    photo: "corn-planter",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/Cornplanter.jpg?width=500" },
  { id: "EQ-14", type: "planter", name: "Tractor Seed Drill", price: 27500, spec: "Pulled by tractor", use: "Small grains and cover crops", unit: "",
    photo: "seed-drill",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/John_Deere_tractor_with_seed_drill.jpg?width=500" },
  { id: "EQ-15", type: "fertilizer", name: "Multi-purpose Spreader", price: 9800, spec: "Tractor mounted", use: "Spreading fertilizer and seed", unit: "",
    photo: "spreader",
    image: "https://commons.wikimedia.org/wiki/Special:FilePath/JD_with_Acuspread_AS85_multi-purpose_spreader.jpg?width=500" },
];

app.get("/equipment", (req, res) => {
  const ALIAS = { tractors: "tractor", trucks: "truck", pickup: "truck", pickups: "truck", combines: "combine", sprayers: "sprayer",
    atvs: "atv", utv: "atv", seed: "seeds", planters: "planter", drill: "planter", fertiliser: "fertilizer", spreader: "fertilizer", spreaders: "fertilizer" };
  let type = String(req.query.type || "").toLowerCase().trim();
  type = ALIAS[type] || type;
  const max = Number(req.query.max_price) || Infinity;
  const list = EQUIPMENT.filter((e) => (!type || type === "any" || e.type === type) && e.price <= max);
  const money = (n) => "$" + n.toLocaleString("en-US");
  const base = `${req.protocol}://${req.get("host")}`;
  const photoUrl = (name) => {
    for (const ext of ["jpg", "jpeg", "png", "webp"]) {
      if (fs.existsSync(path.join(IMG_DIR, `${name}.${ext}`))) return `${base}/images/${name}.${ext}`;
    }
    return undefined; // no file yet: the card shows without a photo
  };
  // "items" are already in card shape, so the agent can show them as a carousel.
  res.json({
    count: list.length,
    summary: list.length
      ? `I found ${list.length} ${type && type !== "any" ? type : "equipment"} option${list.length > 1 ? "s" : ""}, from ${money(Math.min(...list.map((e) => e.price)))} to ${money(Math.max(...list.map((e) => e.price)))}.`
      : "I couldn't find equipment matching that. Try a different type or budget.",
    items: list.map((e) => ({
      id: e.id,
      title: e.name,
      subtitle: `${money(e.price)}${e.unit ? " " + e.unit : ""} - ${e.spec} - ${e.use}`,
      image: e.image || photoUrl(e.photo),
    })),
  });
});


// ---------- simple public pages (needed for the Google OAuth consent screen) ----------
const PAGE = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 18px;color:#14261b}h1{color:#1f7a3d}a{color:#1f7a3d}</style></head><body><h1>${title}</h1>${body}</body></html>`;
app.get("/", (_req, res) => res.type("html").send(PAGE("AgriSense",
  "<p>AgriSense is a farm assistant demo. Farmers can check weather, get crop help, book a mechanic and browse equipment.</p><p><a href='/privacy'>Privacy policy</a> &middot; <a href='/terms'>Terms of service</a></p>")));
app.get("/privacy", (_req, res) => res.type("html").send(PAGE("AgriSense Privacy Policy",
  "<p>AgriSense is a demonstration project. When you book a mechanic we store the details you enter (equipment, issue, ZIP code, phone number and email) only to create the booking and send you a confirmation email and text.</p><p>We use Gmail only to send confirmation emails from our own account. We do not read your email, share your data with others or sell it.</p><p>To ask for your data to be deleted, contact ganjirohan007@gmail.com.</p>")));
app.get("/terms", (_req, res) => res.type("html").send(PAGE("AgriSense Terms of Service",
  "<p>AgriSense is a demonstration project provided as is, without warranty. Mechanic bookings and equipment listings shown are for demonstration only. Use it at your own risk.</p><p>Contact: ganjirohan007@gmail.com</p>")));

app.get("/health", (_req, res) => res.json({ ok: true, requests: requests.size, db: DB_ON }));

// View all stored data in browser
app.get("/debug", (_req, res) => {
  const allRequests = Object.fromEntries(requests);
  res.json({ total: requests.size, serviceRequests: allRequests, bookings });
});

initCounter().finally(() => app.listen(PORT, () => console.log(`AgriSense mock API on port ${PORT} (db: ${DB_ON ? "mockapi" : "memory only"})`)));
