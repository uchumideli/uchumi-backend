// routes/mpesa.js
// M-Pesa Express (STK push) via Safaricom Daraja.
//
// The flow:
//   1. Customer places an order  -> order exists, payment_status = 'unpaid'
//   2. Storefront calls POST /stk-push -> customer gets a prompt on their phone
//   3. Safaricom calls our /callback/:secret with the result -> order marked paid
//   4. Storefront polls GET /status/:order_code to learn the outcome
//
// Required environment variables (set these on Render, never in code):
//   MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET  — from your Daraja app
//   MPESA_SHORTCODE, MPESA_PASSKEY             — Lipa na M-Pesa shortcode + passkey
//   MPESA_CALLBACK_URL                         — this backend's public address,
//                                                e.g. https://uchumi-backend.onrender.com
//   MPESA_CALLBACK_SECRET                      — any long random string; becomes part
//                                                of the callback URL so only Safaricom
//                                                (who we tell it to) can post results
// Optional: MPESA_ENV (sandbox|production), MPESA_TRANSACTION_TYPE, MPESA_PARTY_B,
//           MPESA_BASE_URL (override, mainly for testing)

const express = require('express');
const crypto = require('crypto');
const db = require('../db/db');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

const MAX_PUSH_ATTEMPTS = 3;
const PUSH_COOLDOWN_MS = 20 * 1000; // don't fire a second prompt while the first is likely still on screen

function cfg() {
  const env = process.env.MPESA_ENV === 'production' ? 'production' : 'sandbox';
  return {
    env,
    baseUrl: process.env.MPESA_BASE_URL || (env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke'),
    key: process.env.MPESA_CONSUMER_KEY,
    secret: process.env.MPESA_CONSUMER_SECRET,
    shortcode: process.env.MPESA_SHORTCODE,
    passkey: process.env.MPESA_PASSKEY,
    callbackBase: (process.env.MPESA_CALLBACK_URL || '').replace(/\/+$/, ''),
    callbackSecret: process.env.MPESA_CALLBACK_SECRET,
    transactionType: process.env.MPESA_TRANSACTION_TYPE || 'CustomerPayBillOnline',
    partyB: process.env.MPESA_PARTY_B || process.env.MPESA_SHORTCODE,
  };
}

function missingConfig() {
  const c = cfg();
  const missing = [];
  if (!c.key) missing.push('MPESA_CONSUMER_KEY');
  if (!c.secret) missing.push('MPESA_CONSUMER_SECRET');
  if (!c.shortcode) missing.push('MPESA_SHORTCODE');
  if (!c.passkey) missing.push('MPESA_PASSKEY');
  if (!c.callbackBase) missing.push('MPESA_CALLBACK_URL');
  if (!c.callbackSecret) missing.push('MPESA_CALLBACK_SECRET');
  return missing;
}

// ---- Daraja helpers --------------------------------------------------------

let cachedToken = null; // { value, expiresAt }

async function getAccessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 15000) return cachedToken.value;
  const c = cfg();
  const basic = Buffer.from(`${c.key}:${c.secret}`).toString('base64');
  const res = await fetch(`${c.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${basic}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Daraja OAuth failed (${res.status}) ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  if (!data.access_token) throw new Error('Daraja OAuth returned no access_token');
  cachedToken = {
    value: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3599) * 1000,
  };
  return cachedToken.value;
}

// Daraja wants YYYYMMDDHHmmss. Nairobi is a fixed UTC+3, so this is stable.
function darajaTimestamp() {
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().replace(/[-T:.Z]/g, '').slice(0, 14);
}

function darajaPassword(timestamp) {
  const c = cfg();
  return Buffer.from(`${c.shortcode}${c.passkey}${timestamp}`).toString('base64');
}

// Accepts 07XX XXX XXX, 01XX..., +2547..., 2547..., 7XXXXXXXX -> 2547XXXXXXXX
function normalizePhone(input) {
  let d = String(input || '').replace(/\D/g, '');
  if (d.startsWith('0') && d.length === 10) d = '254' + d.slice(1);
  else if ((d.startsWith('7') || d.startsWith('1')) && d.length === 9) d = '254' + d;
  return /^254[17]\d{8}$/.test(d) ? d : null;
}

async function sendStkPush({ amount, phone, accountRef, description }) {
  const c = cfg();
  const token = await getAccessToken();
  const timestamp = darajaTimestamp();
  const body = {
    BusinessShortCode: c.shortcode,
    Password: darajaPassword(timestamp),
    Timestamp: timestamp,
    TransactionType: c.transactionType,
    Amount: Math.max(1, Math.round(amount)),
    PartyA: phone,
    PartyB: c.partyB,
    PhoneNumber: phone,
    CallBackURL: `${c.callbackBase}/api/payments/hook/${c.callbackSecret}`,
    AccountReference: String(accountRef).slice(0, 12),
    TransactionDesc: String(description || 'Uchumi order').slice(0, 13),
  };
  const res = await fetch(`${c.baseUrl}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { httpOk: res.ok, data };
}

async function queryStkStatus(checkoutRequestId) {
  const c = cfg();
  const token = await getAccessToken();
  const timestamp = darajaTimestamp();
  const res = await fetch(`${c.baseUrl}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: c.shortcode,
      Password: darajaPassword(timestamp),
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId,
    }),
  });
  return res.json().catch(() => ({}));
}

function statusFromResultCode(code) {
  if (code === 1032) return 'cancelled'; // customer dismissed the prompt
  if (code === 1037) return 'timeout';   // prompt expired with no response
  if (code === 1) return 'insufficient'; // not enough M-Pesa balance
  return 'failed';
}

// ---- Customer-facing -------------------------------------------------------

// POST /api/mpesa/stk-push   Body: { order_code, phone }
// The amount always comes from the order in our database, never from the
// request, so a customer (or anyone else) can't alter what gets charged.
router.post('/stk-push', async (req, res) => {
  try {
    const missing = missingConfig();
    if (missing.length) {
      console.error('M-Pesa not configured, missing:', missing.join(', '));
      return res.status(503).json({ error: 'Payments are not available right now. Please try again shortly.' });
    }

    const { order_code, phone } = req.body;
    if (!order_code) return res.status(400).json({ error: 'order_code is required' });
    const msisdn = normalizePhone(phone);
    if (!msisdn) return res.status(400).json({ error: 'Enter a valid Safaricom number, e.g. 0712 345 678' });

    const order = await db.get('SELECT * FROM orders WHERE order_code = ?', [order_code]);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.payment_status === 'paid') return res.status(400).json({ error: 'This order is already paid' });
    if (order.status === 'cancelled') return res.status(400).json({ error: 'This order was cancelled' });

    if ((order.mpesa_attempts || 0) >= MAX_PUSH_ATTEMPTS) {
      return res.status(429).json({ error: 'Too many payment attempts for this order. Please contact us for help.' });
    }
    if (order.mpesa_status === 'pending' && order.mpesa_last_push_at) {
      const last = new Date(order.mpesa_last_push_at.replace(' ', 'T') + 'Z').getTime();
      if (Date.now() - last < PUSH_COOLDOWN_MS) {
        return res.json({ already_pending: true, message: 'A payment prompt was just sent — check your phone.' });
      }
    }

    const { httpOk, data } = await sendStkPush({
      amount: order.total,
      phone: msisdn,
      accountRef: order.order_code,
      description: 'Uchumi order',
    });

    if (!httpOk || String(data.ResponseCode) !== '0') {
      console.error('STK push rejected:', JSON.stringify(data));
      return res.status(502).json({ error: data.errorMessage || data.CustomerMessage || 'Could not send the M-Pesa prompt. Please try again.' });
    }

    await db.run(
      `UPDATE orders SET mpesa_checkout_id = ?, mpesa_status = 'pending', mpesa_result_desc = NULL,
         mpesa_attempts = mpesa_attempts + 1, mpesa_last_push_at = datetime('now') WHERE id = ?`,
      [data.CheckoutRequestID, order.id]
    );
    res.json({ sent: true, message: data.CustomerMessage || 'Check your phone to enter your M-Pesa PIN.' });
  } catch (e) {
    console.error('stk-push error:', e);
    res.status(500).json({ error: 'Could not start the payment. Please try again.' });
  }
});

const lastQueryAt = new Map(); // order id -> ms, so polling never hammers Daraja

// GET /api/mpesa/status/:order_code — the storefront polls this while the
// customer is entering their PIN.
router.get('/status/:order_code', async (req, res) => {
  try {
    let order = await db.get('SELECT * FROM orders WHERE order_code = ?', [req.params.order_code]);
    if (!order) return res.status(404).json({ error: 'Order not found' });

    // Safety net: if the callback never arrived (network blip, our server was
    // restarting), ask Safaricom directly once the prompt has had time to resolve.
    if (order.mpesa_status === 'pending' && order.mpesa_checkout_id && order.mpesa_last_push_at && !missingConfig().length) {
      const pushedAt = new Date(order.mpesa_last_push_at.replace(' ', 'T') + 'Z').getTime();
      const queriedAt = lastQueryAt.get(order.id) || 0;
      if (Date.now() - pushedAt > 25000 && Date.now() - queriedAt > 10000) {
        lastQueryAt.set(order.id, Date.now());
        try {
          const q = await queryStkStatus(order.mpesa_checkout_id);
          // While still processing, Daraja answers with an error body and no ResultCode — ignore that.
          if (q && q.ResultCode !== undefined && q.ResultCode !== null && q.ResultCode !== '') {
            const code = Number(q.ResultCode);
            if (code === 0) {
              await db.run(
                `UPDATE orders SET payment_status = 'paid', mpesa_status = 'paid', mpesa_result_desc = ? WHERE id = ? AND payment_status != 'paid'`,
                ['Confirmed via status query', order.id]
              );
            } else {
              await db.run(
                `UPDATE orders SET mpesa_status = ?, mpesa_result_desc = ? WHERE id = ? AND payment_status != 'paid'`,
                [statusFromResultCode(code), q.ResultDesc || null, order.id]
              );
            }
            order = await db.get('SELECT * FROM orders WHERE id = ?', [order.id]);
          }
        } catch (e) {
          console.error('STK status query failed:', e.message);
        }
      }
    }

    res.json({
      payment_status: order.payment_status,
      mpesa_status: order.mpesa_status || null,
      result_desc: order.mpesa_result_desc || null,
      receipt: order.mpesa_receipt || null,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to load payment status' });
  }
});

// ---- Safaricom callback ----------------------------------------------------

function secretMatches(given) {
  const expected = cfg().callbackSecret;
  if (!expected || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// POST /api/mpesa/callback/:secret
// Daraja doesn't sign its callbacks, so the secret in the URL is what proves
// a request came from the party we gave the URL to. We always answer 200 once
// the secret checks out, so Safaricom doesn't keep retrying.
async function handleCallback(req, res) {
  if (!secretMatches(req.params.secret)) {
    console.warn('M-Pesa callback refused: the secret in the address did not match MPESA_CALLBACK_SECRET');
    return res.status(404).json({ error: 'Not found' });
  }
  const ack = { ResultCode: 0, ResultDesc: 'Accepted' };

  try {
    const cb = req.body && req.body.Body && req.body.Body.stkCallback;
    if (!cb) {
      console.warn('M-Pesa callback arrived but had no stkCallback body');
      return res.json(ack);
    }
    console.log(`M-Pesa callback received: checkout=${cb.CheckoutRequestID} resultCode=${cb.ResultCode}`);

    const items = {};
    for (const it of (cb.CallbackMetadata && cb.CallbackMetadata.Item) || []) items[it.Name] = it.Value;
    const resultCode = Number(cb.ResultCode);

    const order = await db.get('SELECT * FROM orders WHERE mpesa_checkout_id = ?', [cb.CheckoutRequestID]);

    // Permanent record of everything Safaricom told us, matched to an order or not.
    await db.run(
      `INSERT INTO mpesa_events (checkout_request_id, order_code, result_code, result_desc, amount, receipt, phone, raw)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [cb.CheckoutRequestID || null, order ? order.order_code : null, resultCode, cb.ResultDesc || null,
        items.Amount != null ? Number(items.Amount) : null, items.MpesaReceiptNumber || null,
        items.PhoneNumber != null ? String(items.PhoneNumber) : null, JSON.stringify(req.body).slice(0, 4000)]
    );

    if (!order) return res.json(ack);              // e.g. an admin test prompt — nothing to update
    if (order.payment_status === 'paid') return res.json(ack); // duplicate callback

    if (resultCode === 0) {
      // Never trust "success" alone — make sure the amount covers the order.
      if (items.Amount != null && Number(items.Amount) + 0.001 < Number(order.total)) {
        console.error(`M-Pesa amount mismatch on ${order.order_code}: paid ${items.Amount}, expected ${order.total}`);
        await db.run(`UPDATE orders SET mpesa_status = 'amount_mismatch', mpesa_result_desc = ? WHERE id = ?`,
          [`Paid ${items.Amount}, order total ${order.total}`, order.id]);
        return res.json(ack);
      }
      await db.run(
        `UPDATE orders SET payment_status = 'paid', mpesa_status = 'paid', mpesa_receipt = ?, mpesa_result_desc = ? WHERE id = ?`,
        [items.MpesaReceiptNumber || null, cb.ResultDesc || null, order.id]
      );
    } else {
      await db.run(
        `UPDATE orders SET mpesa_status = ?, mpesa_result_desc = ? WHERE id = ?`,
        [statusFromResultCode(resultCode), cb.ResultDesc || null, order.id]
      );
    }
    res.json(ack);
  } catch (e) {
    console.error('callback error:', e);
    res.json(ack); // acknowledge anyway; the audit row / status query will reconcile
  }
}

// Mounted here at the original address, and in server.js at a neutral
// address with no "mpesa" in it, since some developers report Safaricom
// silently dropping callbacks sent to addresses containing that word.
router.post('/callback/:secret', handleCallback);
router.callbackHandler = handleCallback;

// ---- Admin tools: check the setup and run a safe test ----------------------

// GET /api/mpesa/config-check — admin only. Reports which settings are present
// (never their values) and whether Daraja accepts our credentials.
router.get('/config-check', requireAuth, requireRole('admin'), async (req, res) => {
  const c = cfg();
  const missing = missingConfig();
  const result = {
    environment: c.env,
    base_url: c.baseUrl,
    callback_url: c.callbackBase && c.callbackSecret ? `${c.callbackBase}/api/payments/hook/••••••` : null,
    settings: {
      MPESA_CONSUMER_KEY: !!c.key, MPESA_CONSUMER_SECRET: !!c.secret, MPESA_SHORTCODE: !!c.shortcode,
      MPESA_PASSKEY: !!c.passkey, MPESA_CALLBACK_URL: !!c.callbackBase, MPESA_CALLBACK_SECRET: !!c.callbackSecret,
    },
    missing,
    token_ok: false,
    token_error: null,
    callback_is_https: c.callbackBase.startsWith('https://'),
  };
  if (!c.key || !c.secret) {
    result.token_error = 'Consumer key/secret not set';
    return res.json(result);
  }
  try {
    await getAccessToken();
    result.token_ok = true;
  } catch (e) {
    result.token_error = e.message;
  }
  res.json(result);
});

// POST /api/mpesa/test-push   Body: { phone } — admin only. Sends a KES 1 prompt
// with no order attached, to prove the whole path works end to end. The
// result lands in /events like any other callback.
router.post('/test-push', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const missing = missingConfig();
    if (missing.length) return res.status(400).json({ error: `Missing settings: ${missing.join(', ')}` });
    const msisdn = normalizePhone(req.body.phone);
    if (!msisdn) return res.status(400).json({ error: 'Enter a valid Safaricom number, e.g. 0712 345 678' });
    const { httpOk, data } = await sendStkPush({ amount: 1, phone: msisdn, accountRef: 'TEST', description: 'Uchumi test' });
    if (!httpOk || String(data.ResponseCode) !== '0') {
      return res.status(502).json({ error: data.errorMessage || data.CustomerMessage || 'Daraja rejected the request', detail: data });
    }
    res.json({ sent: true, checkout_request_id: data.CheckoutRequestID, message: data.CustomerMessage });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/mpesa/test-query   Body: { checkout_request_id } — admin only.
// Asks Safaricom directly what happened to a prompt, so a test can be
// settled even when the callback never reaches us. Also tells you whether
// the callback DID arrive, which is the thing we're trying to prove.
router.post('/test-query', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const id = req.body.checkout_request_id;
    if (!id) return res.status(400).json({ error: 'checkout_request_id is required' });
    if (missingConfig().length) return res.status(400).json({ error: 'M-Pesa settings are incomplete' });
    const q = await queryStkStatus(id);
    const hasResult = q && q.ResultCode !== undefined && q.ResultCode !== null && q.ResultCode !== '';
    if (!hasResult) {
      return res.json({ done: false, message: q.errorMessage || 'Safaricom has not finished processing this yet. Try again in a few seconds.' });
    }
    const code = Number(q.ResultCode);
    const existing = await db.get('SELECT id FROM mpesa_events WHERE checkout_request_id = ?', [id]);
    if (!existing) {
      await db.run(
        `INSERT INTO mpesa_events (checkout_request_id, order_code, result_code, result_desc, raw) VALUES (?, NULL, ?, ?, ?)`,
        [id, code, `${q.ResultDesc || ''} (found by asking Safaricom; the callback did not arrive)`, JSON.stringify(q).slice(0, 4000)]
      );
    }
    res.json({ done: true, result_code: code, result_desc: q.ResultDesc || null, callback_received: !!existing });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/mpesa/events — admin only. The latest callbacks Safaricom sent us.
router.get('/events', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const rows = await db.all(
      `SELECT id, checkout_request_id, order_code, result_code, result_desc, amount, receipt, phone, created_at
       FROM mpesa_events ORDER BY id DESC LIMIT 20`
    );
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Failed to load M-Pesa events' });
  }
});

module.exports = router;
