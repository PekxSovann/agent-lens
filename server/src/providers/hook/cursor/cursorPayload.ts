// What of a Cursor hook event leaves the machine's Cursor process: an allowlist, built fresh.
// Never the user's email, prompts, agent messages, thoughts, file contents or tool output.

/** Cursor hook events we subscribe to (least data: no prompt, response, thought or file read). */
export const CURSOR_HOOK_EVENTS = [
  'sessionStart',
  'sessionEnd',
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'stop',
] as const;

/** Of a tool's input, only what names the step (a command, a path, a sub-agent's task). */
const INPUT_FIELDS = [
  'command',
  'file_path',
  'path',
  'target_file',
  'description',
  'subagent_type',
];
const MAX_FIELD_CHARS = 2_000;

const str = (v: unknown, max = MAX_FIELD_CHARS): string | undefined =>
  typeof v === 'string' ? v.slice(0, max) : undefined;

/** The fields the office uses, and nothing else. */
export function pickCursorFields(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const put = (key: string, value: unknown) => {
    if (value !== undefined) out[key] = value;
  };
  put('hook_event_name', str(raw.hook_event_name, 64));
  put('conversation_id', str(raw.conversation_id, 128));
  put('session_id', str(raw.session_id, 128));
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [];
  put('workspace_root', str(roots[0]));
  put('cwd', str(raw.cwd));
  put('transcript_path', str(raw.transcript_path));
  put('tool_name', str(raw.tool_name, 64));
  put('tool_use_id', str(raw.tool_use_id, 256));
  if (raw.is_interrupt === true) out.is_interrupt = true;
  // Not error_message: it can quote command output or file text.
  const input = raw.tool_input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const picked: Record<string, string> = {};
    for (const k of INPUT_FIELDS) {
      const v = str((input as Record<string, unknown>)[k]);
      if (v !== undefined) picked[k] = v;
    }
    out.tool_input = picked;
  }
  return out;
}
