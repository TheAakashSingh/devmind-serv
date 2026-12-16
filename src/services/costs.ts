// AI spend tracking and monthly budgets per plan, so no plan can cost more than it earns.
import { AsyncLocalStorage } from 'async_hooks';
import type { Request, Response, NextFunction } from 'express';
import { db } from './db';

// DeepSeek peak prices (USD per 1M tokens), used as a safe upper bound. Override with env if DeepSeek changes prices.
const P_MISS = Number(process.env.AI_PRICE_INPUT_MISS || 0.30);
const P_HIT = Number(process.env.AI_PRICE_INPUT_HIT || 0.006);
const P_OUT = Number(process.env.AI_PRICE_OUTPUT || 1.20);

// Monthly AI budget per plan, in micro-USD (1,000,000 = $1). About 40% of the plan price at ₹88 to the dollar.
export const BUDGETS: Record<string, number> = {
  free: Number(process.env.AI_BUDGET_FREE || 400_000),     // $0.40 ≈ ₹35
  solo: Number(process.env.AI_BUDGET_SOLO || 3_500_000),   // $3.50 ≈ ₹310 of ₹799
  pro:  Number(process.env.AI_BUDGET_PRO  || 7_500_000),   // $7.50 ≈ ₹660 of ₹1,699
  team: Number(process.env.AI_BUDGET_TEAM || 6_000_000),   // $6.00 ≈ ₹530 of ₹1,399 a seat
};

const store = new AsyncLocalStorage<{ userId: string; micro: number }>();
const month = () => new Date().toISOString().slice(0, 7);

/** Price one model call from its usage block (OpenAI/DeepSeek shape). */
export function microUsd(u: any): number {
  if (!u) return 0;
  const prompt = Number(u.prompt_tokens || 0);
  const hit = Number(u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0);
  const miss = Number(u.prompt_cache_miss_tokens ?? Math.max(0, prompt - hit));
  const out = Number(u.completion_tokens || 0);
  return Math.ceil(miss * P_MISS + hit * P_HIT + out * P_OUT);
}

/** Called after every model call; adds the cost to the current request. */
export function recordUsage(usage: any) { const s = store.getStore(); if (s) s.micro += microUsd(usage); }
/** For streams without a usage block: estimate from characters (4 chars ≈ 1 token). */
export function recordEstimate(inputChars: number, outputChars: number) {
  recordUsage({ prompt_tokens: Math.ceil(inputChars / 4), prompt_cache_hit_tokens: 0, completion_tokens: Math.ceil(outputChars / 4) });
}

/** Express middleware: track the AI cost of this request and save it when the response ends. */
export function trackCost(req: Request, res: Response, next: NextFunction) {
  const userId = (req as any).userId;
  if (!userId) return next();
  const ctx = { userId, micro: 0 };
  res.on('finish', () => { if (ctx.micro > 0) void addSpend(userId, ctx.micro).catch(() => {}); });
  res.on('close', () => { if (ctx.micro > 0 && !res.writableFinished) void addSpend(userId, ctx.micro).catch(() => {}); });
  store.run(ctx, () => next());
}

async function addSpend(userId: string, micro: number) {
  await db.query(
    `INSERT INTO ai_spend (user_id, month, micro_usd) VALUES ($1,$2,$3)
     ON CONFLICT (user_id, month) DO UPDATE SET micro_usd = ai_spend.micro_usd + EXCLUDED.micro_usd`,
    [userId, month(), Math.round(micro)]
  );
}

export async function monthSpend(userId: string): Promise<number> {
  const r = await db.query('SELECT micro_usd FROM ai_spend WHERE user_id=$1 AND month=$2', [userId, month()]);
  return Number(r.rows[0]?.micro_usd || 0);
}
