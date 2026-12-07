import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentStateStore } from '../src/agentStateStore.js';
import { CURSOR_HARD_END_MS, CURSOR_IDLE_END_MS, CursorSessions } from '../src/cursorSessions.js';
import {
  areCursorHooksInstalled,
  installCursorHooks,
  isOurCursorCommand,
  uninstallCursorHooks,
} from '../src/providers/hook/cursor/cursorHooksFile.js';
import { pickCursorFields } from '../src/providers/hook/cursor/cursorPayload.js';

describe('pickCursorFields', () => {
  it('keeps what names the step and drops email, prompts, messages and output', () => {
    const out = pickCursorFields({
      hook_event_name: 'preToolUse',
      conversation_id: 'c1',
      session_id: 'c1',
      user_email: 'someone@example.com',
      workspace_roots: ['/work/app', '/work/other'],
      prompt: 'secret plans',
      agent_message: 'thinking out loud',
      tool_name: 'Shell',
      tool_use_id: 't1',
      tool_input: { command: 'npm test', content: 'whole file', old_string: 'x' },
      tool_output: 'lots of output',
      error_message: 'first line\nsecond line',
    });
    expect(out).toEqual({
      hook_event_name: 'preToolUse',
      conversation_id: 'c1',
      session_id: 'c1',
      workspace_root: '/work/app',
      tool_name: 'Shell',
      tool_use_id: 't1',
      tool_input: { command: 'npm test' },
    });
  });
});

describe('~/.cursor/hooks.json', () => {
  let dir: string;
  let file: string;
  const owners = {
    version: 1,
    hooks: { sessionStart: [{ command: 'node "/home/me/mine.js"', timeout: 5 }] },
  };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-hooks-'));
    file = path.join(dir, 'hooks.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("adds ours next to the owner's, once, and removes only ours", () => {
    fs.writeFileSync(file, JSON.stringify(owners));
    installCursorHooks(file);
    installCursorHooks(file);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(data.hooks.sessionStart).toHaveLength(2);
    expect(data.hooks.sessionStart[0]).toEqual(owners.hooks.sessionStart[0]);
    expect(data.hooks.preToolUse).toHaveLength(1);
    expect(areCursorHooksInstalled(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(`${file}.pixel-agents.backup`, 'utf8'))).toEqual(owners);

    uninstallCursorHooks(file);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(owners);
    expect(areCursorHooksInstalled(file)).toBe(false);
  });

  it('refuses shapes it did not author and changes nothing', () => {
    for (const bad of ['not json', '[]', '{"version":2,"hooks":{}}', '{"hooks":{"stop":{}}}']) {
      fs.writeFileSync(file, bad);
      expect(() => installCursorHooks(file)).toThrow(/nothing was changed/);
      expect(fs.readFileSync(file, 'utf8')).toBe(bad);
    }
  });

  it('keeps a write Cursor made while we were writing, and retries', () => {
    fs.writeFileSync(file, JSON.stringify(owners));
    let raced = false;
    const theirs = { ...owners, hooks: { ...owners.hooks, stop: [{ command: 'theirs' }] } };
    installCursorHooks(file, () => {
      // Cursor writes once, between our read and our rename.
      if (!raced) fs.writeFileSync(file, JSON.stringify(theirs));
      raced = true;
    });
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(data.hooks.stop[0]).toEqual({ command: 'theirs' });
    expect(areCursorHooksInstalled(file)).toBe(true);
  });

  it("doesn't rewrite the owner's file when our entries are already there", () => {
    fs.writeFileSync(file, JSON.stringify(owners));
    installCursorHooks(file);
    const once = fs.statSync(file).mtimeMs;
    const text = fs.readFileSync(file, 'utf8');
    installCursorHooks(file, () => {
      throw new Error('must not write');
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(text);
    expect(fs.statSync(file).mtimeMs).toBe(once);
  });

  it('only our script, anchored at the end of the path, is ours', () => {
    expect(isOurCursorCommand('node "/Users/me/.pixel-agents/hooks/cursor-hook.js"')).toBe(true);
    expect(isOurCursorCommand('node /Users/me/.pixel-agents/hooks/cursor-hook.js.backup')).toBe(
      false,
    );
    expect(isOurCursorCommand('node /tmp/cursor-hook.js')).toBe(false);
  });
});

describe('CursorSessions', () => {
  const root = '/work/app';
  let store: AgentStateStore;
  let sent: Array<Record<string, unknown>>;
  let removed: number[];
  let sessions: CursorSessions;
  const watchAll = { current: false };
  beforeEach(() => {
    store = new AgentStateStore();
    sent = [];
    removed = [];
    store.on('broadcast', (m: Record<string, unknown>) => sent.push(m));
    sessions = new CursorSessions(
      store,
      {
        removeAgent: (id: number) => {
          removed.push(id);
          store.delete(id);
        },
        watchAllSessions: watchAll,
      } as never,
      root,
    );
  });
  afterEach(() => sessions.dispose());

  const ev = (e: Record<string, unknown>) =>
    sessions.handle({ conversation_id: 'lead', workspace_root: root, ...e });
  const types = () => sent.map((m) => m.type);

  it('shows a chat in this folder as a Cursor agent, with its steps, until it ends', () => {
    ev({ hook_event_name: 'sessionStart' });
    const [agent] = [...store.values()];
    expect(agent.agentName).toBe('Cursor');
    expect(agent.hooksOnly).toBe(true);
    ev({
      hook_event_name: 'preToolUse',
      tool_name: 'Shell',
      tool_use_id: 't1',
      tool_input: { command: 'TOKEN=FAKEvalue npm t' },
    });
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'agentToolStart',
        toolId: 't1',
        toolName: 'Bash',
        status: 'Running: TOKEN=[redacted] npm t',
      }),
    );
    ev({ hook_event_name: 'postToolUse', tool_use_id: 't1' });
    expect(types()).toContain('agentToolDone');
    ev({ hook_event_name: 'sessionEnd' });
    expect(removed).toEqual([agent.id]);
  });

  it('ignores other folders unless Watch All Sessions is on', () => {
    sessions.handle({
      conversation_id: 'x',
      workspace_root: '/elsewhere',
      hook_event_name: 'sessionStart',
    });
    expect([...store.values()]).toHaveLength(0);
    watchAll.current = true;
    sessions.handle({
      conversation_id: 'x',
      workspace_root: '/elsewhere',
      hook_event_name: 'sessionStart',
    });
    expect([...store.values()]).toHaveLength(1);
    watchAll.current = false;
  });

  it("puts a sub-agent's steps under its Subagent step, then clears it", () => {
    ev({ hook_event_name: 'sessionStart' });
    ev({
      hook_event_name: 'preToolUse',
      tool_name: 'Subagent',
      tool_use_id: 'spawn',
      tool_input: { description: 'Count files' },
    });
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'agentToolStart',
        toolName: 'Task',
        status: 'Subtask: Count files',
      }),
    );
    // First step: no transcript path yet, matched to the one open spawn in this folder.
    sessions.handle({
      conversation_id: 'sub',
      workspace_root: root,
      hook_event_name: 'preToolUse',
      tool_name: 'Grep',
      tool_use_id: 's1',
      tool_input: { path: '/work/app' },
    });
    sessions.handle({
      conversation_id: 'sub',
      workspace_root: root,
      hook_event_name: 'postToolUse',
      tool_use_id: 's1',
      transcript_path: '/h/.cursor/projects/p/agent-transcripts/lead/subagents/sub.jsonl',
    });
    expect(sent).toContainEqual(
      expect.objectContaining({ type: 'subagentToolStart', parentToolId: 'spawn', toolId: 's1' }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({ type: 'subagentToolDone', parentToolId: 'spawn', toolId: 's1' }),
    );
    expect([...store.values()]).toHaveLength(1); // the sub-agent is no agent of its own
    ev({ hook_event_name: 'postToolUse', tool_use_id: 'spawn' });
    expect(sent).toContainEqual({ type: 'subagentClear', id: 1, parentToolId: 'spawn' });
  });

  it('ends a chat that went quiet (an editor chat may never send its end), not a long build', () => {
    const endIdle = () =>
      (sessions as unknown as { endIdle(now: number): void }).endIdle(
        Date.now() + CURSOR_IDLE_END_MS + 1,
      );
    ev({ hook_event_name: 'sessionStart' });
    ev({
      hook_event_name: 'preToolUse',
      tool_name: 'Shell',
      tool_use_id: 'build',
      tool_input: { command: 'make' },
    });
    endIdle();
    expect(removed).toHaveLength(0);
    ev({ hook_event_name: 'postToolUse', tool_use_id: 'build' });
    endIdle();
    expect(removed).toHaveLength(1);
  });

  it('a chat killed mid-step still leaves after the hard limit', () => {
    ev({ hook_event_name: 'sessionStart' });
    ev({ hook_event_name: 'preToolUse', tool_name: 'Shell', tool_use_id: 'x', tool_input: {} });
    (sessions as unknown as { endIdle(now: number): void }).endIdle(
      Date.now() + CURSOR_HARD_END_MS + 1,
    );
    expect(removed).toHaveLength(1);
  });

  it("a finished sub-agent's late end event doesn't take another spawn", () => {
    ev({ hook_event_name: 'sessionStart' });
    ev({ hook_event_name: 'preToolUse', tool_name: 'Subagent', tool_use_id: 'b', tool_input: {} });
    sessions.handle({
      conversation_id: 'old-sub',
      workspace_root: root,
      hook_event_name: 'sessionEnd',
      transcript_path: '/h/agent-transcripts/lead/subagents/old-sub.jsonl',
    });
    sessions.handle({
      conversation_id: 'new-sub',
      workspace_root: root,
      hook_event_name: 'preToolUse',
      tool_name: 'Read',
      tool_use_id: 'r',
      tool_input: {},
    });
    expect(sent).toContainEqual(
      expect.objectContaining({ type: 'subagentToolStart', parentToolId: 'b', toolId: 'r' }),
    );
  });

  it('a project reached through a symlink is the same project', () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-real-'));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    const s2 = new CursorSessions(
      store,
      { removeAgent: () => {}, watchAllSessions: { current: false } } as never,
      real,
    );
    try {
      s2.handle({ conversation_id: 'l', workspace_root: link, hook_event_name: 'sessionStart' });
      expect([...store.values()]).toHaveLength(1);
    } finally {
      s2.dispose();
      fs.rmSync(link);
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  it('a chat closed in the office stays closed', () => {
    ev({ hook_event_name: 'sessionStart' });
    store.delete([...store.values()][0].id);
    ev({ hook_event_name: 'preToolUse', tool_name: 'Read', tool_use_id: 'r', tool_input: {} });
    ev({
      hook_event_name: 'postToolUse',
      tool_use_id: 'r',
      transcript_path: '/h/agent-transcripts/lead/lead.jsonl',
    });
    expect([...store.values()]).toHaveLength(0);
  });

  it('two sub-agents started together each get their spawn, first step included', () => {
    ev({ hook_event_name: 'sessionStart' });
    for (const id of ['a', 'b'])
      ev({
        hook_event_name: 'preToolUse',
        tool_name: 'Subagent',
        tool_use_id: id,
        tool_input: { description: id },
      });
    for (const [sub, tool] of [
      ['s1', 't1'],
      ['s2', 't2'],
    ])
      sessions.handle({
        conversation_id: sub,
        workspace_root: root,
        hook_event_name: 'preToolUse',
        tool_name: 'Read',
        tool_use_id: tool,
        tool_input: {},
      });
    expect(sent.filter((m) => m.type === 'subagentToolStart').map((m) => m.parentToolId)).toEqual([
      'a',
      'b',
    ]);
  });
});
