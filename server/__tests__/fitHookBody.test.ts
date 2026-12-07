import { describe, expect, it } from 'vitest';

import { MAX_HOOK_BODY_SIZE } from '../src/constants.js';
import { fitHookBody } from '../src/providers/hook/claude/hooks/fitHookBody.js';

const big = (n: number, ch = 'x') => ch.repeat(n);

describe('fitHookBody', () => {
  it('leaves an event that fits untouched', () => {
    const data = { hook_event_name: 'PreToolUse', tool_input: { command: 'ls' } };
    expect(fitHookBody(data, MAX_HOOK_BODY_SIZE)).toBe(JSON.stringify(data));
  });

  it('drops tool_response and keeps the start of long inputs within the limit', () => {
    const data = {
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: '/p/a.ts', content: big(200_000) },
      tool_response: { content: big(200_000) },
    };
    const body = fitHookBody(data, MAX_HOOK_BODY_SIZE);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_HOOK_BODY_SIZE);
    const out = JSON.parse(body);
    expect(out.tool_response).toBeUndefined();
    expect(out.tool_input.file_path).toBe('/p/a.ts');
    expect(out.tool_name).toBe('Write');
    expect(out.pixel_agents_trimmed).toBe(true);
  });

  it("keeps the end of a final message (a reviewer's verdict)", () => {
    const data = {
      hook_event_name: 'SubagentStop',
      last_assistant_message: `${big(100_000)}\nVERDICT: PASS`,
    };
    const out = JSON.parse(fitHookBody(data, MAX_HOOK_BODY_SIZE));
    expect(out.last_assistant_message.endsWith('VERDICT: PASS')).toBe(true);
  });

  it('fits even many long fields and multi-byte text', () => {
    const edits = Array.from({ length: 60 }, () => ({
      old_string: big(5_000, 'é'),
      new_string: big(5_000, '日'),
    }));
    const body = fitHookBody(
      { hook_event_name: 'PreToolUse', tool_input: { edits } },
      MAX_HOOK_BODY_SIZE,
    );
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_HOOK_BODY_SIZE);
  });
});
