import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { resendAgentActivity } from '../src/agentActivityResend.js';
import { createAgentState } from '../src/agentState.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import { AGENT_NOTE_MAX_CHARS } from '../src/constants.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';
import { PixelAgentsServer } from '../src/server.js';
import { SubagentWatch } from '../src/subagentWatch.js';
import { processTranscriptLine, setHookProvider } from '../src/transcriptParser.js';
import type { AgentState } from '../src/types.js';
import { PRIVILEGED_BROADCAST_TYPES } from '../src/usageLimits.js';

const FAKE_TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'; // 36 chars after ghp_

const lead = (): AgentState =>
  createAgentState({
    id: 1,
    sessionId: 's',
    isExternal: true,
    projectDir: '/p',
    jsonlFile: '',
  }) as AgentState;

const textRecord = (text: string) => ({
  type: 'assistant',
  message: { content: [{ type: 'text', text }] },
});

describe('agentNote', () => {
  let store: AgentStateStore;
  let agent: AgentState;
  let notes: Record<string, unknown>[];
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const line = (record: unknown) =>
    processTranscriptLine(1, JSON.stringify(record), store, timers, timers);

  beforeEach(() => {
    setHookProvider(claudeProvider);
    store = new AgentStateStore();
    agent = lead();
    store.set(1, agent);
    notes = [];
    store.on('broadcast', (m) => {
      if (m.type === 'agentNote') notes.push(m);
    });
  });

  it("broadcasts a lead's text one line, capped, keeps it and resends it", () => {
    line(textRecord(`Let me   check\n\nthe tests. ${'x'.repeat(300)}`));
    expect(notes).toHaveLength(1);
    const text = notes[0].text as string;
    expect(text.startsWith('Let me check the tests. x')).toBe(true);
    expect(text).toHaveLength(AGENT_NOTE_MAX_CHARS);
    expect(agent.lastNote).toBe(text);

    const replay: Record<string, unknown>[] = [];
    resendAgentActivity((m) => replay.push(m), store);
    expect(replay.filter((m) => m.type === 'agentNote')).toEqual([
      { type: 'agentNote', id: 1, text },
    ]);
  });

  it('redacts a secret before the cut, even one the cap would split', () => {
    line(textRecord(`${'y'.repeat(120)} token ${FAKE_TOKEN} done`));
    const text = notes[0].text as string;
    expect(text).not.toContain('ghp_');
    expect(text).toContain('[redacted]');
  });

  it('sends nothing for an assistant record without text', () => {
    line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
    });
    line(textRecord('   \n '));
    expect(notes).toEqual([]);
  });

  it("broadcasts a sub-agent's note (agent_progress) under its spawning tool", () => {
    line({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'task1', name: 'Task', input: { description: 'd' } }],
      },
    });
    line({
      type: 'progress',
      parentToolUseID: 'task1',
      data: {
        type: 'agent_progress',
        message: {
          type: 'assistant',
          message: { content: [{ type: 'text', text: `Found it: ${FAKE_TOKEN}` }] },
        },
      },
    });
    expect(notes).toEqual([
      { type: 'agentNote', id: 1, parentToolId: 'task1', text: 'Found it: [redacted]' },
    ]);
    expect(agent.lastNote).toBeUndefined();
  });

  it('is a privileged-only broadcast type', () => {
    expect(PRIVILEGED_BROADCAST_TYPES.has('agentNote')).toBe(true);
  });
});

describe('agentNote from a watched sub-agent', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-note-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('re-emits on the lead, keyed by the spawning tool', () => {
    setHookProvider(claudeProvider);
    const file = path.join(dir, 'agent-abc.jsonl');
    fs.writeFileSync(file, JSON.stringify(textRecord('Reading the API docs')) + '\n');
    const main = new AgentStateStore();
    const l = lead();
    main.set(1, l);
    const sent: Record<string, unknown>[] = [];
    main.on('broadcast', (m) => {
      if (m.type === 'agentNote') sent.push(m);
    });
    const watch = new SubagentWatch(main);
    try {
      watch.watch(l, 1, { jsonlPath: file, toolUseId: 'toolu_spawn' });
      expect(sent).toEqual([
        { type: 'agentNote', id: 1, parentToolId: 'toolu_spawn', text: 'Reading the API docs' },
      ]);
      expect(l.lastNote).toBeUndefined();
    } finally {
      watch.dispose();
    }
  });
});

describe('agentNote over /ws: tokened offices only', () => {
  type Msg = Record<string, unknown> & { type: string };
  let server: PixelAgentsServer;
  const sockets: WebSocket[] = [];
  afterEach(() => {
    for (const ws of sockets) ws.terminate();
    sockets.length = 0;
    server.stop();
  });

  async function until(pred: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it('the owner gets the note on connect and live; a --public-view viewer never', async () => {
    const store = new AgentStateStore();
    const a = lead();
    a.lastNote = 'Checking the build';
    store.set(1, a);
    server = new PixelAgentsServer();
    const { port, token } = await server.start({ store, embedded: false, publicView: true });
    const connect = async (query: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      sockets.push(ws);
      const received: Msg[] = [];
      ws.on('message', (d: Buffer) => received.push(JSON.parse(d.toString()) as Msg));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.send(JSON.stringify({ type: 'webviewReady' }));
      await until(() => received.some((m) => m.type === 'officeAccess'), 'handshake');
      return received;
    };
    const viewer = await connect('');
    const owner = await connect(`?token=${encodeURIComponent(token)}`);
    await until(() => owner.some((m) => m.type === 'agentNote'), 'the resent note');
    store.broadcast({ type: 'agentNote', id: 1, text: 'Now the tests' });
    await until(() => owner.some((m) => m.text === 'Now the tests'), 'the live note');
    await new Promise((r) => setTimeout(r, 100));
    expect(viewer.some((m) => m.type === 'agentNote')).toBe(false);
  });
});
