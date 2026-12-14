import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { db } from '../services/db';

// One-time import used to move accounts from the old server. Enabled only while
// MIGRATION_TOKEN is set; remove that parameter after the move to switch it off.
export const migrateRouter = Router();

function tokenOk(req: Request): boolean {
  const want = (process.env.MIGRATION_TOKEN || '').trim();
  const got = String(req.headers['x-migration-token'] || '').trim();
  if (want.length < 24 || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

const PLANS = new Set(['free', 'solo', 'pro', 'team', 'enterprise']);
const ts = (v: unknown) => (v ? new Date(String(v)).toISOString() : null);

migrateRouter.get('/status', (req: Request, res: Response) => {
  if (!tokenOk(req)) return res.status(403).json({ error: 'Migration is disabled or the token is wrong.' });
  db.query('SELECT (SELECT COUNT(*) FROM users)::int AS users, (SELECT COUNT(*) FROM payments)::int AS payments')
    .then((r) => res.json({ ok: true, ...r.rows[0] }))
    .catch((e) => res.status(500).json({ error: e.message }));
});

migrateRouter.post('/import', async (req: Request, res: Response) => {
  if (!tokenOk(req)) return res.status(403).json({ error: 'Migration is disabled or the token is wrong.' });
  const users = Array.isArray(req.body?.users) ? req.body.users.slice(0, 5000) : [];
  const payments = Array.isArray(req.body?.payments) ? req.body.payments.slice(0, 20000) : [];
  const policies = Array.isArray(req.body?.teamMemory) ? req.body.teamMemory.slice(0, 500) : [];
  const client = await db.connect();
  const out = { users: 0, payments: 0, teamMemory: 0, skipped: [] as string[] };
  try {
    await client.query('BEGIN');
    for (const u of users) {
      if (!u?.id || !u?.email || !u?.api_key) { out.skipped.push(String(u?.email || u?.id || '?')); continue; }
      const r = await client.query(
        `INSERT INTO users (id, email, name, api_key, plan, is_admin, banned, ip_address, last_login_at, email_verified_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11,NOW()),NOW())
         ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, name=EXCLUDED.name, api_key=EXCLUDED.api_key, plan=EXCLUDED.plan,
           is_admin=EXCLUDED.is_admin, banned=EXCLUDED.banned, ip_address=EXCLUDED.ip_address, last_login_at=EXCLUDED.last_login_at,
           email_verified_at=EXCLUDED.email_verified_at, updated_at=NOW()`,
        [String(u.id), String(u.email).toLowerCase(), u.name ?? null, String(u.api_key),
         PLANS.has(u.plan) ? u.plan : 'free', Boolean(u.is_admin), Boolean(u.banned), u.ip_address ?? null,
         ts(u.last_login_at), ts(u.email_verified_at), ts(u.created_at)]
      );
      out.users += r.rowCount || 0;
    }
    for (const p of payments) {
      if (!p?.user_id || !p?.payment_id) continue;
      const r = await client.query(
        `INSERT INTO payments (user_id, plan, order_id, payment_id, amount, currency, status, created_at)
         SELECT $1,$2,$3,$4,$5,$6,$7,COALESCE($8,NOW()) WHERE EXISTS (SELECT 1 FROM users WHERE id=$1)
         ON CONFLICT (payment_id) DO NOTHING`,
        [String(p.user_id), String(p.plan || 'free'), String(p.order_id || `migrated:${p.payment_id}`), String(p.payment_id),
         Number(p.amount) || 0, String(p.currency || 'INR'), String(p.status || 'completed'), ts(p.created_at)]
      );
      out.payments += r.rowCount || 0;
    }
    for (const t of policies) {
      if (!t?.policy_name || !t?.policy_text) continue;
      const exists = await client.query('SELECT 1 FROM team_memory WHERE policy_name=$1 AND scope=$2', [t.policy_name, t.scope || 'global']);
      if (exists.rows.length) continue;
      await client.query(
        `INSERT INTO team_memory (scope, policy_name, policy_text, is_active, status, priority, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,NOW()),NOW())`,
        [t.scope || 'global', t.policy_name, t.policy_text, t.is_active !== false, t.status || 'approved',
         Number(t.priority) || 100, Number(t.version) || 1, ts(t.created_at)]
      );
      out.teamMemory += 1;
    }
    await client.query('COMMIT');
    res.json({ ok: true, imported: out });
  } catch (e: any) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});
