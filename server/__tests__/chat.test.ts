/**
 * Chat to the lead (chat.ts): control gating, image checks, the upload folder,
 * .agent-office/.gitignore, disk quota, PTY delivery (idle vs working), the Stop-hook route, expiry, audit.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { createAgentState } from '../src/agentState.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import {
  Chat,
  CHAT_EXPIRE_MS,
  CHAT_MAX_IMAGE_BYTES,
  composeMessage,
  decodeImages,
  imageExt,
  pruneUploads,
  saveImage,
  UPLOAD_KEEP_MS,
  UPLOAD_MAX_PER_HOUR,
  UPLOAD_MAX_TOTAL_BYTES,
  uploadsDir,
} from '../src/chat.js';
import { handleClientMessage } from '../src/clientMessageHandler.js';
import { HookEventHandler } from '../src/hookEventHandler.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';
import { PixelAgentsServer } from '../src/server.js';
import { SessionRouter } from '../src/sessionRouter.js';
import type { TerminalSession, TerminalSessions } from '../src/terminal/terminalSessions.js';
import type { AgentState } from '../src/types.js';

type Msg = Record<string, unknown> & { type: string };

const SID = 'sess-chat';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = Buffer.from('GIF89a\x01\x00', 'latin1');
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([1, 0, 0, 0]),
  Buffer.from('WEBPVP8 '),
]);
const b64 = (b: Buffer) => ({ data: b.toString('base64') });

let tmp: string;
let project: string;
let auditPath: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-chat-')));
  project = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  auditPath = path.join(tmp, 'audit.jsonl');
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(tmp, { recursive: true, force: true });
});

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

const audit = (): Array<Record<string, unknown>> =>
  fs.existsSync(auditPath)
    ? fs
        .readFileSync(auditPath, 'utf-8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];

function fakePty(): { sessions: TerminalSessions; written: string[]; session: TerminalSession } {
  const written: string[] = [];
  const session = {
    agentId: 1,
    pid: 1,
    cols: 80,
    rows: 24,
    hasExited: false,
    write: (d: string) => written.push(d),
  } as unknown as TerminalSession;
  const sessions = {
    get: (id: number) => (id === 1 ? session : undefined),
  } as unknown as TerminalSessions;
  return { sessions, written, session };
}

function setup(over: Partial<AgentState> = {}, pty?: TerminalSessions) {
  const store = new AgentStateStore();
  store.set(1, agent(over));
  const sent: Msg[] = [];
  store.on('broadcast', (m) => sent.push(m as Msg));
  const chat = new Chat(store, pty, { auditPath, owner: 'tommy', pasteDelayMs: 5, pruneDirs: [] });
  chat.noteHook({ session_id: SID, cwd: project, hook_event_name: 'SessionStart' });
  return { store, chat, sent };
}

const stop = (extra: Record<string, unknown> = {}) => ({
  hook_event_name: 'Stop',
  session_id: SID,
  stop_hook_active: false,
  ...extra,
});

describe('images', () => {
  it('reads the type from magic bytes only', () => {
    expect(imageExt(PNG)).toBe('png');
    expect(imageExt(JPG)).toBe('jpg');
    expect(imageExt(GIF)).toBe('gif');
    expect(imageExt(WEBP)).toBe('webp');
    expect(imageExt(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(imageExt(Buffer.from('%PDF-1.7'))).toBeNull();
    expect(imageExt(Buffer.from('RIFF\0\0\0\0WAVE'))).toBeNull();
  });

  it('refuses bad types, oversize, too many and non-base64; ignores names', () => {
    expect(decodeImages([{ data: Buffer.from('hello').toString('base64') }])).toHaveProperty(
      'error',
    );
    expect(decodeImages([b64(PNG), b64(PNG), b64(PNG), b64(PNG), b64(PNG)])).toEqual({
      error: 'At most 4 images.',
    });
    const big = Buffer.alloc(CHAT_MAX_IMAGE_BYTES + 1);
    PNG.copy(big);
    expect(decodeImages([b64(big)])).toEqual({ error: 'Image 1 is over 5 MB.' });
    expect(decodeImages([{ data: 'not base64!' }])).toHaveProperty('error');
    expect(decodeImages('x')).toHaveProperty('error');
    const ok = decodeImages([{ ...b64(PNG), name: '../../../etc/passwd.png' }]);
    expect('images' in ok && ok.images.map((i) => i.ext)).toEqual(['png']);
  });
});

describe('upload folder', () => {
  it('creates .agent-office/uploads 0700 and files 0600 with a server-made name', () => {
    const dir = uploadsDir(project);
    expect(dir).toBe(path.join(project, '.agent-office', 'uploads'));
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(dir)).mode & 0o777).toBe(0o700);
    const file = saveImage(dir, PNG, 'png', new Date(2026, 11, 5, 9, 8, 7).getTime());
    expect(path.basename(file)).toMatch(/^20261205-090807-[0-9a-f]{8}\.png$/);
    expect(path.dirname(file)).toBe(dir);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('refuses a symlinked .agent-office or uploads folder', () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(project, '.agent-office'));
    expect(() => uploadsDir(project)).toThrow(/not a plain folder/);
    fs.unlinkSync(path.join(project, '.agent-office'));
    fs.mkdirSync(path.join(project, '.agent-office'));
    fs.symlinkSync(elsewhere, path.join(project, '.agent-office', 'uploads'));
    expect(() => uploadsDir(project)).toThrow(/not a plain folder/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it('writes .agent-office/.gitignore (*) once, 0600, and refuses a planted link', () => {
    uploadsDir(project);
    const ignore = path.join(project, '.agent-office', '.gitignore');
    expect(fs.readFileSync(ignore, 'utf-8')).toBe('*\n');
    expect(fs.statSync(ignore).mode & 0o777).toBe(0o600);
    fs.writeFileSync(ignore, '*\n# mine\n');
    uploadsDir(project); // kept as it is
    expect(fs.readFileSync(ignore, 'utf-8')).toBe('*\n# mine\n');
    expect(fs.existsSync(path.join(project, '.git', 'info', 'exclude'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.gitignore'))).toBe(false);
    const other = path.join(tmp, 'other');
    fs.mkdirSync(path.join(other, '.agent-office'), { recursive: true });
    const target = path.join(tmp, 'target');
    fs.writeFileSync(target, 'x');
    fs.symlinkSync(target, path.join(other, '.agent-office', '.gitignore'));
    expect(() => uploadsDir(other)).toThrow(/not a plain file/);
    expect(fs.readFileSync(target, 'utf-8')).toBe('x');
  });

  it('prunes the oldest uploads past 200 MB, and caps 30 images an hour', () => {
    const dir = uploadsDir(project);
    const now = Date.now();
    const files = ['20261201-000000-aaaaaaaa.png', '20261202-000000-bbbbbbbb.png'].map((n, i) => {
      const f = path.join(dir, n);
      fs.writeFileSync(f, Buffer.alloc(10));
      const t = (now - (3 - i) * 86_400_000) / 1000;
      fs.utimesSync(f, t, t);
      return f;
    });
    // 15 bytes more would cross a 200 MB total only for the real quota; fake it with incoming.
    expect(pruneUploads(project, now, UPLOAD_MAX_TOTAL_BYTES - 15)).toBe(1);
    expect(fs.existsSync(files[0])).toBe(false); // oldest first
    expect(fs.existsSync(files[1])).toBe(true);

    const { chat } = setup();
    for (let i = 0; i < UPLOAD_MAX_PER_HOUR - 2; i++)
      fs.writeFileSync(
        path.join(
          dir,
          `20261205-1200${String(i).padStart(2, '0')}-cccccc${String(i).padStart(2, '0')}.png`,
        ),
        'x',
      );
    const m = chat.send({ type: 'chatSend', agentId: 1, text: 'x', images: [b64(PNG), b64(PNG)] });
    expect(m.status).toBe('queued');
    const over = chat.send({ type: 'chatSend', agentId: 1, text: 'x', images: [b64(PNG)] });
    expect(over).toMatchObject({
      status: 'failed',
      reason: 'At most 30 images an hour per project.',
    });
  });

  it('prunes only its own uploads older than 7 days', () => {
    const dir = uploadsDir(project);
    const old = path.join(dir, '20260101-000000-aaaaaaaa.png');
    const fresh = path.join(dir, '20261205-000000-bbbbbbbb.png');
    const other = path.join(dir, 'notes.txt');
    for (const f of [old, fresh, other]) fs.writeFileSync(f, 'x');
    const now = Date.now();
    const past = (now - UPLOAD_KEEP_MS - 60_000) / 1000;
    fs.utimesSync(old, past, past);
    fs.utimesSync(other, past, past);
    expect(pruneUploads(project, now)).toBe(1);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });
});

describe('Chat: Stop-hook delivery (external lead)', () => {
  it('queues, hands the message to the next Stop once, then lets it stop', () => {
    const { chat, sent } = setup({ isWaiting: false });
    const m = chat.send({ type: 'chatSend', agentId: 1, text: 'Also run lint', clientId: 'c1' });
    expect(m).toMatchObject({ status: 'queued', via: 'stop', clientId: 'c1', chars: 13 });
    expect(m.idleAtSend).toBeUndefined();
    expect(chat.stopHook(stop())).toEqual({
      decision: 'block',
      reason: 'Message from tommy, sent from TweenMe Agents:\n\nAlso run lint',
    });
    // Continuing because of that block: nothing more to say, no loop.
    expect(chat.stopHook(stop({ stop_hook_active: true }))).toBeNull();
    expect(chat.stopHook(stop({ stop_hook_active: true }))).toBeNull();
    expect(sent.filter((s) => s.type === 'chatMessage').map((s) => s.status)).toEqual([
      'queued',
      'delivered',
    ]);
  });

  it('nothing queued, a teammate Stop, another session or event: no decision', () => {
    const { chat } = setup();
    expect(chat.stopHook(stop())).toBeNull();
    chat.send({ type: 'chatSend', agentId: 1, text: 'hi' });
    expect(chat.stopHook(stop({ agent_id: 'a1' }))).toBeNull();
    expect(chat.stopHook(stop({ session_id: 'other' }))).toBeNull();
    expect(chat.stopHook(stop({ hook_event_name: 'SubagentStop' }))).toBeNull();
    expect(chat.stopHook(stop())).not.toBeNull();
  });

  it('marks a message sent to an idle external lead (it cannot be woken)', () => {
    const { chat } = setup({ isWaiting: true, awaitingInput: true });
    expect(chat.send({ type: 'chatSend', agentId: 1, text: 'hi' }).idleAtSend).toBe(true);
  });

  it('saves images in the project and lists their absolute paths', () => {
    const { chat } = setup();
    chat.send({ type: 'chatSend', agentId: 1, text: 'look', images: [b64(PNG), b64(JPG)] });
    const out = chat.stopHook(stop())!;
    const paths = [...out.reason.matchAll(/^Image attached: (.+)$/gm)].map((x) => x[1]);
    expect(paths).toHaveLength(2);
    for (const p of paths) {
      expect(path.isAbsolute(p)).toBe(true);
      expect(path.dirname(p)).toBe(path.join(project, '.agent-office', 'uploads'));
      expect(fs.statSync(p).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(path.join(project, '.agent-office', '.gitignore'), 'utf-8')).toBe('*\n');
  });

  it('fails (and saves nothing) for bad images, unknown project, non-leads, empty or long text', () => {
    const { chat, store } = setup();
    const fail = (msg: Record<string, unknown>) => chat.send({ type: 'chatSend', ...msg });
    expect(fail({ agentId: 1, text: 'x', images: [{ data: 'aGVsbG8=' }] }).status).toBe('failed');
    expect(fail({ agentId: 1, text: '   ' }).reason).toBe('The message is empty.');
    expect(fail({ agentId: 1, text: 'x'.repeat(8001) }).status).toBe('failed');
    expect(fail({ agentId: 9, text: 'x' }).reason).toBe('That agent is gone.');
    store.set(2, agent({ id: 2, sessionId: 'tm', leadAgentId: 1 }));
    expect(fail({ agentId: 2, text: 'x' }).reason).toBe('Only a lead can be messaged.');
    store.set(3, agent({ id: 3, sessionId: 'cursor-chat', hooksOnly: true }));
    expect(fail({ agentId: 3, text: 'x' }).reason).toMatch(/only watched/);
    store.set(3, agent({ id: 3, sessionId: 'no-cwd' }));
    expect(fail({ agentId: 3, text: 'x', images: [b64(PNG)] }).reason).toMatch(/project folder/);
    expect(fs.existsSync(path.join(project, '.agent-office'))).toBe(false);
    expect(chat.stopHook(stop())).toBeNull();
  });

  it('strips control characters (no escape can end a paste)', () => {
    const { chat } = setup();
    chat.send({ type: 'chatSend', agentId: 1, text: 'a\x1b[201~b\r\nc\x07' });
    expect(chat.stopHook(stop())!.reason).toMatch(/\n\na\[201~b\nc$/);
  });

  it('expires after 30 minutes, audited without the text', () => {
    vi.useFakeTimers();
    const { chat } = setup();
    chat.send({ type: 'chatSend', agentId: 1, text: 'secret plan', images: [b64(PNG)] });
    vi.advanceTimersByTime(CHAT_EXPIRE_MS + 1);
    expect(chat.messages()[0].status).toBe('expired');
    expect(chat.stopHook(stop())).toBeNull();
    const lines = audit();
    expect(lines.map((l) => l.outcome)).toEqual(['queued', 'expired']);
    expect(lines[0]).toMatchObject({ kind: 'chat', agentId: 1, via: 'stop', chars: 11, images: 1 });
    expect(fs.readFileSync(auditPath, 'utf-8')).not.toContain('secret plan');
  });
});

describe('Chat: terminal delivery (lead launched from the office)', () => {
  /** A lead with an office terminal, driven by real hook events through HookEventHandler. */
  function lead() {
    const { sessions, written, session } = fakePty();
    const { chat, store } = setup({ isWaiting: false, hookDelivered: true }, sessions);
    const handler = new HookEventHandler(
      store,
      new Map(),
      new Map(),
      claudeProvider,
      new SessionRouter(),
    );
    handler.registerAgent(SID, 1);
    const hook = (event: Record<string, unknown> & { hook_event_name: string }) =>
      handler.handleEvent('claude', { session_id: SID, ...event });
    const typed = () => written.filter((w) => w.startsWith('\x1b[200~'));
    const wait = () => new Promise((r) => setTimeout(r, 30));
    return { chat, store, written, session, hook, typed, wait };
  }
  const STOP = { hook_event_name: 'Stop', stop_hook_active: false };
  const IDLE = { hook_event_name: 'Notification', notification_type: 'idle_prompt' };
  const PERMISSION = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: {} };
  const tool = (tool_name: string) => ({
    hook_event_name: 'PreToolUse',
    tool_name,
    tool_input: {},
  });

  it('after a real turn end: pastes, then Enter', async () => {
    const t = lead();
    t.hook(STOP);
    const m = t.chat.send({ type: 'chatSend', agentId: 1, text: 'line 1\nline 2' });
    expect(m.via).toBe('terminal');
    expect(t.written).toEqual([
      '\x1b[200~Message from tommy, sent from TweenMe Agents:\n\nline 1\nline 2\x1b[201~',
    ]);
    await t.wait();
    expect(t.written[1]).toBe('\r');
    expect(t.chat.messages()[0].status).toBe('delivered');
    expect(t.chat.stopHook(stop())).toBeNull(); // the Stop hook never takes a terminal message
  });

  it('queued while working; typed at the next Stop', async () => {
    const t = lead();
    t.hook(tool('Bash'));
    t.chat.send({ type: 'chatSend', agentId: 1, text: 'next' });
    expect(t.written).toEqual([]);
    t.hook(STOP);
    expect(t.typed()).toHaveLength(1);
    await t.wait();
    expect(t.chat.messages()[0].status).toBe('delivered');
  });

  it('idle_prompt during a permission dialog never delivers', async () => {
    const t = lead();
    t.hook(STOP);
    t.hook(tool('Bash'));
    t.hook(PERMISSION);
    t.chat.send({ type: 'chatSend', agentId: 1, text: 'x' });
    t.hook(IDLE); // fires while the dialog is still open
    expect(t.store.get(1)!.permissionSent).toBe(true);
    t.hook({ hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    t.hook(IDLE);
    // TeammateIdle on a lead with no teammates is a turn end for the office, not for chat.
    t.hook({ hook_event_name: 'TeammateIdle', teammate_name: 'x' });
    await t.wait();
    expect(t.written).toEqual([]);
    expect(t.chat.messages()[0].status).toBe('queued');
  });

  it('a pending AskUserQuestion never delivers', async () => {
    const t = lead();
    t.hook(STOP);
    t.hook(tool('AskUserQuestion'));
    t.chat.send({ type: 'chatSend', agentId: 1, text: 'x' });
    t.hook(IDLE);
    await t.wait();
    expect(t.written).toEqual([]);
  });

  it('a tool start in the paste-to-Enter gap: no Enter, the paste is cleared, still queued', async () => {
    const t = lead();
    t.hook(STOP);
    t.chat.send({ type: 'chatSend', agentId: 1, text: 'a\nb' });
    expect(t.typed()).toHaveLength(1);
    t.hook(tool('Bash'));
    await t.wait();
    expect(t.written).not.toContain('\r');
    expect(t.written.at(-1)).toBe('\x15'.repeat(5)); // 4 lines pasted + 1
    expect(t.chat.messages()[0].status).toBe('queued');
    t.hook(STOP); // the next real turn end types it again
    await t.wait();
    expect(t.written.at(-1)).toBe('\r');
    expect(t.chat.messages()[0].status).toBe('delivered');
  });

  it('one message per turn end: two never merge into one prompt', async () => {
    const t = lead();
    t.hook(STOP);
    t.chat.send({ type: 'chatSend', agentId: 1, text: 'one' });
    t.chat.send({ type: 'chatSend', agentId: 1, text: 'two' });
    await t.wait();
    // Still the same turn end (no new Stop): the second waits, even on more waiting statuses.
    t.store.broadcast({ type: 'agentStatus', id: 1, status: 'waiting' });
    t.hook(IDLE);
    await t.wait();
    expect(t.typed()).toHaveLength(1);
    t.hook({ hook_event_name: 'UserPromptSubmit', prompt: 'one' });
    t.hook(STOP);
    await t.wait();
    expect(t.typed()).toHaveLength(2);
    expect(t.chat.messages().map((m) => m.status)).toEqual(['delivered', 'delivered']);
  });

  it('a closed lead fails its queued messages', () => {
    const t = lead();
    t.chat.send({ type: 'chatSend', agentId: 1, text: 'x' });
    t.store.delete(1);
    expect(t.chat.messages()[0]).toMatchObject({ status: 'failed', reason: 'The lead closed.' });
  });
});

describe('composeMessage', () => {
  it('never starts with a slash command or shell mode', () => {
    expect(composeMessage('o', '/clear', [])).toMatch(/^Message from o/);
    expect(composeMessage('o', '!rm -rf ~', ['/a.png'])).toBe(
      'Message from o, sent from TweenMe Agents:\n\n!rm -rf ~\n\nImage attached: /a.png',
    );
  });
});

describe('control gating', () => {
  it('chatSend is refused without --allow-control or the token', () => {
    const store = new AgentStateStore();
    store.set(1, agent());
    const chat = new Chat(store, undefined, { auditPath, pruneDirs: [] });
    const spy = vi.spyOn(chat, 'send');
    for (const ctx of [
      { privileged: true, allowControl: false },
      { privileged: false, allowControl: true },
    ]) {
      handleClientMessage({ type: 'chatSend', agentId: 1, text: 'x' }, () => {}, {
        store,
        cache: null,
        chat,
        ...ctx,
      });
    }
    expect(spy).not.toHaveBeenCalled();
    handleClientMessage({ type: 'chatSend', agentId: 1, text: 'x' }, () => {}, {
      store,
      cache: null,
      chat,
      privileged: true,
      allowControl: true,
    });
    expect(spy).toHaveBeenCalledOnce();
  });

  it('the message route does not exist without --allow-control', async () => {
    const server = new PixelAgentsServer();
    const cfg = await server.start({ store: new AgentStateStore(), embedded: false });
    const res = await fetch(`http://127.0.0.1:${cfg.port}/api/hooks/claude/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify(stop()),
    });
    expect(res.status).not.toBe(200);
    server.stop();
  });
});

describe('server with --allow-control', () => {
  let store: AgentStateStore;
  let server: PixelAgentsServer;
  let port: number;
  let token: string;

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
    const deadline = Date.now() + 3000;
    while (!received.some((m) => m.type === 'officeAccess') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    return { ws, received };
  }

  const post = (body: unknown, auth = token) =>
    fetch(`http://127.0.0.1:${port}/api/hooks/claude/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
      body: JSON.stringify(body),
    });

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
  });
  afterEach(() => server.stop());

  it('owner sends, viewer sees and sends nothing, Stop hook gets it once', async () => {
    const owner = await connect(true);
    const viewer = await connect(false);
    expect(owner.received.find((m) => m.type === 'officeAccess')).toMatchObject({
      chatAllowed: true,
    });
    expect(viewer.received.find((m) => m.type === 'officeAccess')?.chatAllowed).toBeUndefined();
    viewer.ws.send(JSON.stringify({ type: 'chatSend', agentId: 1, text: 'from a viewer' }));
    // The hook reported where the session runs (the plain hook route).
    await fetch(`http://127.0.0.1:${port}/api/hooks/claude`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ session_id: SID, hook_event_name: 'UserPromptSubmit', cwd: project }),
    });
    owner.ws.send(
      JSON.stringify({ type: 'chatSend', agentId: 1, text: 'from the owner', images: [b64(GIF)] }),
    );
    const deadline = Date.now() + 3000;
    while (!owner.received.some((m) => m.type === 'chatMessage') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    expect(owner.received.filter((m) => m.type === 'chatMessage')).toHaveLength(1);
    expect((await post(stop(), 'wrong')).status).toBe(401);
    const res = await post(stop());
    expect(res.status).toBe(200);
    const out = (await res.json()) as { decision: string; reason: string };
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('from the owner');
    expect(out.reason).toMatch(/Image attached: .+\.gif$/);
    expect(out.reason).not.toContain('from a viewer');
    expect((await post(stop({ stop_hook_active: true }))).status).toBe(204);
    expect(viewer.received.some((m) => m.type === 'chatMessage')).toBe(false);
    owner.ws.terminate();
    viewer.ws.terminate();
  });
});
