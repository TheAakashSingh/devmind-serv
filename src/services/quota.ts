import { db } from './db';
import { BUDGETS, monthSpend } from './costs';

export const LIMITS: Record<string, number> = {
  free: 20,
  solo: 100,
  pro:  500,
  team: 2000,
};

/** The plan a user actually has now: paid plans fall back to free once they expire. */
export async function effectivePlan(userId: string): Promise<{ plan: string; expiresAt: string | null } | null> {
  const r = await db.query('SELECT plan, plan_expires_at FROM users WHERE id=$1', [userId]);
  if (!r.rows.length) return null;
  const { plan, plan_expires_at } = r.rows[0];
  const expired = plan !== 'free' && plan_expires_at && new Date(plan_expires_at).getTime() < Date.now();
  return { plan: expired ? 'free' : (plan || 'free'), expiresAt: plan_expires_at ? new Date(plan_expires_at).toISOString() : null };
}

export interface QuotaState { ok: boolean; plan: string; used: number; limit: number; spend: number; budget: number; reason?: 'daily' | 'monthly' }

export async function quotaState(userId: string): Promise<QuotaState> {
  const ep = await effectivePlan(userId);
  if (!ep) return { ok: false, plan: 'free', used: 0, limit: 0, spend: 0, budget: 0, reason: 'daily' };
  const limit = LIMITS[ep.plan] ?? LIMITS.free;
  const budget = BUDGETS[ep.plan] ?? BUDGETS.free;
  const usageRow = await db.query("SELECT COUNT(*) as cnt FROM usage_logs WHERE user_id=$1 AND created_at > NOW() - INTERVAL '1 day'", [userId]);
  const used = parseInt(usageRow.rows[0].cnt, 10);
  const spend = await monthSpend(userId);
  if (used >= limit) return { ok: false, plan: ep.plan, used, limit, spend, budget, reason: 'daily' };
  if (spend >= budget) return { ok: false, plan: ep.plan, used, limit, spend, budget, reason: 'monthly' };
  return { ok: true, plan: ep.plan, used, limit, spend, budget };
}

export async function checkQuota(userId: string): Promise<boolean> {
  return (await quotaState(userId)).ok;
}

export async function incrementUsage(userId: string, action = 'api', tokens = 0) {
  await incrementUsageDetailed(userId, {
    action,
    model: null,
    tokensIn: tokens,
    tokensOut: 0,
    requestMs: 0,
    status: 'ok',
    usedFallback: false,
    errorMessage: null,
  });
}

export async function incrementUsageDetailed(
  userId: string,
  input: {
    action: string;
    model: string | null;
    tokensIn: number;
    tokensOut: number;
    requestMs: number;
    status: 'ok' | 'error';
    usedFallback: boolean;
    fallbackReason?: string | null;
    retryCount?: number;
    riskLevel?: string | null;
    verifierFailed?: number;
    errorMessage: string | null;
  }
) {
  await db.query(
    `INSERT INTO usage_logs (user_id, action, model, tokens, tokens_in, tokens_out, request_ms, status, used_fallback, fallback_reason, retry_count, risk_level, verifier_failed, error_message, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())`,
    [
      userId,
      input.action,
      input.model,
      Math.max(0, (input.tokensIn || 0) + (input.tokensOut || 0)),
      input.tokensIn || 0,
      input.tokensOut || 0,
      input.requestMs || 0,
      input.status || 'ok',
      Boolean(input.usedFallback),
      input.fallbackReason || null,
      Math.max(0, input.retryCount || 0),
      input.riskLevel || null,
      Math.max(0, input.verifierFailed || 0),
      input.errorMessage || null,
    ]
  );
}
