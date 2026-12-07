// Cursor (editor agent chat and the `agent` CLI), watch only, from hooks alone: no transcript
// is read. Tool names are mapped onto Claude's vocabulary so labels, animations and redaction
// (formatToolStatus) are shared. Events reach the office through CursorSessions, not the
// Claude-shaped HookEventHandler.

import * as fs from 'fs';
import * as path from 'path';

import type { HookProvider } from '../../../../../core/src/provider.js';
import { formatToolStatus } from '../claude/claude.js';
import {
  areCursorHooksInstalled,
  cursorHooksPath,
  installCursorHooks,
  uninstallCursorHooks,
} from './cursorHooksFile.js';

/** Cursor's tool names → the office's (Claude's) names. Unknown names pass through. */
const TOOL_NAMES: Record<string, string> = {
  Shell: 'Bash',
  Subagent: 'Task',
  Task: 'Task',
  StrReplace: 'Edit',
  MultiEdit: 'Edit',
  Delete: 'Edit',
  Write: 'Write',
  Read: 'Read',
  Grep: 'Grep',
  Glob: 'Glob',
  LS: 'Glob',
  WebFetch: 'WebFetch',
  WebSearch: 'WebSearch',
};

export function officeToolName(cursorName: string): string {
  return TOOL_NAMES[cursorName] ?? cursorName;
}

/** The status line for a Cursor tool step: Claude's formatting, redaction included. */
export function cursorToolStatus(cursorName: string, input: Record<string, unknown>): string {
  return formatToolStatus(officeToolName(cursorName), input);
}

export const CURSOR_CONSENT_HEADLINE = 'Show Cursor agents in the office?';
export const CURSOR_CONSENT_DISCLOSURE =
  `Adds one hook to ${'~/.cursor/hooks.json'} (next to any of yours, never changing them) for Cursor's ` +
  'session start/end, tool start/end and stop events. It sends this office only the event, the ' +
  "conversation id, the project folder, the path of Cursor's transcript file (never its contents), the tool name and its command, file path or task title. " +
  'Never your email, prompts, replies or file contents. It never blocks or answers Cursor. ' +
  'Undo: Settings → Cursor agents off (a backup of your file is kept as hooks.json.pixel-agents.backup).';

export const cursorProvider: HookProvider = {
  kind: 'hook',
  id: 'cursor',
  displayName: 'Cursor',
  protocolVersion: 1,
  // CursorSessions handles the raw events; the shared handler must never act on them.
  normalizeHookEvent: () => null,
  isPresent: () => fs.existsSync(path.dirname(cursorHooksPath())),
  installHooks: async () => installCursorHooks(),
  uninstallHooks: async () => uninstallCursorHooks(),
  areHooksInstalled: async () => areCursorHooksInstalled(),
  consentDisclosure: () => ({
    headline: CURSOR_CONSENT_HEADLINE,
    disclosure: CURSOR_CONSENT_DISCLOSURE,
  }),
  formatToolStatus: (toolName, input) =>
    cursorToolStatus(toolName, (input as Record<string, unknown>) ?? {}),
  permissionExemptTools: new Set(),
  subagentToolNames: new Set(['Task']),
  readingTools: new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch']),
};

export { cursorHooksPath };
