import * as fs from 'fs';

import type { TokenCounts } from '../../core/src/messages.js';
import type { AgentStateStore } from './agentStateStore.js';
import type { AgentState } from './types.js';

/**
 * Token totals per agent, from the usage block on each assistant transcript record.
 *
 * Unlike the context gauge (a snapshot of the newest turn) this is a running total.
 * One API response is logged as several records (one per content block) carrying the
 * same usage, so each request counts once: keyed by `requestId`, else `message.id`.
 * Synthetic records (API errors, interrupts) are not requests and are skipped.
 * Every transcript record counts toward the file's agent: sub-agents and teammates
 * have their own transcripts, watched as their own agents.
 */

/** At most one agentTokens per agent per this many ms (a busy agent logs many records a second). */
export const TOKENS_THROTTLE_MS = 1000;

const SEED_CHUNK_BYTES = 1024 * 1024;

interface UsageRecord {
  type?: string;
  requestId?: string;
  message?: {
    id?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** One record's request key and token counts, or null when it is not a countable request. */
export function usageOf(record: unknown): { key: string; tokens: TokenCounts } | null {
  const r = record as UsageRecord | null;
  if (r?.type !== 'assistant') return null;
  const message = r.message;
  const usage = message?.usage;
  if (!usage || typeof usage !== 'object' || message?.model === '<synthetic>') return null;
  const key = r.requestId ?? message?.id;
  if (typeof key !== 'string' || !key) return null;
  return {
    key,
    tokens: {
      input: n(usage.input_tokens),
      output: n(usage.output_tokens),
      cacheRead: n(usage.cache_read_input_tokens),
      cacheWrite: n(usage.cache_creation_input_tokens),
    },
  };
}

export const emptyTokens = (): TokenCounts => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
});

/** Add a record's usage to the agent's total. Returns whether the total changed. */
export function addRecordTokens(agent: AgentState, record: unknown): boolean {
  const u = usageOf(record);
  if (!u) return false;
  const counted = (agent.countedRequests ??= new Set());
  if (counted.has(u.key)) return false;
  counted.add(u.key);
  const t = (agent.tokens ??= emptyTokens());
  t.input += u.tokens.input;
  t.output += u.tokens.output;
  t.cacheRead += u.tokens.cacheRead;
  t.cacheWrite += u.tokens.cacheWrite;
  return true;
}

function sendTokens(agentId: number, agent: AgentState, agents: AgentStateStore): void {
  agent.tokensTimer = undefined;
  agent.tokensSentAt = Date.now();
  if (agent.tokens && agents.get(agentId) === agent) {
    agents.broadcast({ type: 'agentTokens', id: agentId, tokens: { ...agent.tokens } });
  }
}

/** Broadcast the agent's total now, or once the throttle window ends (one pending send at most). */
export function scheduleTokens(agentId: number, agent: AgentState, agents: AgentStateStore): void {
  if (agent.tokensTimer) return;
  const wait = (agent.tokensSentAt ?? -Infinity) + TOKENS_THROTTLE_MS - Date.now();
  if (wait <= 0) sendTokens(agentId, agent, agents);
  else agent.tokensTimer = setTimeout(() => sendTokens(agentId, agent, agents), wait);
}

/** Send a pending throttled total now (the agent is about to be removed). */
export function flushTokens(agentId: number, agent: AgentState, agents: AgentStateStore): void {
  if (!agent.tokensTimer) return;
  clearTimeout(agent.tokensTimer);
  sendTokens(agentId, agent, agents);
}

/** Fold one freshly-read transcript record into the agent's total. */
export function updateTokens(
  agentId: number,
  agent: AgentState,
  agents: AgentStateStore,
  record: unknown,
): void {
  if (addRecordTokens(agent, record)) scheduleTokens(agentId, agent, agents);
}

/** The agent now reads another transcript (/clear or a resumed session): its total
 *  starts over, and the new file's history is seeded by the next startFileWatching. */
export function resetTokens(agentId: number, agent: AgentState, agents: AgentStateStore): void {
  if (!agent.tokens) return;
  agent.tokens = emptyTokens();
  agent.countedRequests = new Set();
  agent.subagentTokens = undefined;
  scheduleTokens(agentId, agent, agents);
}

/**
 * Count what was written before watching started. Agents adopted or restored
 * mid-session start reading at end-of-file, so without this their total would
 * be only what came after the server started. Read once per file, async in 1 MB
 * chunks with a turn of the event loop between them (transcripts reach hundreds
 * of MB), parsing only lines that carry a usage block. Lines the live parser reads
 * meanwhile are counted once thanks to the request keys. Stops if the agent is
 * removed or moves to another file.
 */
export async function seedTokens(agentId: number, agents: AgentStateStore): Promise<void> {
  const agent = agents.get(agentId);
  if (!agent?.jsonlFile || agent.tokensSeededFile === agent.jsonlFile) return;
  const file = agent.jsonlFile;
  const end = agent.fileOffset;
  agent.tokensSeededFile = file;
  if (end <= 0) return;
  const current = () => agents.get(agentId) === agent && agent.jsonlFile === file;
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(SEED_CHUNK_BYTES);
    let pos = 0;
    // A line's pieces until its newline: one record can span many chunks, and
    // re-joining it to every new chunk would copy it again each time.
    let pending: string[] = [];
    while (pos < end) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, end - pos), pos);
      if (bytesRead <= 0 || !current()) break;
      pos += bytesRead;
      const text = buf.toString('utf8', 0, bytesRead);
      const lastNl = text.lastIndexOf('\n');
      if (lastNl < 0) {
        pending.push(text);
      } else {
        const lines = (pending.join('') + text.slice(0, lastNl)).split('\n');
        pending = [text.slice(lastNl + 1)];
        for (const line of lines) seedLine(agent, line);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (current()) seedLine(agent, pending.join(''));
  } catch {
    return; // unreadable transcript: the stream still counts what comes next
  } finally {
    await fh?.close().catch(() => undefined);
  }
  if (current() && agent.tokens) scheduleTokens(agentId, agent, agents);
}

function seedLine(agent: AgentState, line: string): void {
  if (!line.includes('"usage"')) return;
  try {
    addRecordTokens(agent, JSON.parse(line));
  } catch {
    // a torn or foreign line: skip it
  }
}
