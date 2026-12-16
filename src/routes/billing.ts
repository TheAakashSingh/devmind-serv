import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { db  } from '../services/db';

export const billingRouter = Router();

// ── Razorpay loaded lazily after dotenv runs ──────────────────────────────────
function getRazorpay() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Razorpay = require('razorpay');
  return new Razorpay({
    key_id:     process.env.RAZORPAY_KEY_ID     || '',
    key_secret: process.env.RAZORPAY_KEY_SECRET || '',
  });
}

/** Amounts in smallest currency units (paise / cents). Kept in sync with dashboard pricing. */
const PLANS: Record<string, { inr: number; usd: number; name: string }> = {
  solo: { inr: 79900, usd: 999, name: 'DevMind Solo' },
  pro:  { inr: 169900, usd: 1999, name: 'DevMind Pro' },
  team: { inr: 139900, usd: 1599, name: 'DevMind Team' },
};

billingRouter.get('/catalog', (_req: Request, res: Response) => {
  res.json({
    currencies: ['INR', 'USD'],
    plans: Object.entries(PLANS).map(([id, p]) => ({
      id,
      name: p.name,
      prices: { INR: p.inr, USD: p.usd },
    })),
  });
});

// ── POST /v1/billing/create-order ─────────────────────────────────────────────
billingRouter.post('/create-order', async (req: Request, res: Response) => {
  const { plan } = req.body;
  const currency = String(req.body?.currency || 'INR').toUpperCase();
  const userId   = (req as any).userId;
  if (!PLANS[plan]) return res.status(400).json({ error: 'Invalid plan' });
  if (!['INR', 'USD'].includes(currency)) return res.status(400).json({ error: 'Invalid currency' });
  const amount = currency === 'USD' ? PLANS[plan].usd : PLANS[plan].inr;

  try {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(503).json({ error: 'Payments are being set up. Please try again later or write to official@singhjitech.com.' });
    }
    const razorpay = getRazorpay();
    const order    = await razorpay.orders.create({
      amount,
      currency,
      notes:    { userId, plan, currency },
    });
    res.json({ orderId: order.id, amount, currency, plan, keyId: process.env.RAZORPAY_KEY_ID || '' });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /v1/billing/verify ───────────────────────────────────────────────────
// The plan, currency and amount come from the Razorpay order we created, never
// from the request body, so a cheap order can't be used to unlock a pricier plan.
billingRouter.post('/verify', async (req: Request, res: Response) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  const userId = (req as any).userId;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: 'Missing payment verification fields' });
  }

  const secret = process.env.RAZORPAY_KEY_SECRET || '';
  if (!secret) return res.status(500).json({ error: 'Payments are not configured.' });
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');
  const given = Buffer.from(String(razorpay_signature), 'utf8');
  const want = Buffer.from(expected, 'utf8');
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(400).json({ error: 'Invalid payment signature' });
  }

  const client = await db.connect();
  try {
    const order = await getRazorpay().orders.fetch(String(razorpay_order_id));
    const notes = order?.notes || {};
    const plan = String(notes.plan || '');
    const currency = String(order?.currency || notes.currency || '').toUpperCase();
    if (String(notes.userId || '') !== String(userId)) {
      return res.status(403).json({ error: 'This order belongs to a different account.' });
    }
    if (!PLANS[plan] || !['INR', 'USD'].includes(currency)) {
      return res.status(400).json({ error: 'Order has an unknown plan or currency.' });
    }
    const amount = currency === 'USD' ? PLANS[plan].usd : PLANS[plan].inr;
    if (Number(order.amount) !== amount) {
      return res.status(400).json({ error: 'Order amount does not match the plan price.' });
    }
    if (order.status !== 'paid' && Number(order.amount_paid || 0) < amount) {
      return res.status(400).json({ error: 'Payment has not been captured yet.' });
    }

    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT id FROM payments WHERE order_id=$1 OR payment_id=$2 LIMIT 1 FOR UPDATE',
      [razorpay_order_id, razorpay_payment_id]
    );
    if (existing.rows.length) {
      await client.query('ROLLBACK');
      return res.json({ success: true, plan, alreadyVerified: true });
    }
    await client.query(
      `INSERT INTO payments (user_id, plan, order_id, payment_id, amount, currency, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,'completed',NOW())`,
      [userId, plan, razorpay_order_id, razorpay_payment_id, amount, currency]
    );
    // 30 days per payment; paying again while active adds 30 days to the current end date.
    await client.query(
      `UPDATE users SET plan=$1,
         plan_expires_at = CASE WHEN plan=$1 AND plan_expires_at > NOW() THEN plan_expires_at + INTERVAL '30 days' ELSE NOW() + INTERVAL '30 days' END,
         updated_at=NOW() WHERE id=$2`, [plan, userId]);
    await client.query('COMMIT');
    res.json({ success: true, plan });
  } catch (e: any) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e?.error?.description || e.message || 'Payment verification failed' });
  } finally {
    client.release();
  }
});

// ── GET /v1/billing/history ───────────────────────────────────────────────────
billingRouter.get('/history', async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  try {
    const rows = await db.query(
      'SELECT plan, amount, currency, payment_id, created_at FROM payments WHERE user_id=$1 ORDER BY created_at DESC',
      [userId]
    );
    res.json(rows.rows);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});
