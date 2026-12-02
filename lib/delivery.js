// lib/delivery.js
// The ONE place delivery distance and fees are worked out. The storefront and
// dashboard never calculate a fee themselves — they ask the server — so the
// price a customer is shown is always the price they are charged.
//
// Default rule:
//   under 3 km             -> KES 50
//   3 km up to 6 km        -> KES 100
//   beyond 6 km            -> KES 100 plus KES 30 for every km past 6
// Admins can change these from the dashboard; the saved rule lives in the
// settings table under 'delivery_pricing'.

const db = require('../db/db');

const DEFAULT_PRICING = {
  tiers: [
    { max_km: 3, inclusive: false, fee: 50 },  // "below 3 km"
    { max_km: 6, inclusive: true, fee: 100 },  // "6 km and below"
  ],
  beyond_per_km: 30,
};

// Straight-line ("as the crow flies") distance between two GPS points, in km.
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (deg) => deg * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function feeForDistance(km, pricing = DEFAULT_PRICING) {
  for (const t of pricing.tiers) {
    if (t.inclusive ? km <= t.max_km : km < t.max_km) return t.fee;
  }
  const last = pricing.tiers[pricing.tiers.length - 1];
  return Math.round(last.fee + (km - last.max_km) * pricing.beyond_per_km);
}

// Catches swapped latitude/longitude, zeros, and anything not near Kenya —
// the classic ways a bad GPS value silently produces a nonsense distance.
function isPlausibleLocation(lat, lng) {
  const la = Number(lat), lo = Number(lng);
  return Number.isFinite(la) && Number.isFinite(lo) &&
    la >= -5.5 && la <= 5.5 && lo >= 33 && lo <= 42.5;
}

function validatePricing(input) {
  if (!input || !Array.isArray(input.tiers) || input.tiers.length < 1 || input.tiers.length > 6) {
    return { ok: false, error: 'Provide between 1 and 6 distance bands' };
  }
  const tiers = [];
  let prev = 0;
  for (const t of input.tiers) {
    const max_km = Number(t.max_km), fee = Number(t.fee);
    if (!Number.isFinite(max_km) || max_km <= prev) return { ok: false, error: 'Each band must end further out than the one before it' };
    if (!Number.isFinite(fee) || fee < 0 || fee > 100000) return { ok: false, error: 'Each fee must be a sensible amount in KES' };
    tiers.push({ max_km, inclusive: t.inclusive !== false, fee: Math.round(fee) });
    prev = max_km;
  }
  const beyond = Number(input.beyond_per_km);
  if (!Number.isFinite(beyond) || beyond < 0 || beyond > 10000) return { ok: false, error: 'The per-km rate beyond the last band must be a sensible amount' };
  return { ok: true, value: { tiers, beyond_per_km: beyond } };
}

async function loadPricing() {
  try {
    const row = await db.get("SELECT value FROM settings WHERE key = 'delivery_pricing'");
    if (row && row.value) {
      const v = validatePricing(JSON.parse(row.value));
      if (v.ok) return v.value;
    }
  } catch (e) { /* fall back to the default rule below */ }
  return DEFAULT_PRICING;
}

// A short plain-language description for customers, built from the live rule.
function describePricing(p) {
  const parts = p.tiers.map((t, i) => {
    const edge = (!t.inclusive && i === 0) ? `under ${t.max_km} km` : `up to ${t.max_km} km`;
    return `KES ${t.fee} ${edge}`;
  });
  if (p.beyond_per_km > 0) parts.push(`then KES ${p.beyond_per_km} for each extra km`);
  return 'Delivery: ' + parts.join(', ') + '.';
}

module.exports = { DEFAULT_PRICING, haversineKm, feeForDistance, isPlausibleLocation, validatePricing, loadPricing, describePricing };
