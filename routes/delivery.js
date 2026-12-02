// routes/delivery.js
// Delivery quotes for the storefront, and the pricing rule editor for admins.
const express = require('express');
const db = require('../db/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { haversineKm, feeForDistance, isPlausibleLocation, validatePricing, loadPricing, describePricing } = require('../lib/delivery');

const router = express.Router();

// GET /api/delivery/pricing — public: the current rule, plus a plain-language summary
router.get('/pricing', async (req, res) => {
  const pricing = await loadPricing();
  res.json({ pricing, summary: describePricing(pricing) });
});

// PUT /api/delivery/pricing — admin only
router.put('/pricing', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const v = validatePricing(req.body);
    if (!v.ok) return res.status(400).json({ error: v.error });
    await db.run(
      "INSERT INTO settings (key, value) VALUES ('delivery_pricing', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [JSON.stringify(v.value)]
    );
    res.json({ updated: true, pricing: v.value, summary: describePricing(v.value) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to save delivery pricing' });
  }
});

// GET /api/delivery/quote?branch_id=&lat=&lng= — public. What the storefront
// shows; orders recompute the same figure on the server when they are placed.
router.get('/quote', async (req, res) => {
  try {
    const { branch_id, lat, lng } = req.query;
    if (!isPlausibleLocation(lat, lng)) {
      return res.status(400).json({ error: "We couldn't read your location correctly. Please allow location access and try again." });
    }
    const branch = await db.get('SELECT * FROM branches WHERE id = ?', [branch_id]);
    if (!branch) return res.status(404).json({ error: 'Branch not found' });
    const km = haversineKm(branch.latitude, branch.longitude, Number(lat), Number(lng));
    const pricing = await loadPricing();
    res.json({ distance_km: Math.round(km * 10) / 10, fee: feeForDistance(km, pricing) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to work out the delivery fee' });
  }
});

// GET /api/delivery/fee-for?km= — public. Lets the dashboard preview the rule.
router.get('/fee-for', async (req, res) => {
  const km = Number(req.query.km);
  if (!Number.isFinite(km) || km < 0 || km > 500) return res.status(400).json({ error: 'km must be a number between 0 and 500' });
  res.json({ km, fee: feeForDistance(km, await loadPricing()) });
});

module.exports = router;
 
