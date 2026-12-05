/**
 * Answer cards: a Claude Code hook (claude-hook.js --replies) holds a permission
 * prompt or an AskUserQuestion open while the owner answers it from the office.
 *
 * Opt-in twice: only a server started with --allow-control registers the reply
 * route, and a hook only waits while a tokened office tab sent a presence
 * heartbeat in the last PRESENCE_MS. Every wait ends: an answer, "answer in the
 * terminal" (release), Claude Code closing the request (cancelled), or a timeout
 * shorter than the hook's own. No decision = the hook prints nothing and Claude
 * Code asks in the terminal as usual.
 *
 * Security: the office sees a redacted copy. "Allow" is accepted only when that
 * copy is exactly what will run (`exact`, enforced HERE, not only in the UI), and
 * never adds a rule (no updatedPermissions). Every outcome is audited.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type {
  ReplyOutcome,
  ReplyPending,
  ReplyQuestion,
  ReplyResolved,
} from '../../core/src/messages.js';
import { redact, redactDeep } from '../../core/src/redact.js';
import type { AgentStateStore } from './agentStateStore.js';
import { PIXEL_AGENTS_DIR } from './constants.js';

/** How long the server waits; each is below its hook's timeout (claudeHookEntries.ts). */
export const REPLY_WAIT_MS = { permission: 120_000, question: 285_000 } as const;
/** A hook only waits while a visible tokened tab sent replyPresence this recently. */
export const PRESENCE_MS = 45_000;
/** Reply route body cap (a tool input can be a whole file). */
export const MAX_REPLY_BODY = 1_000_000;
/** Server → browser types only privileged sockets of a control-allowed server get. */
export const CONTROL_BROADCAST_TYPES: ReadonlySet<string> = new Set([
  'replyPending',
  'replyResolved',
]);

const MAX_QUESTIONS = 10;
const MAX_TEXT = 4000;
/** "Allow" needs the whole input on screen: bigger than this is never exact. */
const MAX_EXACT_JSON = 20_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
/** The only characters an exact input may hold: tab, newline, printable ASCII, and
 *  letters, numbers, punctuation and symbols in any script (accents, CJK, emoji). Never
 *  format (Cf: bidi, zero-width, soft hyphen, tags), private-use, unassigned, combining
 *  marks (variation selectors, U+034F), other spaces (NBSP, U+2000-200A, line separators),
 *  controls (\r included), or the Hangul fillers, which are letters that draw nothing.
 *  Nothing is normalised: what runs is what is checked. */
const EXACT_TEXT = /^(?:[\t\n\x20-\x7E]|(?![\u115F\u1160\u3164\uFFA0])[\p{L}\p{N}\p{P}\p{S}])*$/u;
/** Padding that pushes content out of view: a long run of spaces, or a very long line. */
const PADDING = / {80,}|[^\n]{2001}/;
/** Tools whose PermissionRequest must not be answered with a bare allow (they need
 *  updatedInput; AskUserQuestion goes through PreToolUse instead). */
const SKIP_PERMISSION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

const AUDIT_FILE = 'replies-audit.jsonl';
/** Past this the audit file is rotated to `.1` (one old copy kept). */
const AUDIT_MAX_BYTES = 512 * 1024;

export interface ReplyAnswerInput {
  id?: unknown;
  behavior?: unknown;
  message?: unknown;
  answers?: unknown;
}

type Answer =
  | { kind: 'permission'; behavior: 'allow' | 'deny'; message?: string }
  | { kind: 'question'; answers: Array<{ picks: number[]; texts: string[] }> };

interface Pending {
  card: ReplyPending;
  finish: (answer: Answer | null, outcome: ReplyOutcome) => void;
}

/** Every string in a JSON value, keys included. */
function stringsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      stringsOf(v, out);
    }
  }
  return out;
}

/** Whether the redacted copy is exactly what runs: nothing redacted or cut, nothing
 *  invisible or deceptive, no padding hiding the rest. Exported for tests. */
export function isExactInput(raw: unknown): boolean {
  const json = JSON.stringify(raw ?? {});
  return (
    json.length <= MAX_EXACT_JSON &&
    JSON.stringify(redactDeep(raw ?? {})) === json &&
    stringsOf(raw ?? {}).every((t) => EXACT_TEXT.test(t) && !PADDING.test(t))
  );
}

/** AskUserQuestion's questions, or null when the input doesn't look like one. */
function questionsOf(input: unknown): ReplyQuestion[] | null {
  const qs = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(qs) || qs.length === 0 || qs.length > MAX_QUESTIONS) return null;
  const out: ReplyQuestion[] = [];
  for (const q of qs) {
    const o = (q ?? {}) as Record<string, unknown>;
    if (typeof o.question !== 'string' || !Array.isArray(o.options)) return null;
    out.push({
      question: o.question,
      ...(typeof o.header === 'string' ? { header: o.header } : {}),
      multiSelect: o.multiSelect === true,
      options: o.options
        .filter(
          (x): x is Record<string, unknown> =>
            !!x &&
            typeof x === 'object' &&
            typeof (x as Record<string, unknown>).label === 'string',
        )
        .map((x) => ({
          label: x.label as string,
          ...(typeof x.description === 'string' ? { description: x.description } : {}),
        })),
    });
  }
  return out;
}

const shownQuestion = (q: ReplyQuestion): ReplyQuestion => ({
  question: redact(q.question),
  ...(q.header !== undefined ? { header: redact(q.header) } : {}),
  multiSelect: q.multiSelect,
  options: q.options.map((o) => ({
    label: redact(o.label),
    ...(o.description !== undefined ? { description: redact(o.description) } : {}),
  })),
});

const cleanText = (raw: unknown): string | null =>
  typeof raw === 'string' && raw.trim() && raw.length <= MAX_TEXT ? raw.trim() : null;

export class Replies {
  private readonly pending = new Map<string, Pending>();
  private lastPresence = -Infinity;

  constructor(
    private readonly store: AgentStateStore,
    private readonly now: () => number = Date.now,
    private readonly auditPath = defaultAuditPath(),
  ) {}

  /** A visible tokened office tab is open (replyPresence). */
  presence(): void {
    this.lastPresence = this.now();
  }

  online(): boolean {
    return this.now() - this.lastPresence <= PRESENCE_MS;
  }

  /** What a (re)connecting control-allowed office is sent. */
  pendingMessages(): ReplyPending[] {
    return [...this.pending.values()].map((p) => p.card);
  }

  /**
   * One reply-route request: the raw hook payload. Resolves to the JSON Claude
   * Code reads from the hook's stdout, or null for "no decision" (HTTP 204).
   * `signal` aborts when the hook's request closes.
   */
  async handleHook(
    raw: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    if (!this.online() || typeof raw.session_id !== 'string') return null;
    const tool = typeof raw.tool_name === 'string' ? raw.tool_name : '';
    const input = raw.tool_input ?? {};
    const where = this.locate(raw.session_id, raw);
    if (!where) return null; // no office row to put the card under

    if (raw.hook_event_name === 'PreToolUse' && tool === 'AskUserQuestion') {
      const questions = questionsOf(input);
      // Answers are keyed by question text: duplicates can't be told apart, so terminal only.
      if (!questions || new Set(questions.map((q) => q.question)).size !== questions.length) {
        return null;
      }
      const shown = questions.map(shownQuestion);
      const answer = await this.waitFor(
        { ...where, kind: 'question', tool, exact: false, questions: shown },
        REPLY_WAIT_MS.question,
        signal,
      );
      if (answer?.kind !== 'question') return null;
      // Picked options come back by index (the office saw maybe-redacted labels): the agent
      // gets the real labels. Edited and "Other" text is the owner's own. Several answers are
      // joined with ", " (docs: "Multi-select answers join labels with commas").
      const answers = Object.fromEntries(
        questions.map((q, i) => {
          const a = answer.answers[i];
          return [q.question, [...a.picks.map((oi) => q.options[oi].label), ...a.texts].join(', ')];
        }),
      );
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: { ...(input as object), answers },
        },
      };
    }

    if (raw.hook_event_name === 'PermissionRequest' && tool && !SKIP_PERMISSION_TOOLS.has(tool)) {
      const answer = await this.waitFor(
        {
          ...where,
          kind: 'permission',
          tool: redact(tool),
          input: JSON.stringify(redactDeep(input), null, 2),
          // The tool name is part of what the owner approves.
          exact: isExactInput(input) && isExactInput(tool),
        },
        REPLY_WAIT_MS.permission,
        signal,
      );
      if (answer?.kind !== 'permission') return null;
      // Allow once only: never updatedPermissions (no rule behind the owner's back),
      // never updatedInput (what runs is what was shown).
      const decision =
        answer.behavior === 'allow'
          ? { behavior: 'allow' }
          : { behavior: 'deny', message: answer.message ?? 'Denied from the office.' };
      return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
    }
    return null;
  }

  /** The owner's answer (replyAnswer). False when the card is gone or the answer doesn't fit. */
  answer(msg: ReplyAnswerInput): boolean {
    if (typeof msg.id !== 'string' || !ID_PATTERN.test(msg.id)) return false;
    const p = this.pending.get(msg.id);
    if (!p) return false;
    const card = p.card;
    if (card.kind === 'permission') {
      if (msg.behavior === 'allow') {
        if (!card.exact) return false; // never approve what the owner couldn't see in full
        p.finish({ kind: 'permission', behavior: 'allow' }, 'delivered');
        return true;
      }
      if (msg.behavior !== 'deny') return false;
      if (msg.message !== undefined && msg.message !== '' && cleanText(msg.message) === null) {
        return false;
      }
      const message = cleanText(msg.message) ?? undefined;
      p.finish({ kind: 'permission', behavior: 'deny', message }, 'delivered');
      return true;
    }
    const questions = card.questions ?? [];
    const raw = msg.answers;
    if (!Array.isArray(raw) || raw.length !== questions.length) return false;
    const answers: Array<{ picks: number[]; texts: string[] }> = [];
    for (const [i, q] of questions.entries()) {
      const a = raw[i] as { picks?: unknown; texts?: unknown } | null;
      const picks = a?.picks ?? [];
      const texts = a?.texts ?? [];
      if (!Array.isArray(picks) || !Array.isArray(texts)) return false;
      const validPick = (x: unknown) =>
        Number.isInteger(x) && (x as number) >= 0 && (x as number) < q.options.length;
      if (!picks.every(validPick) || new Set(picks).size !== picks.length) return false;
      const total = picks.length + texts.length;
      if (total === 0 || total > q.options.length + 1) return false;
      if (!q.multiSelect && total !== 1) return false;
      const clean = texts.map(cleanText);
      if (clean.some((t) => t === null)) return false;
      answers.push({ picks: picks as number[], texts: clean as string[] });
    }
    p.finish({ kind: 'question', answers }, 'delivered');
    return true;
  }

  /** "Answer in the terminal": the hook returns no decision now. */
  release(id: unknown): boolean {
    const p = typeof id === 'string' ? this.pending.get(id) : undefined;
    if (!p) return false;
    p.finish(null, 'released');
    return true;
  }

  /** Server shutting down: hand every prompt back to its terminal. */
  dispose(): void {
    for (const p of [...this.pending.values()]) p.finish(null, 'cancelled');
  }

  /** The office agent (and sub-agent) a hook payload belongs to. */
  private locate(
    sessionId: string,
    raw: Record<string, unknown>,
  ): { agentId: number; parentToolId?: string } | null {
    for (const [agentId, agent] of this.store) {
      if (agent.sessionId !== sessionId) continue;
      // Inside a sub-agent the hook carries agent_id + agent_type: the spawn running that type.
      const type = typeof raw.agent_id === 'string' ? raw.agent_type : undefined;
      if (typeof type === 'string') {
        for (const [toolId, names] of agent.activeSubagentToolNames) {
          if ([...names.values()].includes(type)) return { agentId, parentToolId: toolId };
        }
      }
      return { agentId };
    }
    return null;
  }

  private waitFor(
    item: Omit<ReplyPending, 'type' | 'id' | 'expiresAt'>,
    ms: number,
    signal?: AbortSignal,
  ): Promise<Answer | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const card: ReplyPending = {
      type: 'replyPending',
      id: randomUUID(),
      ...item,
      expiresAt: this.now() + ms,
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(null, 'timed-out'), ms);
      timer.unref?.();
      const onAbort = () => finish(null, 'cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      const finish = (answer: Answer | null, outcome: ReplyOutcome) => {
        if (!this.pending.delete(card.id)) return; // already resolved
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(answer); // first: nothing below may keep an agent waiting
        const resolved: ReplyResolved = { type: 'replyResolved', id: card.id, outcome };
        this.store.broadcast({ ...resolved });
        this.audit(card, answer, outcome);
      };
      this.pending.set(card.id, { card, finish });
      this.store.broadcast({ ...card });
    });
  }

  /** One JSON line per outcome (appendAudit). */
  private audit(card: ReplyPending, answer: Answer | null, outcome: ReplyOutcome): void {
    const summary =
      card.kind === 'question'
        ? (card.questions ?? []).map((q) => q.question).join(' / ')
        : `${card.tool}: ${card.input ?? ''}`;
    const text = !answer
      ? undefined
      : answer.kind === 'question'
        ? JSON.stringify(answer.answers)
        : `${answer.behavior}${answer.message ? `: ${answer.message}` : ''}`;
    const by = {
      delivered: 'office',
      released: 'office',
      'timed-out': 'timeout',
      cancelled: 'claude',
    }[outcome];
    appendAudit(this.auditPath, {
      ts: new Date(this.now()).toISOString(),
      outcome,
      by,
      agentId: card.agentId,
      ...(card.parentToolId ? { parentToolId: card.parentToolId } : {}),
      kind: card.kind,
      summary: redact(summary).slice(0, 500),
      ...(text !== undefined ? { answer: redact(text).slice(0, 500) } : {}),
    });
  }
}

/** The replies audit file (answer cards and chat messages share it). */
export const defaultAuditPath = (): string => path.join(os.homedir(), PIXEL_AGENTS_DIR, AUDIT_FILE);

/** One JSON line, 0600, rotated past AUDIT_MAX_BYTES. Never throws. */
export function appendAudit(auditPath: string, record: Record<string, unknown>): void {
  const line = `${JSON.stringify(record)}\n`;
  try {
    fs.mkdirSync(path.dirname(auditPath), { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(auditPath).size > AUDIT_MAX_BYTES) {
        fs.renameSync(auditPath, `${auditPath}.1`);
      }
    } catch {
      /* no file yet */
    }
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(auditPath, flags, 0o600);
    try {
      fs.writeSync(fd, line);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    console.error(
      `[Pixel Agents] Could not write the replies audit log: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
