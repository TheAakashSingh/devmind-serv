const QUOTA_MSG = 'You have reached your plan limit for now. Requests reset daily and AI usage resets monthly. Upgrade on devmind.singhjitech.com for more.';
import { parseReplyLanguage } from '../services/replyLanguage';
import { Router, Request, Response } from 'express';
import { db } from '../services/db';
import { checkQuota, incrementUsageDetailed } from '../services/quota';
import { getPreferences } from '../services/deepseek';
import { agentStep, sanitizeAgentMessages, startTurn, useTurnStep, AGENT_TOOLS } from '../services/agent';

export const agentRouter = Router();

// GET /v1/agent/tools — lets the extension check which tools this server supports.
agentRouter.get('/tools', (_req: Request, res: Response) => {
  res.json({ tools: [...AGENT_TOOLS.map((t) => t.function.name), 'todo_write'], version: 2, thinking: process.env.AGENT_THINKING !== 'off' });
});

// POST /v1/agent/step — one model step of an agent turn.
// Body: { messages, turnId?, intent?, projectMemory? }
// Without turnId a new turn starts (charged as one request against the daily quota).
agentRouter.post('/step', async (req: Request, res: Response) => {
  const userId = (req as any).userId;
  const started = Date.now();
  let turnId = typeof req.body?.turnId === 'string' ? req.body.turnId : '';
  try {
    if (!turnId) {
      if (!(await checkQuota(userId))) {
        return res.status(429).json({ error: QUOTA_MSG });
      }
      turnId = startTurn(userId);
      await incrementUsageDetailed(userId, {
        action: 'agent', model: 'deepseek-chat', tokensIn: 0, tokensOut: 0, requestMs: 0,
        status: 'ok', usedFallback: false, errorMessage: null,
      });
    }
    const step = useTurnStep(turnId, userId);
    if (!step.ok) return res.status(409).json({ error: step.error });

    const messages = sanitizeAgentMessages(req.body?.messages);
    if (!messages.length || messages[0].role !== 'user') {
      return res.status(400).json({ error: 'messages must start with a user message' });
    }

    const pref = await getPreferences(userId).catch(() => ({} as any));
    const policies = await db.query(
      `SELECT policy_name, policy_text, scope FROM team_memory
       WHERE is_active=true AND status='approved' ORDER BY priority ASC, updated_at DESC LIMIT 8`
    ).catch(() => ({ rows: [] as any[] }));
    const teamPolicies = policies.rows
      .map((r: any) => `- [${r.scope}] ${r.policy_name}: ${String(r.policy_text || '').slice(0, 600)}`)
      .join('\n');

    const out = await agentStep(messages, {
      intent: String(req.body?.intent || pref.defaultIntent || 'build'),
      projectMemory: typeof req.body?.projectMemory === 'string' && req.body.projectMemory.trim()
        ? req.body.projectMemory
        : pref.projectMemory || '',
      teamPolicies,
      rules: typeof req.body?.rules === 'string' ? req.body.rules : '',
      memories: typeof req.body?.memories === 'string' ? req.body.memories : '',
      replyLanguage: parseReplyLanguage(req.body?.replyLanguage),
      planTool: Array.isArray(req.body?.clientTools) && req.body.clientTools.includes('todo_write'),
    });

    res.json({ turnId, ...out, ms: Date.now() - started });
  } catch (e: any) {
    const detail = e?.response?.data?.error?.message || e?.message || 'Agent step failed';
    console.error('[agent]', detail);
    void incrementUsageDetailed(userId, {
      action: 'agent', model: 'deepseek-chat', tokensIn: 0, tokensOut: 0, requestMs: Date.now() - started,
      status: 'error', usedFallback: false, errorMessage: String(detail).slice(0, 500),
    }).catch(() => {});
    res.status(502).json({ error: `AI provider error: ${detail}`, turnId });
  }
});
