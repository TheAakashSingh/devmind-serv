// Client-to-code API: requirement → plan, change requests, client reports, Word exports.
import { Router, Request, Response } from 'express';
import { quotaState, incrementUsage } from '../services/quota';
import { analyzeRequirement, changeRequest, clientReport, extractText, normalisePlan, totals } from '../services/planner';
import { proposalDocx, reportDocx, quote } from '../services/proposalDoc';

export const planRouter = Router();

const uid = (req: Request) => (req as any).userId as string;
const MAX_FILE_B64 = 7 * 1024 * 1024; // fits the 8 MB JSON body limit

async function gate(req: Request, res: Response): Promise<boolean> {
  const q = await quotaState(uid(req));
  if (!q.ok) { res.status(429).json({ error: q.reason === 'monthly' ? 'You have used this month\'s AI allowance for your plan. Upgrade on devmind.singhjitech.com, or wait for the new month.' : 'You have used today\'s requests for your plan. Upgrade on devmind.singhjitech.com, or try again tomorrow.' }); return false; }
  return true;
}

// POST /v1/plan/extract  { fileName, base64 } → { text }
planRouter.post('/extract', async (req: Request, res: Response) => {
  const { fileName, base64 } = req.body || {};
  if (typeof fileName !== 'string' || typeof base64 !== 'string') return res.status(400).json({ error: 'fileName and base64 are required.' });
  if (base64.length > MAX_FILE_B64) return res.status(413).json({ error: 'File is too large. Keep it under 5 MB.' });
  try {
    const text = (await extractText(fileName, base64)).trim();
    if (!text) return res.status(422).json({ error: 'No text found in this file. A scanned PDF needs to be converted to text first.' });
    res.json({ text: text.slice(0, 60000), truncated: text.length > 60000 });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

// POST /v1/plan/analyze  { requirement, codebase?, notes? } → { plan, totals }
planRouter.post('/analyze', async (req: Request, res: Response) => {
  const { requirement, codebase, notes } = req.body || {};
  if (typeof requirement !== 'string' || requirement.trim().length < 30) return res.status(400).json({ error: 'Add the client requirement (at least a few sentences).' });
  if (!(await gate(req, res))) return;
  try {
    const plan = await analyzeRequirement(requirement, typeof codebase === 'string' ? codebase : '', typeof notes === 'string' ? notes : '');
    if (!plan.modules.length) return res.status(502).json({ error: 'Could not build a plan from this requirement. Add more detail and try again.' });
    await incrementUsage(uid(req), 'plan');
    res.json({ plan, totals: totals(plan) });
  } catch (e: any) { res.status(500).json({ error: e.message || 'Planning failed.' }); }
});

// POST /v1/plan/change  { plan, ask } → change impact
planRouter.post('/change', async (req: Request, res: Response) => {
  const { plan, ask } = req.body || {};
  if (!plan || typeof ask !== 'string' || !ask.trim()) return res.status(400).json({ error: 'plan and ask are required.' });
  if (!(await gate(req, res))) return;
  try {
    const result = await changeRequest(normalisePlanKeepIds(plan), ask);
    await incrementUsage(uid(req), 'plan');
    res.json(result);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// POST /v1/plan/report  { projectTitle, clientName?, period, done[], inProgress[], commits[], blockers? }
planRouter.post('/report', async (req: Request, res: Response) => {
  const b = req.body || {};
  const arr = (x: unknown) => Array.isArray(x) ? x.map(String) : [];
  if (!b.projectTitle) return res.status(400).json({ error: 'projectTitle is required.' });
  if (!(await gate(req, res))) return;
  try {
    const report = await clientReport({ projectTitle: String(b.projectTitle), clientName: b.clientName ? String(b.clientName) : '', period: String(b.period || ''), done: arr(b.done), inProgress: arr(b.inProgress), commits: arr(b.commits), blockers: b.blockers ? String(b.blockers) : '' });
    await incrementUsage(uid(req), 'plan');
    res.json({ report });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// POST /v1/plan/proposal.docx  { plan, options } → { base64 }  (no AI call, not counted)
planRouter.post('/proposal.docx', async (req: Request, res: Response) => {
  const { plan, options } = req.body || {};
  if (!plan) return res.status(400).json({ error: 'plan is required.' });
  try {
    const p = normalisePlanKeepIds(plan);
    const buf = await proposalDocx(p, options || {});
    res.json({ base64: buf.toString('base64'), quote: quote(p, options || {}) });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// POST /v1/plan/report.docx  { title, period, company, report } → { base64 }
planRouter.post('/report.docx', async (req: Request, res: Response) => {
  const { title, period, company, report } = req.body || {};
  if (!report) return res.status(400).json({ error: 'report is required.' });
  try {
    const arr = (x: unknown) => Array.isArray(x) ? x.map(String).slice(0, 30) : [];
    const buf = await reportDocx(String(title || 'Project'), String(period || ''), String(company || ''), { headline: String(report.headline || ''), completed: arr(report.completed), inProgress: arr(report.inProgress), nextWeek: arr(report.nextWeek), needFromClient: arr(report.needFromClient), risks: arr(report.risks) });
    res.json({ base64: buf.toString('base64') });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

/** Like normalisePlan, but keeps the client's task ids (T1, T2…) so tasks.md and the plan stay in step. */
function normalisePlanKeepIds(raw: any) {
  const p = normalisePlan(raw);
  const ids: string[] = [];
  for (const m of Array.isArray(raw?.modules) ? raw.modules : []) for (const s of Array.isArray(m?.stories) ? m.stories : []) for (const t of Array.isArray(s?.tasks) ? s.tasks : []) ids.push(typeof t?.id === 'string' && /^[A-Z]{1,3}\d{1,4}$/.test(t.id) ? t.id : '');
  let i = 0;
  for (const m of p.modules) for (const s of m.stories) for (const t of s.tasks) { const keep = ids[i++]; if (keep) t.id = keep; }
  return p;
}
