/**
 * Chat to the lead: the owner types a message (and up to 4 images) to a lead agent
 * from the office. Control feature: only a standalone server started with
 * --allow-control creates this, and only privileged sockets reach chatSend
 * (clientMessageHandler: not in ALLOWED_WITHOUT_CONTROL).
 *
 * Two delivery paths, chosen when the message is sent:
 * - terminal: the lead runs in an office terminal (a live PTY). The message is pasted
 *   there as a prompt (bracketed paste, then Enter), only while the lead is idle and
 *   not on a permission prompt; otherwise it waits for its next idle.
 * - stop: any other lead. The message waits for the lead's next turn end, when the
 *   hook script (--replies) asks POST /api/hooks/claude/message and prints
 *   {"decision":"block","reason":…}. An already idle external session can't be woken.
 *
 * Each message is handed over at most once (removed from the queue when claimed), so
 * a Stop hook never blocks twice for the same message whatever stop_hook_active says.
 * Queued messages expire after 30 min. Every outcome is audited (no text).
 */

import { randomBytes, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { ChatMessage, ChatStatus, ChatVia } from '../../core/src/messages.js';
import type { AgentStateStore } from './agentStateStore.js';
import { listDirectories } from './directories.js';
import { readWorkingDirectory } from './directorySuggestions.js';
import { hostDirectory } from './hostDirectory.js';
import { appendAudit, defaultAuditPath } from './replies.js';
import type { TerminalSessions } from './terminal/terminalSessions.js';

export const CHAT_MAX_CHARS = 8000;
export const CHAT_MAX_IMAGES = 4;
export const CHAT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const CHAT_EXPIRE_MS = 30 * 60_000;
export const UPLOAD_KEEP_MS = 7 * 24 * 3600_000;
/** What the Stop hook may hand Claude Code as `reason` (the hook script checks it too). */
export const STOP_REASON_MAX = 8000;
/** Server → browser types only privileged sockets of a control-allowed server get. */
export const CHAT_BROADCAST_TYPES: ReadonlySet<string> = new Set(['chatMessage']);

const UPLOADS = ['.agent-office', 'uploads'] as const;
/** Disk quota per project: total uploads kept (oldest pruned first) and new ones per hour. */
export const UPLOAD_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
export const UPLOAD_MAX_PER_HOUR = 30;
/** What chatSend may weigh on the socket: 4 images in base64 plus text and JSON. */
export const CHAT_MAX_WS_PAYLOAD = 4 * (Math.ceil((5 * 1024 * 1024) / 3) * 4) + 1024 * 1024;
const UPLOAD_NAME = /^\d{8}-\d{6}-[0-9a-f]{8}\.(png|jpg|gif|webp)$/;
const MAX_BASE64 = Math.ceil(CHAT_MAX_IMAGE_BYTES / 3) * 4;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Kept for a reconnecting office. */
const MAX_KEPT = 50;
/** Queued at once (all leads): bounds memory and disk. */
const MAX_QUEUED = 20;
/** Between the paste and Enter, so the TUI has taken the paste in. */
const PASTE_ENTER_DELAY_MS = 150;

// ── Images ─────────────────────────────────────────────────────

export type ImageExt = 'png' | 'jpg' | 'gif' | 'webp';

/** The image type from its first bytes (never a name or a MIME type), or null. */
export function imageExt(buf: Buffer): ImageExt | null {
  const at = (sig: number[], offset = 0) => sig.every((b, i) => buf[offset + i] === b);
  if (at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (at([0xff, 0xd8, 0xff])) return 'jpg';
  if (at([0x47, 0x49, 0x46, 0x38]) && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61)
    return 'gif';
  if (at([0x52, 0x49, 0x46, 0x46]) && at([0x57, 0x45, 0x42, 0x50], 8)) return 'webp';
  return null;
}

/** chatSend's `images`: decoded and checked, or why not. Any other field (a name) is ignored. */
export function decodeImages(
  raw: unknown,
): { images: Array<{ buf: Buffer; ext: ImageExt }> } | { error: string } {
  if (raw === undefined) return { images: [] };
  if (!Array.isArray(raw)) return { error: 'Images were not sent as a list.' };
  if (raw.length > CHAT_MAX_IMAGES) return { error: `At most ${CHAT_MAX_IMAGES} images.` };
  const images: Array<{ buf: Buffer; ext: ImageExt }> = [];
  for (const [i, item] of raw.entries()) {
    const data = (item as { data?: unknown } | null)?.data;
    if (typeof data !== 'string' || data.length === 0)
      return { error: `Image ${i + 1} could not be read.` };
    // Length first: the regex never runs over an oversized string.
    if (data.length > MAX_BASE64) return { error: `Image ${i + 1} is over 5 MB.` };
    if (!BASE64.test(data)) return { error: `Image ${i + 1} could not be read.` };
    const buf = Buffer.from(data, 'base64');
    if (buf.length > CHAT_MAX_IMAGE_BYTES) return { error: `Image ${i + 1} is over 5 MB.` };
    const ext = imageExt(buf);
    if (!ext) return { error: `Image ${i + 1} is not a PNG, JPEG, GIF or WebP image.` };
    images.push({ buf, ext });
  }
  return { images };
}

// ── Upload folder ──────────────────────────────────────────────

/** mkdir (0700) that refuses anything but a plain directory at `p` (a symlink included). */
function plainDir(p: string, mode = 0o700): void {
  try {
    fs.mkdirSync(p, { mode });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  if (!fs.lstatSync(p).isDirectory()) throw new Error(`${p} is not a plain folder`);
}

/** `<project>/.agent-office/uploads`, created 0700 one level at a time, no symlinks.
 *  `.agent-office/.gitignore` (`*`) keeps the uploads out of git wherever the project
 *  sits (a worktree, a submodule, a subfolder of a repo); it ignores itself too. */
export function uploadsDir(projectDir: string): string {
  let dir = projectDir;
  for (const part of UPLOADS) {
    dir = path.join(dir, part);
    plainDir(dir);
    if (part === UPLOADS[0]) ignoreAll(dir);
  }
  return dir;
}

function ignoreAll(dir: string): void {
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  try {
    const fd = fs.openSync(path.join(dir, '.gitignore'), flags, 0o600);
    try {
      fs.writeSync(fd, '*\n');
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    // Already there: it must be a plain file (not a link someone planted).
    if (!fs.lstatSync(path.join(dir, '.gitignore')).isFile())
      throw new Error(`${dir}/.gitignore is not a plain file`);
  }
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Write one image as `<yyyymmdd-hhmmss>-<random>.<ext>`, 0600, never through a link. */
export function saveImage(dir: string, buf: Buffer, ext: ImageExt, now: number): string {
  const d = new Date(now);
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const file = path.join(dir, `${stamp}-${randomBytes(4).toString('hex')}.${ext}`);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    fs.writeSync(fd, buf);
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

/** Our uploads in a project, oldest first (none when the folder is missing or not plain). */
function ownUploads(projectDir: string): Array<{ file: string; size: number; mtimeMs: number }> {
  let dir = projectDir;
  for (const part of UPLOADS) {
    dir = path.join(dir, part);
    if (!fs.lstatSync(dir).isDirectory()) return [];
  }
  const out: Array<{ file: string; size: number; mtimeMs: number }> = [];
  for (const name of fs.readdirSync(dir)) {
    if (!UPLOAD_NAME.test(name)) continue;
    const file = path.join(dir, name);
    const st = fs.lstatSync(file);
    if (st.isFile()) out.push({ file, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

/** Delete our own uploads older than UPLOAD_KEEP_MS, then the oldest while the total
 *  (plus `incoming` bytes about to be written) is over UPLOAD_MAX_TOTAL_BYTES. Never throws. */
export function pruneUploads(projectDir: string, now: number, incoming = 0): number {
  let removed = 0;
  try {
    const files = ownUploads(projectDir);
    let total = files.reduce((t, f) => t + f.size, 0) + incoming;
    for (const f of files) {
      if (now - f.mtimeMs <= UPLOAD_KEEP_MS && total <= UPLOAD_MAX_TOTAL_BYTES) continue;
      fs.unlinkSync(f.file);
      total -= f.size;
      removed++;
    }
  } catch {
    /* no uploads folder */
  }
  return removed;
}

/** Uploads written in the project in the hour before `now`. */
export function uploadsLastHour(projectDir: string, now: number): number {
  try {
    return ownUploads(projectDir).filter((f) => now - f.mtimeMs < 3600_000).length;
  } catch {
    return 0;
  }
}

// ── Text ───────────────────────────────────────────────────────

/** No controls but newline and tab: nothing can end the bracketed paste or move the cursor. */
export const cleanChatText = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, '');

/** What the lead receives, on either path. Never starts with "/" or "!" (a slash
 *  command or shell mode in Claude Code's prompt). */
export function composeMessage(owner: string, text: string, imagePaths: string[]): string {
  const images = imagePaths.map((p) => `Image attached: ${p}`).join('\n');
  return `Message from ${owner}, sent from TweenMe Agents:\n\n${[text, images].filter(Boolean).join('\n\n')}`;
}

function ownerName(): string {
  try {
    return os.userInfo().username || 'the owner';
  } catch {
    return 'the owner';
  }
}

// ── Chat ───────────────────────────────────────────────────────

interface Entry {
  msg: ChatMessage;
  body: string;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ChatOptions {
  now?: () => number;
  auditPath?: string;
  owner?: string;
  pasteDelayMs?: number;
  /** Prune old uploads in these project folders now (default: the known Directories). */
  pruneDirs?: string[];
}

export class Chat {
  private readonly entries: Entry[] = [];
  /** First cwd a hook reported per session (a lead may `cd` later; its project is where it started). */
  private readonly cwdBySession = new Map<string, string>();
  /** Leads with a paste written and its Enter still pending. */
  private readonly typing = new Set<number>();
  /** The real turn end (AgentState.turnEndSeq) each lead was last typed into: one message per turn end. */
  private readonly usedTurnEnd = new Map<number, number>();
  private readonly now: () => number;
  private readonly auditPath: string;
  private readonly owner: string;
  private readonly pasteDelayMs: number;
  private readonly onBroadcast = (m: Record<string, unknown>) => {
    if (m.type === 'agentStatus' && typeof m.id === 'number' && m.status === 'waiting')
      this.tryTerminal(m.id);
  };
  private readonly onRemoved = (id: number) => {
    for (const e of this.entries)
      if (e.msg.agentId === id) this.finish(e, 'failed', 'The lead closed.');
  };

  constructor(
    private readonly store: AgentStateStore,
    private readonly ptyManager?: TerminalSessions,
    options: ChatOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.auditPath = options.auditPath ?? defaultAuditPath();
    this.owner = options.owner ?? ownerName();
    this.pasteDelayMs = options.pasteDelayMs ?? PASTE_ENTER_DELAY_MS;
    store.on('broadcast', this.onBroadcast);
    store.on('agentRemoved', this.onRemoved);
    let dirs = options.pruneDirs;
    if (!dirs) {
      try {
        dirs = listDirectories([hostDirectory()]).map((d) => d.path);
      } catch {
        dirs = [];
      }
    }
    for (const d of dirs) pruneUploads(d, this.now());
  }

  /** What a (re)connecting control-allowed office is sent. */
  messages(): ChatMessage[] {
    return this.entries.map((e) => ({ ...e.msg }));
  }

  /** Every hook event: remember where each session started. */
  noteHook(raw: Record<string, unknown>): void {
    const sid = raw.session_id;
    const cwd = raw.cwd;
    if (typeof sid === 'string' && typeof cwd === 'string' && !this.cwdBySession.has(sid)) {
      if (this.cwdBySession.size > 500) this.cwdBySession.clear();
      this.cwdBySession.set(sid, cwd);
    }
  }

  /** The owner's chatSend. Always answers with the message record (failed ones too). */
  send(raw: Record<string, unknown>): ChatMessage {
    const clientId =
      typeof raw.clientId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.clientId)
        ? raw.clientId
        : undefined;
    const agentId = typeof raw.agentId === 'number' ? raw.agentId : -1;
    // Length first: nothing below runs over an oversized string.
    const tooLong = typeof raw.text !== 'string' || raw.text.length > CHAT_MAX_CHARS;
    const text = tooLong ? '' : cleanChatText(raw.text as string);
    const decoded = decodeImages(raw.images);
    const count = 'images' in decoded ? decoded.images.length : 0;
    const msg: ChatMessage = {
      type: 'chatMessage',
      id: randomUUID(),
      agentId,
      ...(clientId ? { clientId } : {}),
      preview: text.slice(0, 120),
      chars: text.length,
      images: count,
      via: 'stop',
      status: 'queued',
      createdAt: this.now(),
    };
    const entry: Entry = { msg, body: '' };
    const fail = (reason: string) => {
      this.add(entry);
      this.finish(entry, 'failed', reason);
      return { ...msg };
    };

    const agent = this.store.get(agentId);
    if (!agent) return fail('That agent is gone.');
    if (agent.leadAgentId !== undefined) return fail('Only a lead can be messaged.');
    if (agent.hooksOnly) return fail('This agent is only watched here: message it in its own app.');
    if (tooLong) return fail(`At most ${CHAT_MAX_CHARS} characters.`);
    if ('error' in decoded) return fail(decoded.error);
    if (!text.trim() && count === 0) return fail('The message is empty.');
    if (this.entries.filter((e) => e.msg.status === 'queued').length >= MAX_QUEUED)
      return fail('Too many messages waiting already.');

    const paths: string[] = [];
    if (count > 0) {
      const project = this.projectDirOf(agentId);
      if (!project) return fail("Can't attach images: the lead's project folder is unknown.");
      if (uploadsLastHour(project, this.now()) + count > UPLOAD_MAX_PER_HOUR)
        return fail(`At most ${UPLOAD_MAX_PER_HOUR} images an hour per project.`);
      try {
        const dir = uploadsDir(project);
        const imgs = (decoded as { images: Array<{ buf: Buffer; ext: ImageExt }> }).images;
        pruneUploads(
          project,
          this.now(),
          imgs.reduce((t, i) => t + i.buf.length, 0),
        );
        for (const img of imgs) paths.push(saveImage(dir, img.buf, img.ext, this.now()));
      } catch (e) {
        for (const p of paths) fs.rmSync(p, { force: true });
        return fail(`Images could not be saved: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    entry.body = composeMessage(this.owner, text, paths);
    if (entry.body.length > STOP_REASON_MAX) {
      for (const p of paths) fs.rmSync(p, { force: true });
      return fail('Too long once the image paths are added.');
    }

    const pty = this.ptyManager?.get(agentId);
    msg.via = pty && !pty.hasExited ? 'terminal' : 'stop';
    if (msg.via === 'stop' && agent.isWaiting) msg.idleAtSend = true;
    msg.expiresAt = this.now() + CHAT_EXPIRE_MS;
    entry.timer = setTimeout(() => this.finish(entry, 'expired'), CHAT_EXPIRE_MS);
    entry.timer.unref?.();
    this.add(entry);
    this.audit(entry, 'queued');
    this.store.broadcast({ ...msg });
    if (msg.via === 'terminal') this.tryTerminal(agentId);
    return { ...msg };
  }

  /**
   * One Stop hook (POST /api/hooks/claude/message): the lead's oldest message for its
   * Stop hook, claimed, as Claude Code's decision; null = let it stop. Main agent only:
   * Stop with an agent_id is an in-process teammate (SubagentStop is a separate event).
   */
  stopHook(raw: Record<string, unknown>): { decision: 'block'; reason: string } | null {
    if (raw.hook_event_name !== 'Stop' || typeof raw.session_id !== 'string') return null;
    if (raw.agent_id !== undefined) return null;
    let agentId: number | undefined;
    for (const [id, a] of this.store) {
      if (a.sessionId === raw.session_id && a.leadAgentId === undefined) agentId = id;
    }
    if (agentId === undefined) return null;
    const entry = this.next(agentId, 'stop');
    if (!entry) return null;
    // shortcut: claimed before the hook has read the answer; a hook killed in that instant loses it.
    const reason = entry.body;
    this.finish(entry, 'delivered');
    return { decision: 'block', reason };
  }

  dispose(): void {
    this.store.off('broadcast', this.onBroadcast);
    this.store.off('agentRemoved', this.onRemoved);
    for (const e of this.entries) if (e.timer) clearTimeout(e.timer);
  }

  /**
   * Whether the lead sits at an empty-turn prompt where Enter submits our text: idle, no
   * permission flag, and its last REAL turn end (Stop hook / transcript turn_duration) is
   * newer than every tool start, permission request or permission_prompt since — so no
   * permission or AskUserQuestion dialog can be open — and not already typed into.
   * idle_prompt and TeammateIdle alone never qualify (they don't move turnEndSeq).
   */
  private canType(agentId: number): boolean {
    const a = this.store.get(agentId);
    return (
      !!a &&
      a.isWaiting &&
      !a.permissionSent &&
      a.turnEndSeq !== undefined &&
      a.turnEndSeq > (a.promptSeq ?? 0) &&
      this.usedTurnEnd.get(agentId) !== a.turnEndSeq
    );
  }

  /** Type the lead's oldest terminal message, if canType holds right now. */
  private tryTerminal(agentId: number): void {
    const pty = this.ptyManager?.get(agentId);
    if (!pty || pty.hasExited || this.typing.has(agentId) || !this.canType(agentId)) return;
    const entry = this.next(agentId, 'terminal');
    if (!entry) return;
    const agent = this.store.get(agentId)!;
    const seen = { turn: agent.turnEndSeq, prompt: agent.promptSeq };
    const text = cleanChatText(entry.body);
    this.typing.add(agentId);
    // Bracketed paste keeps newlines inside one prompt; cleanChatText removed every ESC.
    pty.write(`\x1b[200~${text}\x1b[201~`);
    // shortcut: Enter goes in a second write (Claude Code taking paste + CR in one chunk is unverified).
    const enter = setTimeout(() => {
      this.typing.delete(agentId);
      if (pty.hasExited) return this.finish(entry, 'failed', 'The terminal closed.');
      const a = this.store.get(agentId);
      if (
        !a ||
        !this.canType(agentId) ||
        a.turnEndSeq !== seen.turn ||
        a.promptSeq !== seen.prompt
      ) {
        // Something started or opened in the gap: never Enter. Ctrl+U per line clears
        // the paste (Claude Code: "Repeat to clear across lines"); it stays queued.
        pty.write('\x15'.repeat(text.split('\n').length + 1));
        return;
      }
      pty.write('\r');
      this.usedTurnEnd.set(agentId, seen.turn!);
      this.finish(entry, 'delivered');
    }, this.pasteDelayMs);
    enter.unref?.();
  }

  private next(agentId: number, via: ChatVia): Entry | undefined {
    return this.entries.find(
      (e) => e.msg.agentId === agentId && e.msg.via === via && e.msg.status === 'queued',
    );
  }

  private add(entry: Entry): void {
    this.entries.push(entry);
    while (this.entries.length > MAX_KEPT) {
      const i = this.entries.findIndex((e) => e.msg.status !== 'queued');
      if (i < 0) break;
      this.entries.splice(i, 1);
    }
  }

  private finish(entry: Entry, status: Exclude<ChatStatus, 'queued'>, reason?: string): void {
    if (entry.msg.status !== 'queued') return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.msg.status = status;
    if (reason) entry.msg.reason = reason;
    entry.body = '';
    this.audit(entry, status);
    this.store.broadcast({ ...entry.msg });
  }

  /** The lead's project folder: where its session started (transcript head, else the
   *  first hook cwd). Server-side knowledge only; never a client path. */
  private projectDirOf(agentId: number): string | null {
    const agent = this.store.get(agentId);
    if (!agent) return null;
    const candidates = [
      agent.jsonlFile ? readWorkingDirectory(agent.jsonlFile) : undefined,
      this.cwdBySession.get(agent.sessionId),
    ];
    for (const c of candidates) {
      if (!c || !path.isAbsolute(c)) continue;
      try {
        const real = fs.realpathSync(c);
        if (!fs.statSync(real).isDirectory()) continue;
        // Not the home folder or the root: those are no project.
        if (real === path.parse(real).root || real === fs.realpathSync(os.homedir())) continue;
        return real;
      } catch {
        /* gone */
      }
    }
    return null;
  }

  private audit(entry: Entry, outcome: ChatStatus): void {
    const m = entry.msg;
    appendAudit(this.auditPath, {
      ts: new Date(this.now()).toISOString(),
      outcome,
      kind: 'chat',
      agentId: m.agentId,
      via: m.via,
      chars: m.chars,
      images: m.images,
      ...(m.reason ? { reason: m.reason } : {}),
    });
  }
}
