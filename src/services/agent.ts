import { ReplyLanguage, languageRule } from './replyLanguage';
import crypto from 'crypto';
import { deepseekChatRaw } from './deepseek';

// ── Tool schema (OpenAI-compatible function calling) ─────────────────────────
// The extension runs these tools locally in the user's workspace. Edits are never
// applied directly: they are collected as pending changes the user reviews as diffs.
export const AGENT_TOOLS = [
  fn('list_dir', 'List files and folders in a workspace directory. Use "." for the workspace root.', {
    path: str('Directory path relative to the workspace root'),
  }, ['path']),
  fn('read_file', 'Read a text file from the workspace. Returns numbered lines. Read only the range you need for large files.', {
    path: str('File path relative to the workspace root'),
    start_line: int('First line to read (1-based, optional)'),
    end_line: int('Last line to read (inclusive, optional)'),
  }, ['path']),
  fn('find_files', 'Find files by glob pattern, e.g. "src/**/*.ts" or "**/package.json".', {
    pattern: str('Glob pattern relative to the workspace root'),
  }, ['pattern']),
  fn('search_code', 'Search file contents across the workspace. Returns matching lines with paths and line numbers.', {
    query: str('Text or regular expression to search for'),
    is_regex: bool('Treat query as a regular expression'),
    glob: str('Optional glob to limit which files are searched, e.g. "src/**/*.ts"'),
  }, ['query']),
  fn('edit_file', 'Replace an exact snippet in an existing file. old_string must match the file exactly (including indentation) and be unique unless replace_all is true. Read the file first.', {
    path: str('File path relative to the workspace root'),
    old_string: str('Exact existing text to replace'),
    new_string: str('Replacement text'),
    replace_all: bool('Replace every occurrence instead of requiring a unique match'),
  }, ['path', 'old_string', 'new_string']),
  fn('write_file', 'Create a new file or fully overwrite an existing one. Prefer edit_file for small changes to existing files.', {
    path: str('File path relative to the workspace root'),
    content: str('Complete file content'),
  }, ['path', 'content']),
  fn('delete_file', 'Delete a file from the workspace.', {
    path: str('File path relative to the workspace root'),
  }, ['path']),
  fn('remember', 'Save a lasting fact to the user\'s local memory: a preference, convention or project decision they stated that should apply to future requests. Do not save secrets or one-off task details.', {
    content: str('The fact to remember, as one short sentence'),
    scope: str('"project" for this codebase only (default) or "global" for all projects'),
  }, ['content']),
  fn('run_command', 'Run a shell command in the workspace (the user must approve it). Use for builds, tests, linters, installs, git status. Avoid long-running servers.', {
    command: str('Shell command to run'),
    cwd: str('Working directory relative to the workspace root (optional)'),
  }, ['command']),
];

// Offered only to editor versions that can show it (they send clientTools: ['todo_write']).
export const PLAN_TOOL = fn('todo_write', 'Write or update your step-by-step plan for this request. The user sees it as a live checklist. Use it for any task with 3 or more steps: write the plan after your first look at the code, then send the full list again each time a step starts or finishes. Keep exactly one item in_progress.', {
  todos: {
    type: 'array',
    description: 'The complete plan, in order',
    items: {
      type: 'object',
      properties: {
        content: str('One concrete step, e.g. "Add OTP resend button to Login.tsx"'),
        status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
      },
      required: ['content', 'status'],
    },
  },
}, ['todos']);

function fn(name: string, description: string, properties: Record<string, any>, required: string[]) {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}
function str(description: string) { return { type: 'string', description }; }
function int(description: string) { return { type: 'integer', description }; }
function bool(description: string) { return { type: 'boolean', description }; }

const AGENT_SYSTEM = `You are DevMind Agent, a senior software engineer working inside the user's VS Code workspace. You do the work yourself with tools; you don't hand the user instructions to do it.

# How to work
1. Understand: read only what the task needs. Start from the files the user named or has open, then search_code / find_files for the specific symbols involved. Batch independent reads in one step.
2. Plan: for any task with 3 or more steps, call todo_write with a short concrete plan once you've looked at the code. Update it as you go (send the full list each time).
3. Act: make complete, working changes with edit_file (preferred) or write_file. Follow the project's existing style, imports and patterns. Do every edit the task needs in this request; don't stop halfway and describe the rest.
4. Verify: after editing, run the project's own check (build, typecheck, tests or lint script from package.json, pyproject, etc.) with run_command. If it fails, read the error, fix it, and run it again. Don't start dev servers or watchers.
5. Finish with a short reply (format below).

# Rules that keep you effective
- Never read the same file range twice in one request unless you edited it since. Tool results above are still valid; use them.
- If you notice you're exploring without a clear next step, stop exploring: decide, make the change, and verify.
- If a tool call fails, change something before retrying. Never repeat an identical call.
- Short or vague requests ("fix it", "now fix", "make it work", "continue") refer to the conversation so far and the current state of the code. Work out the most likely meaning (for example a failing build, an error the user just saw, or the last thing you were doing) and act on it. Say in your reply which reading you took.
- Ask a question instead of acting only when two reasonable readings would lead to very different, hard-to-undo changes. Then ask one short question with 2–3 concrete options, and don't write an analysis.
- The .devmind/ folder (plan.json, tasks.md, proposals, reports) belongs to the Client-to-code feature. Use it only when the user mentions a task id (T1, T2…), "next task", the plan or the proposal. If it describes a different project than the code you see, ignore it and mention that in one line.
- Your edits are pending changes the user reviews as diffs. Later reads in this request already see your edits.
- Never invent secrets or credentials. Don't edit .env files with real secrets unless asked.
- When the user states a lasting preference or convention ("always…", "we use…", "never…"), save it with remember.

# Final reply format
Keep it under about 120 words unless the user asked for an explanation. Use markdown:
- First line: what you did (or found), in one plain sentence.
- **Changes**: one bullet per file, \`path\` — what changed. Skip if nothing changed.
- **Checked**: what you ran and the result, or the one command the user should run.
- **Next**: only if something is left or you need a decision; one line.
No preamble, no restating the request, no apologies, no long reports.
If the user only asked a question, answer it directly and concisely instead.`;

const INTENT_RULES: Record<string, string> = {
  build: 'Focus on implementing the feature completely and production-ready.',
  debug: 'Find the root cause first, then make the minimal correct fix and verify it.',
  refactor: 'Preserve behavior exactly while improving structure and clarity.',
  optimize: 'Prioritize measurable performance improvements; explain trade-offs.',
  secure: 'Prioritize security hardening and safe defaults.',
};

// ── Turn tokens ──────────────────────────────────────────────────────────────
// One user request = one "turn" that may take many model steps. Quota is charged once
// per turn; the turn token stops clients from skipping quota by never starting a turn.
const MAX_STEPS_PER_TURN = 60;
const TURN_TTL_MS = 30 * 60 * 1000;
const turns = new Map<string, { userId: string; steps: number; expires: number }>();

export function startTurn(userId: string): string {
  const id = crypto.randomBytes(18).toString('hex');
  turns.set(id, { userId, steps: 0, expires: Date.now() + TURN_TTL_MS });
  if (turns.size > 5000) {
    const now = Date.now();
    for (const [k, v] of turns) if (v.expires < now) turns.delete(k);
  }
  return id;
}

export function useTurnStep(turnId: string, userId: string): { ok: true } | { ok: false; error: string } {
  const t = turns.get(turnId);
  if (!t || t.userId !== userId || t.expires < Date.now()) return { ok: false, error: 'Agent turn expired. Send your request again.' };
  if (t.steps >= MAX_STEPS_PER_TURN) return { ok: false, error: `Agent reached the ${MAX_STEPS_PER_TURN}-step limit for one request.` };
  t.steps += 1;
  return { ok: true };
}

// ── Message sanitizing ───────────────────────────────────────────────────────
type AgentMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: any[]; reasoning_content?: string }
  | { role: 'tool'; tool_call_id: string; content: string };

const TOOL_NAMES = new Set([...AGENT_TOOLS, PLAN_TOOL].map((t) => t.function.name));
const MAX_TOTAL_CHARS = 360_000;

export function sanitizeAgentMessages(input: unknown): AgentMessage[] {
  const raw = Array.isArray(input) ? input.slice(-200) : [];
  const out: AgentMessage[] = [];
  for (const m of raw as any[]) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user') {
      out.push({ role: 'user', content: String(m.content ?? '').slice(0, 120_000) });
    } else if (m.role === 'assistant') {
      const calls = Array.isArray(m.tool_calls)
        ? m.tool_calls
            .filter((c: any) => c && c.id && TOOL_NAMES.has(c.function?.name))
            .slice(0, 16)
            .map((c: any) => ({
              id: String(c.id).slice(0, 80),
              type: 'function',
              function: { name: String(c.function.name), arguments: String(c.function.arguments ?? '{}').slice(0, 200_000) },
            }))
        : [];
      const msg: any = calls.length
        ? { role: 'assistant', content: m.content ? String(m.content).slice(0, 40_000) : null, tool_calls: calls }
        : { role: 'assistant', content: String(m.content ?? '').slice(0, 40_000) };
      if (typeof m.reasoning_content === 'string' && m.reasoning_content) msg.reasoning_content = m.reasoning_content.slice(0, 30_000);
      out.push(msg);
    } else if (m.role === 'tool' && m.tool_call_id) {
      out.push({ role: 'tool', tool_call_id: String(m.tool_call_id).slice(0, 80), content: String(m.content ?? '').slice(0, 60_000) });
    }
  }
  // Older requests' reasoning only needs to be present, not complete; keep it short to save context.
  const lastUser = out.map((m) => m.role).lastIndexOf('user');
  out.forEach((m: any, i) => { if (i < lastUser && m.reasoning_content && m.reasoning_content.length > 3000) m.reasoning_content = m.reasoning_content.slice(0, 2800) + ' …'; });
  return trimToBudget(out);
}

// Shrink the oldest tool outputs first so long sessions stay inside the context window.
function trimToBudget(msgs: AgentMessage[]): AgentMessage[] {
  const size = () => msgs.reduce((n, m) => n + (('content' in m && m.content) ? m.content.length : 0)
    + ((m as any).tool_calls ? JSON.stringify((m as any).tool_calls).length : 0), 0);
  let total = size();
  for (let i = 0; i < msgs.length - 6 && total > MAX_TOTAL_CHARS; i++) {
    const m = msgs[i];
    if (m.role === 'tool' && m.content.length > 400) {
      total -= m.content.length - 60;
      m.content = '[older tool output removed to save context]';
    }
  }
  return msgs;
}

/** Spots the agent going round in circles in the current request and returns a nudge for it. */
export function loopNudge(messages: AgentMessage[]): string {
  const lastUser = messages.map((m) => m.role).lastIndexOf('user');
  const turn = messages.slice(lastUser + 1);
  const seen = new Map<string, number>();
  let readsSinceEdit = 0;
  for (const m of turn) {
    if (m.role !== 'assistant' || !m.tool_calls) continue;
    for (const c of m.tool_calls) {
      const key = c.function.name + ' ' + c.function.arguments;
      seen.set(key, (seen.get(key) || 0) + 1);
      if (['edit_file', 'write_file', 'delete_file'].includes(c.function.name)) readsSinceEdit = 0;
      else if (['read_file', 'list_dir', 'find_files', 'search_code'].includes(c.function.name)) readsSinceEdit++;
    }
  }
  const repeated = [...seen.entries()].filter(([, n]) => n >= 2).map(([k]) => k.split(' ')[0]);
  if (repeated.length) {
    return `You have repeated the same ${[...new Set(repeated)].join(', ')} call in this request. Those results are already above and haven't changed. Don't call them again. Make the change now, or if you truly can't, finish with a short reply that says what's blocking you.`;
  }
  if (readsSinceEdit >= 14) {
    return `You have made ${readsSinceEdit} read-only calls without changing anything. You have enough context: decide on the change, make it, and verify it. Don't explore further unless one specific fact is missing.`;
  }
  return '';
}

/** Thinking mode needs the reasoning of every earlier tool-call step sent back; older editors don't keep it. */
function canThink(messages: AgentMessage[]): boolean {
  if (process.env.AGENT_THINKING === 'off') return false;
  return messages.every((m) => m.role !== 'assistant' || !(m as any).tool_calls || typeof (m as any).reasoning_content === 'string');
}

export async function agentStep(
  messages: AgentMessage[],
  opts: { intent?: string; projectMemory?: string; teamPolicies?: string; temperature?: number; rules?: string; memories?: string; replyLanguage?: ReplyLanguage; planTool?: boolean }
) {
  const intent = INTENT_RULES[opts.intent || 'build'] ? opts.intent || 'build' : 'build';
  const system = [
    AGENT_SYSTEM,
    `\n\nIntent: ${intent}. ${INTENT_RULES[intent]}`,
    opts.planTool ? '' : '\n(The todo_write tool isn\'t available in this editor version; plan in your head instead.)',
    opts.projectMemory ? `\n\nProject memory from the user:\n${opts.projectMemory.slice(0, 6000)}` : '',
    opts.teamPolicies ? `\n\nTeam policies:\n${opts.teamPolicies}` : '',
    opts.rules ? `\n\n<project_rules>\n${opts.rules.slice(0, 12000)}\n</project_rules>` : '',
    opts.memories ? `\n\n<memories>\n${opts.memories.slice(0, 6000)}\n</memories>` : '',
    languageRule(opts.replyLanguage || 'english'),
  ].join('');
  const tail: any[] = [];
  const nudge = loopNudge(messages);
  if (nudge) tail.push({ role: 'system', content: nudge });
  if (opts.replyLanguage && opts.replyLanguage !== 'english') tail.push({ role: 'system', content: languageRule(opts.replyLanguage).trim() + ' Use it for every message you write to the user; tool arguments and code stay as they are.' });
  const tools = opts.planTool ? [...AGENT_TOOLS, PLAN_TOOL] : AGENT_TOOLS;
  const base = {
    model: process.env.AGENT_MODEL || 'deepseek-chat',
    messages: [{ role: 'system', content: system }, ...messages, ...tail],
    tools,
    tool_choice: 'auto',
  };

  let thinking = canThink(messages);
  let data: any;
  try {
    data = await deepseekChatRaw(thinking
      ? { ...base, thinking: { type: 'enabled' }, reasoning_effort: process.env.AGENT_EFFORT || 'high', max_tokens: 24000 }
      : { ...base, thinking: { type: 'disabled' }, temperature: opts.temperature ?? 0.1, max_tokens: 8000 });
  } catch (e: any) {
    // If the provider rejects thinking for this conversation, carry on without it rather than failing the request.
    if (!thinking || e?.response?.status !== 400) throw e;
    console.warn('[agent] thinking request rejected, continuing without it:', String(e?.response?.data?.error?.message || e?.message).slice(0, 300));
    thinking = false;
    const plain = { ...base, messages: base.messages.map((m: any) => { const { reasoning_content, ...rest } = m; return rest; }) };
    data = await deepseekChatRaw({ ...plain, thinking: { type: 'disabled' }, temperature: opts.temperature ?? 0.1, max_tokens: 8000 });
  }
  const choice = data?.choices?.[0];
  const msg = choice?.message || {};
  return {
    message: {
      role: 'assistant' as const,
      content: msg.content ?? null,
      tool_calls: Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : undefined,
      // Always send a reasoning field in thinking mode, even empty, so the next step can keep thinking on.
      ...(thinking ? { reasoning_content: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '' } : {}),
    },
    thinking,
    finishReason: choice?.finish_reason || null,
    usage: data?.usage || null,
  };
}
