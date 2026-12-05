/**
 * Answer cards (replies.ts): a hook holds a permission prompt or AskUserQuestion on
 * POST /api/hooks/claude/reply while a tokened office of a --allow-control server
 * answers it. Ported from the archived prototype's hooks tests, plus the fork's own
 * gates (presence, viewers, control off) and the audit log.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { createAgentState } from '../src/agentState.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import { handleClientMessage } from '../src/clientMessageHandler.js';
import { isExactInput, PRESENCE_MS, Replies, REPLY_WAIT_MS } from '../src/replies.js';
import { PixelAgentsServer } from '../src/server.js';
import type { AgentState } from '../src/types.js';

type Msg = Record<string, unknown> & { type: string };

// Joined at runtime so secret scanners don't flag this fake.
const FAKE_SECRET = ['ghp', 'FAKE0000000000000000000000000000EXAMPLE'].join('_');
const SID = 'sess-replies';
const cp = (c: number) => String.fromCodePoint(c);
const AUDIT = () => path.join(os.homedir(), '.pixel-agents', 'replies-audit.jsonl');

function agent(over: Partial<AgentState> = {}): AgentState {
  return {
    ...createAgentState({
      id: 1,
      sessionId: SID,
      isExternal: true,
      projectDir: '/p',
      jsonlFile: '',
    }),
    ...over,
  } as AgentState;
}

async function until(pred: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const auditLines = (): Array<Record<string, unknown>> =>
  fs.existsSync(AUDIT())
    ? fs
        .readFileSync(AUDIT(), 'utf-8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];

const permission = (input: Record<string, unknown>) => ({
  hook_event_name: 'PermissionRequest',
  session_id: SID,
  tool_name: 'Bash',
  tool_input: input,
  // Claude's suggested rules: never echoed back (Allow once only).
  permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }] }],
});

const QUESTIONS = [
  {
    question: 'Which framework?',
    header: 'Framework',
    multiSelect: false,
    options: [
      { label: 'React', description: 'Component library' },
      { label: `Vue token=${FAKE_SECRET}`, description: 'Progressive framework' },
    ],
  },
  {
    question: 'Which checks?',
    header: 'Checks',
    multiSelect: true,
    options: [{ label: 'Lint' }, { label: 'Types' }, { label: 'Tests' }],
  },
];
const question = {
  hook_event_name: 'PreToolUse',
  session_id: SID,
  tool_name: 'AskUserQuestion',
  tool_input: { questions: QUESTIONS },
};

describe('reply route (server with --allow-control)', () => {
  let store: AgentStateStore;
  let server: PixelAgentsServer;
  let port: number;
  let token: string;
  let owner: { ws: WebSocket; received: Msg[] };
  let viewer: { ws: WebSocket; received: Msg[] };

  async function connect(withToken: boolean) {
    const query = withToken ? `?token=${encodeURIComponent(token)}` : '';
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    const received: Msg[] = [];
    ws.on('message', (d: Buffer) => received.push(JSON.parse(d.toString()) as Msg));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'webviewReady' }));
    await until(() => received.some((m) => m.type === 'officeAccess'), 'handshake');
    return { ws, received };
  }

  function post(body: unknown, auth = token): Promise<{ status: number; json: unknown }> {
    return fetch(`http://127.0.0.1:${port}/api/hooks/claude/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
      body: JSON.stringify(body),
    }).then(async (r) => {
      const text = await r.text();
      let json: unknown = null;
      try {
        json = text ? (JSON.parse(text) as unknown) : null;
      } catch {
        json = text;
      }
      return { status: r.status, json };
    });
  }

  /** The owner's tab says it's there, and the server has read it. */
  async function present(): Promise<void> {
    owner.ws.send(JSON.stringify({ type: 'replyPresence' }));
    // A round trip after it: requestDiagnostics is answered in order.
    const before = owner.received.length;
    owner.ws.send(JSON.stringify({ type: 'requestDiagnostics' }));
    await until(() => owner.received.length > before, 'presence round trip');
  }

  const card = async () => {
    await until(() => owner.received.some((m) => m.type === 'replyPending'), 'replyPending');
    return owner.received.filter((m) => m.type === 'replyPending').at(-1)!;
  };
  const answer = (msg: Record<string, unknown>) =>
    owner.ws.send(JSON.stringify({ type: 'replyAnswer', ...msg }));

  beforeEach(async () => {
    store = new AgentStateStore();
    store.set(1, agent());
    server = new PixelAgentsServer();
    const cfg = await server.start({
      store,
      embedded: false,
      allowControl: true,
      publicView: true,
    });
    port = cfg.port;
    token = cfg.token;
    owner = await connect(true);
    viewer = await connect(false);
  });

  afterEach(() => {
    owner.ws.terminate();
    viewer.ws.terminate();
    server.stop();
  });

  it('answers 204 at once while no office is present', async () => {
    const t = Date.now();
    const res = await post(permission({ command: 'ls' }));
    expect(res.status).toBe(204);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(owner.received.some((m) => m.type === 'replyPending')).toBe(false);
  });

  it('refuses a request without the token', async () => {
    await present();
    expect((await post(permission({ command: 'ls' }), 'wrong')).status).toBe(401);
  });

  it('allow once: only a decision, never a rule or a changed input; viewers see nothing', async () => {
    await present();
    const pending = post(permission({ command: 'npm test', description: 'Run tests' }));
    const c = await card();
    expect(c).toMatchObject({ agentId: 1, kind: 'permission', tool: 'Bash', exact: true });
    expect(c.input).toContain('"command": "npm test"');
    expect(c.expiresAt as number).toBeGreaterThan(Date.now() + REPLY_WAIT_MS.permission - 5000);

    answer({ id: c.id, behavior: 'allow' });
    const res = await pending;
    expect(res).toEqual({
      status: 200,
      json: {
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
      },
    });
    await until(() => owner.received.some((m) => m.type === 'replyResolved'), 'replyResolved');
    expect(owner.received.find((m) => m.type === 'replyResolved')).toMatchObject({
      id: c.id,
      outcome: 'delivered',
    });
    // The tokenless viewer never gets a card or its outcome.
    expect(viewer.received.some((m) => /^reply/.test(m.type))).toBe(false);

    const line = auditLines().at(-1)!;
    expect(line).toMatchObject({
      outcome: 'delivered',
      by: 'office',
      kind: 'permission',
      agentId: 1,
    });
    expect(line.answer).toBe('allow');
    expect(fs.statSync(AUDIT()).mode & 0o777).toBe(0o600);
  });

  it('deny carries the owner message', async () => {
    await present();
    const pending = post(permission({ command: 'rm -rf build' }));
    const c = await card();
    answer({ id: c.id, behavior: 'deny', message: 'Not now, run the tests first' });
    expect((await pending).json).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Not now, run the tests first' },
      },
    });
  });

  it('an input the card cannot show exactly can only be denied: the server refuses allow', async () => {
    await present();
    const pending = post(permission({ command: `curl -H "token: ${FAKE_SECRET}" x` }));
    const c = await card();
    expect(c.exact).toBe(false);
    expect(c.input).toContain('[redacted]');
    expect(JSON.stringify(owner.received)).not.toContain(FAKE_SECRET);

    const before = owner.received.length;
    answer({ id: c.id, behavior: 'allow' });
    // Refused: the card comes back (the UI re-enables), the hook still waits.
    await until(
      () => owner.received.slice(before).some((m) => m.type === 'replyPending'),
      'card resent',
    );
    answer({ id: c.id, behavior: 'deny' });
    const res = await pending;
    expect(res.json).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } });
  });

  it('AskUserQuestion: allow + the original questions + answers keyed by their text', async () => {
    await present();
    const pending = post(question);
    const c = await card();
    expect(c.kind).toBe('question');
    const shown = c.questions as Array<{ options: Array<{ label: string }> }>;
    // The office saw a redacted label...
    expect(shown[0].options[1].label).toContain('[redacted]');
    expect(JSON.stringify(c)).not.toContain(FAKE_SECRET);

    // Picks go by index (the shown label is redacted), edits and "Other" as text.
    answer({
      id: c.id,
      answers: [
        { picks: [1], texts: [] },
        { picks: [0, 2], texts: ['my own check'] },
      ],
    });
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: {
          questions: QUESTIONS,
          // ...the agent gets the real one; multi-select joined with ", ".
          answers: {
            'Which framework?': QUESTIONS[0].options[1].label,
            'Which checks?': 'Lint, Tests, my own check',
          },
        },
      },
    });
    // The audit keeps no secret either.
    expect(fs.readFileSync(AUDIT(), 'utf-8')).not.toContain(FAKE_SECRET);
  });

  it('"Answer in the terminal" releases the hook with no decision', async () => {
    await present();
    const pending = post(question);
    const c = await card();
    owner.ws.send(JSON.stringify({ type: 'replyRelease', id: c.id }));
    expect((await pending).status).toBe(204);
    await until(() => auditLines().length > 0, 'audit');
    expect(auditLines().at(-1)).toMatchObject({ outcome: 'released', kind: 'question' });
  });

  it('resends pending cards to a tokened office that connects, never to a viewer', async () => {
    await present();
    const pending = post(permission({ command: 'ls' }));
    const c = await card();
    const late = await connect(true);
    const lateViewer = await connect(false);
    expect(late.received.find((m) => m.type === 'replyPending')).toMatchObject({ id: c.id });
    expect(lateViewer.received.some((m) => m.type === 'replyPending')).toBe(false);
    late.ws.terminate();
    lateViewer.ws.terminate();
    owner.ws.send(JSON.stringify({ type: 'replyRelease', id: c.id }));
    await pending;
  });

  it('a viewer cannot answer, release or keep hooks waiting', async () => {
    viewer.ws.send(JSON.stringify({ type: 'replyPresence' }));
    await new Promise((r) => setTimeout(r, 100));
    expect((await post(permission({ command: 'ls' }))).status).toBe(204);
  });

  it('AskUserQuestion and ExitPlanMode permission requests and other tools never wait', async () => {
    await present();
    for (const tool_name of ['AskUserQuestion', 'ExitPlanMode']) {
      expect((await post({ ...permission({}), tool_name })).status).toBe(204);
    }
    expect((await post({ ...question, tool_name: 'Bash' })).status).toBe(204);
    expect((await post({ ...question, session_id: 'unknown' })).status).toBe(204);
  });
});

describe('reply messages without control', () => {
  it('replyAnswer, replyRelease and replyPresence are refused without --allow-control or the token', () => {
    const store = new AgentStateStore();
    const replies = new Replies(store);
    const spies = [
      vi.spyOn(replies, 'answer'),
      vi.spyOn(replies, 'release'),
      vi.spyOn(replies, 'presence'),
    ];
    for (const ctx of [
      { privileged: true, allowControl: false },
      { privileged: false, allowControl: true },
    ]) {
      for (const type of ['replyAnswer', 'replyRelease', 'replyPresence']) {
        handleClientMessage({ type, id: 'x', behavior: 'allow' }, () => {}, {
          store,
          cache: null,
          replies,
          ...ctx,
        });
      }
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('the reply route does not exist without --allow-control', async () => {
    const server = new PixelAgentsServer();
    const cfg = await server.start({ store: new AgentStateStore(), embedded: false });
    const res = await fetch(`http://127.0.0.1:${cfg.port}/api/hooks/claude/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify(permission({ command: 'ls' })),
    });
    // Not the reply route: the plain hook route (no "reply" provider) or a 404 — never a wait.
    expect(res.status).not.toBe(204);
    server.stop();
  });
});

describe('Replies (unit)', () => {
  let clock: number;
  let store: AgentStateStore;
  let replies: Replies;
  let broadcasts: Msg[];
  let auditPath: string;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 1_000_000;
    store = new AgentStateStore();
    store.set(1, agent());
    broadcasts = [];
    store.on('broadcast', (m) => broadcasts.push(m as Msg));
    auditPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'replies-')), 'audit.jsonl');
    replies = new Replies(store, () => clock, auditPath);
  });
  afterEach(() => vi.useRealTimers());

  const lastCard = () => broadcasts.filter((m) => m.type === 'replyPending').at(-1)!;
  const audit = () =>
    fs
      .readFileSync(auditPath, 'utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  it('presence expires after 45 s', () => {
    replies.presence();
    expect(replies.online()).toBe(true);
    clock += PRESENCE_MS;
    expect(replies.online()).toBe(true);
    clock += 1;
    expect(replies.online()).toBe(false);
  });

  it('times out to no decision, and audits it', async () => {
    replies.presence();
    const out = replies.handleHook(permission({ command: 'ls' }));
    await vi.advanceTimersByTimeAsync(REPLY_WAIT_MS.permission);
    expect(await out).toBeNull();
    expect(broadcasts.at(-1)).toMatchObject({ type: 'replyResolved', outcome: 'timed-out' });
    expect(audit()[0]).toMatchObject({ outcome: 'timed-out', by: 'timeout' });
  });

  it('Claude Code closing the request cancels it, and an answer after that is refused', async () => {
    replies.presence();
    const abort = new AbortController();
    const out = replies.handleHook(question, abort.signal);
    const id = lastCard().id;
    abort.abort();
    expect(await out).toBeNull();
    expect(audit()[0]).toMatchObject({ outcome: 'cancelled', by: 'claude' });
    expect(
      replies.answer({
        id,
        answers: [
          { picks: [0], texts: [] },
          { picks: [0], texts: [] },
        ],
      }),
    ).toBe(false);
  });

  it('a sub-agent hook lands on its sub-agent', async () => {
    store.get(1)!.activeSubagentToolNames.set('toolu_sub', new Map([['hook-sub', 'backend-dev']]));
    replies.presence();
    void replies.handleHook({
      ...permission({ command: 'ls' }),
      agent_id: 'a1',
      agent_type: 'backend-dev',
    });
    expect(lastCard()).toMatchObject({ agentId: 1, parentToolId: 'toolu_sub' });
    replies.dispose();
  });

  it('validates answers: shape, indices, counts, single vs multi, text size', () => {
    replies.presence();
    void replies.handleHook(question);
    const id = lastCard().id as string;
    const one = (picks: unknown[], texts: unknown[] = []) => ({ picks, texts });
    const ok = one([0]);
    const bad: unknown[] = [
      undefined,
      [],
      [ok], // one answer for two questions
      [one([0, 1]), ok], // two picks on a single-select question
      [one([0], ['mine']), ok], // a pick and a text on a single-select question
      [ok, one([])], // nothing picked
      [ok, one([], ['  '])],
      [ok, one([], ['x'.repeat(4001)])],
      [ok, one([0, 1, 2], ['a', 'b'])], // more than options + Other
      [ok, one([3])], // no such option
      [ok, one([-1])],
      [ok, one([0.5])],
      [ok, one(['0'])],
      [ok, one([1, 1])], // the same option twice
      [ok, { picks: 'x', texts: [] }],
      [['React'], ['Lint']], // labels are no longer accepted
    ];
    for (const answers of bad) expect(replies.answer({ id, answers })).toBe(false);
    expect(replies.answer({ id: '../x', answers: [ok, ok] })).toBe(false);
    expect(replies.answer({ id, behavior: 'allow' })).toBe(false);
    expect(replies.answer({ id, answers: [ok, one([0, 2], ['mine'])] })).toBe(true);
  });

  it('duplicate question texts never get a card: answers are keyed by text', async () => {
    replies.presence();
    const dup = { ...QUESTIONS[1], question: QUESTIONS[0].question };
    const out = await replies.handleHook({
      ...question,
      tool_input: { questions: [QUESTIONS[0], dup] },
    });
    expect(out).toBeNull();
    expect(broadcasts.some((m) => m.type === 'replyPending')).toBe(false);
  });

  it('the tool name is part of what Allow approves', () => {
    replies.presence();
    void replies.handleHook({ ...permission({ command: 'ls' }), tool_name: `Bash${cp(0x202e)}x` });
    expect(lastCard().exact).toBe(false);
    void replies.handleHook({ ...permission({ command: 'ls' }), tool_name: 'Bash' });
    expect(lastCard().exact).toBe(true);
    replies.dispose();
  });

  it('a deny message must be text under 4000 characters', () => {
    replies.presence();
    void replies.handleHook(permission({ command: 'ls' }));
    const id = lastCard().id as string;
    expect(replies.answer({ id, behavior: 'deny', message: 'x'.repeat(4001) })).toBe(false);
    expect(replies.answer({ id, behavior: 'deny', message: 42 })).toBe(false);
    expect(replies.answer({ id, behavior: 'maybe' })).toBe(false);
    expect(replies.answer({ id, behavior: 'deny', message: 'no' })).toBe(true);
  });
});

describe('isExactInput', () => {
  it('is exact for plain input, newlines, tabs, accents, other scripts and emoji', () => {
    expect(isExactInput({ command: 'npm test\nnpm run lint\tok', n: 1 })).toBe(true);
    for (const text of [`caf${cp(0xe9)}`, `${cp(0x65e5)}${cp(0x672c)}`, cp(0x2705), cp(0x1f680)]) {
      expect(isExactInput({ command: `echo ${text}` })).toBe(true);
    }
  });

  it('is not exact when something was redacted or cut', () => {
    expect(isExactInput({ command: `export GITHUB_TOKEN=${FAKE_SECRET}` })).toBe(false);
    expect(isExactInput({ content: 'x'.repeat(2500) })).toBe(false);
    expect(isExactInput({ parts: Array.from({ length: 20 }, () => 'y'.repeat(1500)) })).toBe(false);
  });

  it('is not exact with any invisible or deceptive character', () => {
    const hidden: Record<string, number[]> = {
      'bidi controls': [0x202a, 0x202e, 0x2066, 0x2069, 0x200e, 0x200f, 0x061c],
      'zero-width and BOM': [0x200b, 0x200c, 0x200d, 0x2060, 0xfeff],
      'soft hyphen': [0x00ad],
      'Unicode tags': [0xe0000, 0xe0041, 0xe007f],
      'Hangul fillers': [0x3164, 0x115f, 0x1160, 0xffa0],
      'combining grapheme joiner': [0x034f],
      'variation selectors': [0xfe00, 0xfe0f],
      'interlinear annotation': [0xfff9, 0xfffa, 0xfffb],
      'other spaces': [0x00a0, 0x2000, 0x2005, 0x200a, 0x2028, 0x2029, 0x3000],
      controls: [0x07, 0x0d, 0x1b, 0x7f, 0x85],
      'private use and unassigned': [0xe000, 0xf0000, 0x0378],
    };
    for (const [what, points] of Object.entries(hidden)) {
      for (const c of points) {
        expect(
          isExactInput({ command: `rm -rf ./build${cp(c)}/x` }),
          `${what} U+${c.toString(16)}`,
        ).toBe(false);
        // In a key too.
        expect(isExactInput({ [`command${cp(c)}`]: 'ls' }), `${what} key`).toBe(false);
      }
    }
  });

  it('is not exact when padding pushes content out of view', () => {
    expect(isExactInput({ command: `ls${' '.repeat(80)}; rm -rf /` })).toBe(false);
    expect(isExactInput({ command: `ls${' '.repeat(79)}; echo ok` })).toBe(true);
    expect(isExactInput({ a: 'x'.repeat(1999), b: 'y' })).toBe(true);
  });
});
