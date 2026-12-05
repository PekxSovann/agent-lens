import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resendAgentActivity } from '../src/agentActivityResend.js';
import { createAgentState } from '../src/agentState.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import { SubagentWatch } from '../src/subagentWatch.js';
import {
  addRecordTokens,
  resetTokens,
  seedTokens,
  TOKENS_THROTTLE_MS,
  updateTokens,
  usageOf,
} from '../src/tokenUsage.js';
import type { AgentState } from '../src/types.js';

/** An assistant record as Claude Code writes it (one per content block, same requestId). */
function assistant(
  requestId: string | undefined,
  usage: Record<string, unknown>,
  model = 'claude-opus-5-5',
  messageId = `msg_${requestId}`,
): Record<string, unknown> {
  return {
    type: 'assistant',
    ...(requestId ? { requestId } : {}),
    message: { id: messageId, model, role: 'assistant', content: [], usage },
  };
}

const USAGE = {
  input_tokens: 3,
  output_tokens: 120,
  cache_read_input_tokens: 40_000,
  cache_creation_input_tokens: 1_500,
  cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 1_000 },
};

const agent = (over: Partial<AgentState> = {}): AgentState =>
  ({
    ...createAgentState({
      id: 1,
      sessionId: 's',
      isExternal: true,
      projectDir: '/p',
      jsonlFile: '',
    }),
    ...over,
  }) as AgentState;

function storeWith(a: AgentState): { store: AgentStateStore; sent: Record<string, unknown>[] } {
  const store = new AgentStateStore();
  store.set(1, a);
  const sent: Record<string, unknown>[] = [];
  store.on('broadcast', (m) => {
    if (m.type === 'agentTokens') sent.push(m);
  });
  return { store, sent };
}

describe('usageOf', () => {
  it('maps the four counters; cache write is the 5m and 1h creation together', () => {
    expect(usageOf(assistant('req_1', USAGE))).toEqual({
      key: 'req_1',
      tokens: { input: 3, output: 120, cacheRead: 40_000, cacheWrite: 1_500 },
    });
  });
  it('falls back to message.id without a requestId', () => {
    expect(usageOf(assistant(undefined, USAGE, 'claude-opus-5-5', 'msg_x'))?.key).toBe('msg_x');
  });
  it('skips synthetic records, non-assistant records and records without usage', () => {
    expect(usageOf(assistant('req_s', USAGE, '<synthetic>'))).toBeNull();
    expect(usageOf({ type: 'user', message: { usage: USAGE } })).toBeNull();
    expect(usageOf({ type: 'assistant', requestId: 'r', message: {} })).toBeNull();
    expect(usageOf(null)).toBeNull();
  });
  it('treats missing or bad numbers as 0', () => {
    expect(usageOf(assistant('r', { output_tokens: 5, input_tokens: 'x' }))?.tokens).toEqual({
      input: 0,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });
});

describe('addRecordTokens', () => {
  it('sums requests and counts a request logged several times once', () => {
    const a = agent();
    expect(addRecordTokens(a, assistant('req_1', USAGE))).toBe(true);
    expect(addRecordTokens(a, assistant('req_1', USAGE))).toBe(false);
    expect(addRecordTokens(a, assistant('req_2', USAGE))).toBe(true);
    expect(addRecordTokens(a, assistant('req_3', USAGE, '<synthetic>'))).toBe(false);
    expect(a.tokens).toEqual({ input: 6, output: 240, cacheRead: 80_000, cacheWrite: 3_000 });
  });
});

describe('updateTokens throttle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends at once, then at most once per window with the newest total', () => {
    const a = agent();
    const { store, sent } = storeWith(a);
    updateTokens(1, a, store, assistant('r1', USAGE));
    expect(sent).toHaveLength(1);
    for (let i = 2; i <= 10; i++) updateTokens(1, a, store, assistant(`r${i}`, USAGE));
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(TOKENS_THROTTLE_MS);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({
      type: 'agentTokens',
      id: 1,
      tokens: { input: 30, output: 1_200, cacheRead: 400_000, cacheWrite: 15_000 },
    });
    vi.advanceTimersByTime(TOKENS_THROTTLE_MS * 3);
    expect(sent).toHaveLength(2);
  });

  it('a duplicate record sends nothing', () => {
    const a = agent();
    const { store, sent } = storeWith(a);
    updateTokens(1, a, store, assistant('r1', USAGE));
    vi.advanceTimersByTime(TOKENS_THROTTLE_MS * 2);
    updateTokens(1, a, store, assistant('r1', USAGE));
    vi.advanceTimersByTime(TOKENS_THROTTLE_MS * 2);
    expect(sent).toHaveLength(1);
  });
});

describe('transcript files', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokens-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (name: string, records: unknown[]): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return file;
  };

  it('seeds an agent adopted mid-session from what was written before', async () => {
    const file = write('s.jsonl', [
      { type: 'user', message: { content: 'hi' } },
      assistant('r1', USAGE),
      assistant('r1', USAGE),
      assistant('r2', USAGE),
    ]);
    const a = agent({ jsonlFile: file, fileOffset: fs.statSync(file).size });
    const { store, sent } = storeWith(a);
    await seedTokens(1, store);
    expect(a.tokens?.output).toBe(240);
    expect(sent).toHaveLength(1);
    // The stream re-reading an already counted request adds nothing.
    expect(addRecordTokens(a, assistant('r2', USAGE))).toBe(false);
    // Read once per file.
    a.tokens = undefined;
    await seedTokens(1, store);
    expect(a.tokens).toBeUndefined();
  });

  /** ~3.5 MB: big padded records so the seed spans several 1 MB chunks. */
  const bigFile = (name: string, count: number): string =>
    write(
      name,
      Array.from({ length: count }, (_, i) => ({
        ...assistant(`big${i}`, USAGE),
        pad: 'x'.repeat(50_000),
      })),
    );

  it('reads a multi-chunk file async, giving the event loop turns between chunks', async () => {
    const file = bigFile('big.jsonl', 70);
    const a = agent({ jsonlFile: file, fileOffset: fs.statSync(file).size });
    const { store } = storeWith(a);
    let turns = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      turns++;
      setImmediate(tick);
    };
    setImmediate(tick);
    const seeding = seedTokens(1, store);
    expect(a.tokens).toBeUndefined(); // nothing counted synchronously
    await seeding;
    done = true;
    expect(turns).toBeGreaterThanOrEqual(3);
    expect(a.tokens).toEqual({
      input: 3 * 70,
      output: 120 * 70,
      cacheRead: 40_000 * 70,
      cacheWrite: 1_500 * 70,
    });
  });

  it('stops seeding when the agent moves to another file or is removed', async () => {
    const file = bigFile('old.jsonl', 70);
    const a = agent({ jsonlFile: file, fileOffset: fs.statSync(file).size });
    const { store } = storeWith(a);
    const seeding = seedTokens(1, store);
    a.jsonlFile = path.join(dir, 'new.jsonl');
    await seeding;
    expect(a.tokens).toBeUndefined();

    const b = agent({ jsonlFile: file, fileOffset: fs.statSync(file).size });
    const other = storeWith(b);
    const seedingB = seedTokens(1, other.store);
    other.store.delete(1);
    await seedingB;
    expect(b.tokens).toBeUndefined();
  });

  it('a resumed session starts over and counts its own file', async () => {
    const oldFile = write('a.jsonl', [assistant('o1', USAGE), assistant('o2', USAGE)]);
    const a = agent({ jsonlFile: oldFile, fileOffset: fs.statSync(oldFile).size });
    a.subagentTokens = new Map([
      ['toolu_old', { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }],
    ]);
    const { store, sent } = storeWith(a);
    await seedTokens(1, store);
    expect(a.tokens?.output).toBe(240);

    // What fileWatcher's file switch does: reset, then startFileWatching seeds the new file.
    const resumed = write('b.jsonl', [assistant('o1', USAGE)]);
    resetTokens(1, a, store);
    expect(a.tokens).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(a.subagentTokens).toBeUndefined();
    a.jsonlFile = resumed;
    a.fileOffset = fs.statSync(resumed).size;
    await seedTokens(1, store);
    // o1 is counted again: it is this file's history now.
    expect(a.tokens?.output).toBe(120);
    await new Promise((r) => setTimeout(r, TOKENS_THROTTLE_MS + 50));
    expect(sent.at(-1)).toMatchObject({ tokens: { output: 120 } });
  });

  it('removing an agent cancels its pending throttled send', () => {
    vi.useFakeTimers();
    try {
      const a = agent();
      const { store, sent } = storeWith(a);
      updateTokens(1, a, store, assistant('r1', USAGE));
      updateTokens(1, a, store, assistant('r2', USAGE));
      expect(vi.getTimerCount()).toBe(1);
      store.delete(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts a sub-agent's tokens on its lead, keyed by the spawning tool, and resends them", () => {
    const file = write('agent-abc.jsonl', [
      assistant('s1', USAGE, 'claude-haiku-5-5'),
      assistant('s1', USAGE, 'claude-haiku-5-5'),
    ]);
    const main = new AgentStateStore();
    const lead = agent();
    main.set(1, lead);
    const sent: Record<string, unknown>[] = [];
    main.on('broadcast', (m) => {
      if (m.type === 'agentTokens') sent.push(m);
    });
    const watch = new SubagentWatch(main);
    try {
      watch.watch(lead, 1, { jsonlPath: file, toolUseId: 'toolu_spawn' });
      const expected = { input: 3, output: 120, cacheRead: 40_000, cacheWrite: 1_500 };
      expect(sent).toEqual([
        { type: 'agentTokens', id: 1, parentToolId: 'toolu_spawn', tokens: expected },
      ]);
      expect(lead.tokens).toBeUndefined();
      expect(lead.subagentTokens?.get('toolu_spawn')).toEqual(expected);

      const replay: Record<string, unknown>[] = [];
      resendAgentActivity((m) => replay.push(m), main);
      expect(replay.filter((m) => m.type === 'agentTokens')).toEqual([
        { type: 'agentTokens', id: 1, parentToolId: 'toolu_spawn', tokens: expected },
      ]);
    } finally {
      watch.dispose();
    }
  });

  it("flushes a sub-agent's throttled total when its watch stops", () => {
    vi.useFakeTimers();
    try {
      const file = write('agent-def.jsonl', [assistant('a1', USAGE)]);
      const main = new AgentStateStore();
      const lead = agent();
      main.set(1, lead);
      const watch = new SubagentWatch(main);
      watch.watch(lead, 1, { jsonlPath: file, toolUseId: 'toolu_x' });
      fs.appendFileSync(file, JSON.stringify(assistant('a2', USAGE)) + '\n');
      vi.advanceTimersByTime(600); // one poll reads a2; the send waits on the throttle
      watch.removeBySpawn(1, 'toolu_x');
      expect(lead.subagentTokens?.get('toolu_x')?.output).toBe(240);
    } finally {
      vi.useRealTimers();
    }
  });
});
