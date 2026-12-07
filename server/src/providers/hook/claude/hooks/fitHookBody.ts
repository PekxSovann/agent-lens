// A hook event over the server's body limit used to be refused (413) and lost: a Write of a
// big file, a Read's tool_response. The office only needs the event's shape, so an oversized
// event is trimmed before it is posted. Answer cards never use this: they need the exact input.

/** Kept of each long string, tried in turn: the start (a command, a path) or, for a final
 *  message, the end. Many long fields (a big MultiEdit) need the smaller cut. */
const KEEP_STEPS = [2_000, 200];
/** Marks a trimmed event (data for diagnostics; nothing relies on it). */
const TRIMMED = 'pixel_agents_trimmed';
/** Final messages end with what the office reads (a reviewer's `VERDICT: PASS`). */
const TAIL_FIELDS = new Set(['last_assistant_message']);

function trimStrings(value: unknown, keep: number, keepTail: boolean): unknown {
  if (typeof value === 'string') {
    if (value.length <= keep) return value;
    return keepTail ? `…${value.slice(-keep)}` : `${value.slice(0, keep)}…`;
  }
  if (Array.isArray(value)) return value.map((v) => trimStrings(v, keep, keepTail));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        trimStrings(v, keep, keepTail || TAIL_FIELDS.has(k)),
      ]),
    );
  }
  return value;
}

/** The event as JSON within `limit` bytes when it can be: unchanged if it fits. */
export function fitHookBody(data: Record<string, unknown>, limit: number): string {
  const body = JSON.stringify(data);
  if (Buffer.byteLength(body) <= limit) return body;
  // tool_response is never read by the office (it is the tool's output).
  const { tool_response: _dropped, ...rest } = data;
  for (const keep of KEEP_STEPS) {
    const trimmed = JSON.stringify({
      ...(trimStrings(rest, keep, false) as object),
      [TRIMMED]: true,
    });
    if (Buffer.byteLength(trimmed) <= limit) return trimmed;
  }
  // Still too big (thousands of fields): the event without its input still moves the office.
  const { tool_input: _input, ...bare } = rest;
  return JSON.stringify({
    ...(trimStrings(bare, KEEP_STEPS[1], false) as object),
    [TRIMMED]: true,
  });
}
