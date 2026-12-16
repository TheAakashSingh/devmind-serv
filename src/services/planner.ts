// Client-to-code: requirement → modules, estimates, quote, proposal, change requests, client reports.
import { deepseekChatRaw } from './deepseek';

export interface PlanTask { id: string; title: string; role: string; hoursLow: number; hoursHigh: number; }
export interface PlanStory { title: string; acceptance: string[]; tasks: PlanTask[]; }
export interface PlanModule { name: string; summary: string; stories: PlanStory[]; }
export interface Plan {
  title: string;
  clientName: string;
  summary: string;
  modules: PlanModule[];
  openQuestions: string[];
  assumptions: string[];
  outOfScope: string[];
}

export const ROLES = ['Frontend', 'Backend', 'Full stack', 'Mobile', 'UI/UX', 'QA', 'DevOps', 'Project management'];
const MAX_REQ_CHARS = 60000;

const clip = (s: unknown, n: number) => String(s ?? '').replace(/\s+\n/g, '\n').slice(0, n);
const num = (v: unknown, d = 0) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? Math.round(x * 2) / 2 : d; };
const strs = (a: unknown, max = 30, len = 300) => Array.isArray(a) ? a.map(x => clip(x, len)).filter(Boolean).slice(0, max) : [];

/** Turn whatever the model returned into a safe, consistent plan. */
export function normalisePlan(raw: any): Plan {
  let n = 0;
  const modules: PlanModule[] = (Array.isArray(raw?.modules) ? raw.modules : []).slice(0, 40).map((m: any) => ({
    name: clip(m?.name, 120) || 'Module',
    summary: clip(m?.summary, 400),
    stories: (Array.isArray(m?.stories) ? m.stories : []).slice(0, 30).map((s: any) => ({
      title: clip(s?.title, 200) || 'Story',
      acceptance: strs(s?.acceptance, 10, 240),
      tasks: (Array.isArray(s?.tasks) ? s.tasks : []).slice(0, 25).map((t: any) => {
        const lo = num(t?.hoursLow, 1), hi = Math.max(lo, num(t?.hoursHigh, lo));
        const role = ROLES.includes(t?.role) ? t.role : 'Full stack';
        return { id: `T${++n}`, title: clip(t?.title, 200) || 'Task', role, hoursLow: lo, hoursHigh: hi };
      }),
    })),
  }));
  return {
    title: clip(raw?.title, 140) || 'Project plan',
    clientName: clip(raw?.clientName, 120),
    summary: clip(raw?.summary, 1200),
    modules,
    openQuestions: strs(raw?.openQuestions),
    assumptions: strs(raw?.assumptions),
    outOfScope: strs(raw?.outOfScope),
  };
}

export function totals(plan: Plan) {
  const byRole: Record<string, { low: number; high: number }> = {};
  let low = 0, high = 0, tasks = 0;
  for (const m of plan.modules) for (const s of m.stories) for (const t of s.tasks) {
    tasks++; low += t.hoursLow; high += t.hoursHigh;
    byRole[t.role] = byRole[t.role] || { low: 0, high: 0 };
    byRole[t.role].low += t.hoursLow; byRole[t.role].high += t.hoursHigh;
  }
  return { tasks, low, high, byRole };
}

async function askJson(system: string, user: string, maxTokens = 7000): Promise<any> {
  const data = await deepseekChatRaw({
    model: 'deepseek-chat',
    temperature: 0.2,
    max_tokens: maxTokens,
    response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  });
  const text = data?.choices?.[0]?.message?.content || '{}';
  try { return JSON.parse(text); } catch {
    const m = text.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]);
    throw new Error('The model returned an unreadable plan. Try again.');
  }
}

const PLAN_SYSTEM = `You are a senior delivery lead at an Indian software agency. You turn a client's requirement into a delivery plan with honest effort estimates.
Return ONLY a JSON object with this shape:
{"title": string, "clientName": string (empty if unknown), "summary": string (3-4 sentences, plain business language),
 "modules": [{"name": string, "summary": string, "stories": [{"title": "As a <user>, I can <goal>", "acceptance": [string], "tasks": [{"title": string, "role": one of ${JSON.stringify(ROLES)}, "hoursLow": number, "hoursHigh": number}]}]}],
 "openQuestions": [string], "assumptions": [string], "outOfScope": [string]}
Rules:
- Cover everything the requirement asks for; do not invent features it does not imply. Put guesses in assumptions and unclear points in openQuestions.
- Tasks are concrete engineering work of 2 to 24 hours each. Include design, testing, deployment and project management tasks where a real project needs them.
- hoursLow is the realistic best case for a mid-level developer, hoursHigh the realistic worst case. Never give a single number.
- If an existing codebase summary is given, reuse what exists and estimate only the new work.`;

export async function analyzeRequirement(requirement: string, codebase = '', notes = ''): Promise<Plan> {
  const user = `CLIENT REQUIREMENT:\n${clip(requirement, MAX_REQ_CHARS)}\n\n${codebase ? `EXISTING CODEBASE SUMMARY:\n${clip(codebase, 8000)}\n\n` : ''}${notes ? `NOTES FROM THE AGENCY:\n${clip(notes, 2000)}\n` : ''}`;
  return normalisePlan(await askJson(PLAN_SYSTEM, user));
}

export async function changeRequest(plan: Plan, ask: string) {
  const sys = `You are a senior delivery lead. A client asked for a change to an agreed plan. Return ONLY JSON:
{"summary": string (what the change means, 2 sentences), "impact": "small"|"medium"|"large",
 "newTasks": [{"title": string, "role": one of ${JSON.stringify(ROLES)}, "hoursLow": number, "hoursHigh": number, "module": string}],
 "changedTasks": [{"id": string, "reason": string, "hoursLow": number, "hoursHigh": number}],
 "removedTaskIds": [string], "questions": [string]}
Only include tasks the change really affects. Use task ids exactly as given.`;
  const brief = plan.modules.map(m => `## ${m.name}\n` + m.stories.map(s => s.tasks.map(t => `${t.id} | ${t.title} | ${t.role} | ${t.hoursLow}-${t.hoursHigh}h`).join('\n')).join('\n')).join('\n');
  const raw = await askJson(sys, `CURRENT PLAN TASKS:\n${clip(brief, 30000)}\n\nCLIENT CHANGE REQUEST:\n${clip(ask, 6000)}`, 3000);
  const ids = new Set(plan.modules.flatMap(m => m.stories.flatMap(s => s.tasks.map(t => t.id))));
  return {
    summary: clip(raw?.summary, 600),
    impact: ['small', 'medium', 'large'].includes(raw?.impact) ? raw.impact : 'medium',
    newTasks: (Array.isArray(raw?.newTasks) ? raw.newTasks : []).slice(0, 40).map((t: any) => {
      const lo = num(t?.hoursLow, 1); return { title: clip(t?.title, 200), role: ROLES.includes(t?.role) ? t.role : 'Full stack', hoursLow: lo, hoursHigh: Math.max(lo, num(t?.hoursHigh, lo)), module: clip(t?.module, 120) };
    }).filter((t: any) => t.title),
    changedTasks: (Array.isArray(raw?.changedTasks) ? raw.changedTasks : []).filter((t: any) => ids.has(t?.id)).slice(0, 40).map((t: any) => {
      const lo = num(t?.hoursLow, 1); return { id: t.id, reason: clip(t?.reason, 300), hoursLow: lo, hoursHigh: Math.max(lo, num(t?.hoursHigh, lo)) };
    }),
    removedTaskIds: strs(raw?.removedTaskIds, 40, 20).filter(id => ids.has(id)),
    questions: strs(raw?.questions, 10),
  };
}

export async function clientReport(input: { projectTitle: string; clientName?: string; period: string; done: string[]; inProgress: string[]; commits: string[]; blockers?: string }) {
  const sys = `You write weekly status updates from an Indian software agency to its client. The client is not technical.
Return ONLY JSON: {"headline": string (one sentence: where the project stands), "completed": [string], "inProgress": [string], "nextWeek": [string], "needFromClient": [string], "risks": [string]}
Rules: plain business language, no code, no file names, no commit hashes. Group related technical items into one outcome the client cares about. Be honest about delays. Never invent work that is not in the input.`;
  const user = `PROJECT: ${clip(input.projectTitle, 140)}\nCLIENT: ${clip(input.clientName, 120)}\nPERIOD: ${clip(input.period, 80)}\n\nTASKS DONE:\n${input.done.map(x => '- ' + clip(x, 200)).join('\n') || '- none'}\n\nTASKS IN PROGRESS:\n${input.inProgress.map(x => '- ' + clip(x, 200)).join('\n') || '- none'}\n\nCODE CHANGES THIS PERIOD:\n${input.commits.slice(0, 120).map(x => '- ' + clip(x, 200)).join('\n') || '- none'}\n\nBLOCKERS NOTED BY THE TEAM:\n${clip(input.blockers, 1500) || 'none'}`;
  const raw = await askJson(sys, user, 2000);
  return {
    headline: clip(raw?.headline, 300),
    completed: strs(raw?.completed, 20), inProgress: strs(raw?.inProgress, 20), nextWeek: strs(raw?.nextWeek, 20),
    needFromClient: strs(raw?.needFromClient, 10), risks: strs(raw?.risks, 10),
  };
}

/** Extract plain text from an uploaded requirement file. */
export async function extractText(fileName: string, base64: string): Promise<string> {
  const buf = Buffer.from(base64, 'base64');
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf') {
    const pdf = (await import('pdf-parse')).default as any;
    return (await pdf(buf)).text || '';
  }
  if (ext === 'docx') {
    const mammoth = await import('mammoth');
    return (await mammoth.extractRawText({ buffer: buf })).value || '';
  }
  if (['txt', 'md', 'markdown', 'csv', 'json', 'eml', 'html', 'htm'].includes(ext)) {
    const t = buf.toString('utf8');
    return ext.startsWith('htm') ? t.replace(/<[^>]+>/g, ' ') : t;
  }
  throw new Error('Unsupported file type. Use PDF, Word (.docx), text or Markdown.');
}
