/**
 * A reviewer's verdict, read from its last message: the last `VERDICT: PASS` or
 * `VERDICT: FAIL` line wins (any case). The evidence is the rest of that line, else
 * the next non-empty line, redacted then cut: the message itself is never sent on.
 */

import type { Verdict } from '../../core/src/messages.js';
import { redact } from '../../core/src/redact.js';

export const EVIDENCE_MAX_CHARS = 120;

// Leading markdown (`**`, `#`, `>`, `-`) is allowed before the word, as reviewers format it.
const VERDICT_LINE =
  /^[\s>*#_`-]*verdict[*_`]*\s*[:=-]\s*[*_`]*\s*(pass|fail)\b[*_`]*[\s:.,;—–-]*(.*)$/i;

export function parseVerdict(text: string): { verdict: Verdict; evidence?: string } | null {
  // Only the tail can hold the last verdict; a cap keeps a huge message cheap.
  const lines = text.slice(-20_000).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = VERDICT_LINE.exec(lines[i]);
    if (!m) continue;
    const verdict = m[1].toLowerCase() as Verdict;
    const raw =
      m[2].trim() ||
      lines
        .slice(i + 1)
        .find((l) => l.trim())
        ?.trim() ||
      '';
    const clean = redact(raw);
    const evidence =
      clean.length > EVIDENCE_MAX_CHARS ? `${clean.slice(0, EVIDENCE_MAX_CHARS - 1)}…` : clean;
    return evidence ? { verdict, evidence } : { verdict };
  }
  return null;
}
