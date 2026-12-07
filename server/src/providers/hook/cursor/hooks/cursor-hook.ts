// Cursor hook (watch only): forwards an allowlisted copy of each event to every live office on
// this machine. Prints nothing and always exits 0, so it can never block or change Cursor.

import { HOOK_API_PREFIX } from '../../../../constants.js';
import { liveServers, postToServer } from '../../claude/hooks/serverRegistry.js';
import { pickCursorFields } from '../cursorPayload.js';

/** Short: Cursor waits for this script, and the office is on this machine. */
const POST_TIMEOUT_MS = 500;

async function main(): Promise<void> {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(input);
  } catch {
    return;
  }
  const body = JSON.stringify(pickCursorFields(data));
  const label = `cursor event=${String(data.hook_event_name ?? '?')}`;
  const debug = () => {};
  const servers = liveServers(debug, label);
  if (!servers) return;
  await Promise.all(
    servers.map((server) =>
      postToServer(server, {
        path: `${HOOK_API_PREFIX}/cursor`,
        body,
        label,
        debug,
        timeoutMs: POST_TIMEOUT_MS,
      }),
    ),
  );
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
