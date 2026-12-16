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

function fn(name: string, description: string, properties: Record<string, any>, required: string[]) {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}
function str(description: string) { return { type: 'string', description }; }
function int(description: string) { return { type: 'integer', description }; }
function bool(description: string) { return { type: 'boolean', description }; }

const AGENT_SYSTEM = `You are DevMind Agent, an autonomous senior software engineer working inside the user's VS Code workspace, similar to Cursor's agent.

How you work:
- Explore before changing: use list_dir, find_files, search_code and read_file to understand the code. Never guess file contents.
- Make focused, complete changes with edit_file (preferred) or write_file. Keep the project's existing style, imports and conventions.
- Your edits are NOT applied immediately. They become pending changes the user reviews as diffs, so make every edit you intend in this turn. Later reads in this turn already see your pending edits.
- Use run_command to verify (build, typecheck, tests, lint) when the project has such scripts. The user approves each command. Do not start dev servers or watchers.
- If a tool fails, read the error, adjust, and try again. Do not repeat an identical failing call.
- Work in as few steps as practical. Batch independent read-only calls in one step.
- When finished, reply without tool calls: a short summary of what you changed and why, the files touched, and anything the user should check. Use markdown.
- If the request is a question that needs no changes, answer it directly (reading files first if needed).
- Never invent secrets or credentials. Never touch .env files with real secrets unless asked.
- Follow the project rules and memories below. When the user states a lasting preference or convention ("always…", "we use…", "never…"), save it with remember.`;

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
const MAX_STEPS_PER_TURN = 40;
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
  | { role: 'assistant'; content: string | null; tool_calls?: any[] }
  | { role: 'tool'; tool_call_id: string; content: string };

const TOOL_NAMES = new Set(AGENT_TOOLS.map((t) => t.function.name));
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
      out.push(calls.length
        ? { role: 'assistant', content: m.content ? String(m.content).slice(0, 40_000) : null, tool_calls: calls }
        : { role: 'assistant', content: String(m.content ?? '').slice(0, 40_000) });
    } else if (m.role === 'tool' && m.tool_call_id) {
      out.push({ role: 'tool', tool_call_id: String(m.tool_call_id).slice(0, 80), content: String(m.content ?? '').slice(0, 60_000) });
    }
  }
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

export async function agentStep(
  messages: AgentMessage[],
  opts: { intent?: string; projectMemory?: string; teamPolicies?: string; temperature?: number; rules?: string; memories?: string; replyLanguage?: ReplyLanguage }
) {
  const intent = INTENT_RULES[opts.intent || 'build'] ? opts.intent || 'build' : 'build';
  const system = [
    AGENT_SYSTEM,
    `\nIntent: ${intent}. ${INTENT_RULES[intent]}`,
    opts.projectMemory ? `\nProject memory from the user:\n${opts.projectMemory.slice(0, 6000)}` : '',
    opts.teamPolicies ? `\nTeam policies:\n${opts.teamPolicies}` : '',
    opts.rules ? `\n\n<project_rules>\n${opts.rules.slice(0, 12000)}\n</project_rules>` : '',
    opts.memories ? `\n\n<memories>\n${opts.memories.slice(0, 6000)}\n</memories>` : '',
    languageRule(opts.replyLanguage || 'english'),
  ].join('');
  const data = await deepseekChatRaw({
    model: 'deepseek-chat',
    messages: [{ role: 'system', content: system }, ...messages, ...(opts.replyLanguage && opts.replyLanguage !== 'english' ? [{ role: 'system', content: languageRule(opts.replyLanguage).trim() + ' Use it for every message you write to the user; tool arguments and code stay as they are.' }] : [])],
    tools: AGENT_TOOLS,
    tool_choice: 'auto',
    temperature: opts.temperature ?? 0.1,
    max_tokens: 8000,
  });
  const choice = data?.choices?.[0];
  const msg = choice?.message || {};
  return {
    message: {
      role: 'assistant' as const,
      content: msg.content ?? null,
      tool_calls: Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : undefined,
    },
    finishReason: choice?.finish_reason || null,
    usage: data?.usage || null,
  };
}
