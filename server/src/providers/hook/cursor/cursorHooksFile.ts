// ~/.cursor/hooks.json: add, find and remove OUR entries only. The owner's own hooks are never
// changed; a shape we didn't author (not an object, `hooks` not an object, an event not an
// array, a version other than 1) is refused, not rewritten. One-time backup before the first
// write; atomic tmp + rename; mode kept (0600 on create).

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';

import { HOOK_SCRIPTS_DIR } from '../../../constants.js';
import { bundledScriptPath } from '../claude/bundledScripts.js';
import { commandRunsScript } from '../claude/commandIdentity.js';
import { CURSOR_HOOK_EVENTS } from './cursorPayload.js';

export const CURSOR_HOOK_SCRIPT_NAME = 'cursor-hook.js';
/** Ours = a command whose script path ends here (anchored, case-insensitive; commandIdentity). */
const OUR_SUFFIX = `/${HOOK_SCRIPTS_DIR}/${CURSOR_HOOK_SCRIPT_NAME}`.toLowerCase();
const HOOK_TIMEOUT_SEC = 5;
const BACKUP_SUFFIX = '.pixel-agents.backup';
const EDIT_ATTEMPTS = 3;

export const cursorHooksPath = (): string => path.join(os.homedir(), '.cursor', 'hooks.json');

export function isOurCursorCommand(command: unknown): boolean {
  return typeof command === 'string' && commandRunsScript(command, [OUR_SUFFIX]);
}

type HooksFile = { version?: unknown; hooks: Record<string, unknown[]> } & Record<string, unknown>;

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
};

/** The file as an object we may edit, or throw saying why not. Missing file = empty. */
function readHooksFile(file: string, text = readText(file)): HooksFile {
  if (text === null) return { version: 1, hooks: {} };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON: nothing was changed.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error(`${file} is not a JSON object: nothing was changed.`);
  const obj = data as Record<string, unknown>;
  if (obj.version !== undefined && obj.version !== 1)
    throw new Error(`${file} has version ${String(obj.version)}, not 1: nothing was changed.`);
  const hooks = obj.hooks ?? {};
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks))
    throw new Error(`${file}: "hooks" is not an object: nothing was changed.`);
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list))
      throw new Error(`${file}: hooks.${event} is not a list: nothing was changed.`);
  }
  return { ...obj, hooks: hooks as Record<string, unknown[]> };
}

const isOurs = (entry: unknown): boolean =>
  !!entry &&
  typeof entry === 'object' &&
  isOurCursorCommand((entry as { command?: unknown }).command);

/** Read, change, and write only if nobody else wrote the file meanwhile (else retry). */
function editHooksFile(
  file: string,
  change: (data: HooksFile) => boolean,
  beforeCheck?: () => void,
): void {
  for (let attempt = 0; attempt < EDIT_ATTEMPTS; attempt++) {
    const before = readText(file);
    const data = readHooksFile(file, before);
    if (!change(data)) return;
    if (writeHooksFile(file, data, before, beforeCheck)) return;
  }
  throw new Error(`${file} kept changing while we wrote it: nothing was changed.`);
}

function writeHooksFile(
  file: string,
  data: HooksFile,
  before: string | null,
  beforeCheck?: () => void,
): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
    // One backup of the owner's file, before our first change; never overwritten.
    fs.copyFileSync(file, file + BACKUP_SUFFIX, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EEXIST') throw err;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  beforeCheck?.();
  // Cursor (or the owner) wrote it since we read it: keep theirs, try again.
  if (readText(file) !== before) {
    fs.rmSync(tmp, { force: true });
    return false;
  }
  fs.renameSync(tmp, file);
  return true;
}

/** Our entry on every subscribed event; the owner's entries stay as they are. */
/** `beforeCheck`: tests only, runs just before the "did someone else write?" check. */
export function installCursorHooks(file = cursorHooksPath(), beforeCheck?: () => void): void {
  const command = `node "${bundledScriptPath(CURSOR_HOOK_SCRIPT_NAME)}"`;
  editHooksFile(
    file,
    (data) => {
      const ours = { command, timeout: HOOK_TIMEOUT_SEC };
      const same = (e: unknown) => isDeepStrictEqual(e, ours);
      // Already there, exactly once per event: leave the owner's file alone.
      if (
        CURSOR_HOOK_EVENTS.every(
          (ev) =>
            (data.hooks[ev] ?? []).filter(isOurs).length === 1 && (data.hooks[ev] ?? []).some(same),
        )
      )
        return false;
      for (const event of CURSOR_HOOK_EVENTS) {
        const list = (data.hooks[event] ?? []).filter((e) => !isOurs(e));
        data.hooks[event] = [...list, ours];
      }
      data.version ??= 1;
      return true;
    },
    beforeCheck,
  );
}

/** Remove our entries; an event key is deleted only when our removal emptied it. */
export function uninstallCursorHooks(file = cursorHooksPath()): void {
  if (!fs.existsSync(file)) return;
  editHooksFile(file, (data) => {
    let changed = false;
    for (const [event, list] of Object.entries(data.hooks)) {
      const kept = list.filter((e) => !isOurs(e));
      if (kept.length === list.length) continue;
      changed = true;
      if (kept.length === 0) delete data.hooks[event];
      else data.hooks[event] = kept;
    }
    return changed;
  });
}

export function areCursorHooksInstalled(file = cursorHooksPath()): boolean {
  try {
    const data = readHooksFile(file);
    return Object.values(data.hooks).some((list) => list.some(isOurs));
  } catch {
    return false;
  }
}
