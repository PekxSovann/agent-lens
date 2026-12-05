import { useEffect, useId, useState } from 'react';

import type { ReplyPending, ReplyQuestionAnswer } from '../../../core/src/messages.js';
import {
  draftAnswer,
  emptyDraft,
  formatCountdown,
  pickOption,
  type QuestionDraft,
} from './replies.js';
import { Button } from './ui/Button.js';

/** What a card sends (replyAnswer / replyRelease), without the type. */
export type ReplyCardAction =
  | {
      kind: 'answer';
      id: string;
      behavior?: 'allow' | 'deny';
      message?: string;
      answers?: ReplyQuestionAnswer[];
    }
  | { kind: 'release'; id: string };

interface ReplyCardProps {
  card: ReplyPending;
  /** The agent (or sub-agent) it is for, as its board row names it. */
  who: string;
  onAction: (action: ReplyCardAction) => void;
}

const MAX_TEXT = 4000;
const inputCls =
  'w-full bg-bg border-2 border-border px-4 py-1 text-sm text-text focus-visible:outline-2 focus-visible:outline-accent-bright';

/**
 * An answer card under a Needs-you row: a permission prompt (Allow once / Deny with a
 * message) or an AskUserQuestion (pick, multi-select, edit, Other), a countdown to when
 * the terminal takes over, and "Answer in the terminal". Everything is a real form
 * control with a label; state is told in words, never colour alone.
 */
export function ReplyCard({ card, who, onAction }: ReplyCardProps) {
  const uid = useId();
  const [now, setNow] = useState(() => Date.now());
  // Sent and waiting for the server; a resend of the card (refused answer) re-enables it.
  const [sent, setSent] = useState(false);
  const [denyMessage, setDenyMessage] = useState('');
  const questions = card.questions ?? [];
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => questions.map(emptyDraft));

  useEffect(() => setSent(false), [card]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const send = (action: ReplyCardAction) => {
    setSent(true);
    onAction(action);
  };
  const release = (
    <Button
      size="sm"
      variant={sent ? 'disabled' : 'ghost'}
      disabled={sent}
      onClick={() => send({ kind: 'release', id: card.id })}
      title="Claude Code asks in its terminal instead, right away"
    >
      Answer in the terminal
    </Button>
  );
  const countdown = (
    <span
      className="text-xs text-text-muted shrink-0"
      title="Then Claude Code asks in its terminal"
    >
      {formatCountdown(card.expiresAt, now)}
    </span>
  );

  if (card.kind === 'permission') {
    return (
      <section
        aria-label={`Permission for ${who}: ${card.tool ?? 'a tool'}`}
        className="border-2 border-status-permission bg-bg p-6 flex flex-col gap-4"
        data-testid="reply-card"
        data-kind="permission"
      >
        <div className="flex items-center gap-6">
          <span aria-hidden="true">?</span>
          {/* Never cut: the tool name is part of what Allow approves. */}
          <strong className="break-all">
            {who} wants to run {card.tool ?? 'a tool'}
          </strong>
          <span className="ml-auto">{countdown}</span>
        </div>
        <pre
          tabIndex={0}
          aria-label="Tool input"
          className="m-0 max-h-160 overflow-auto whitespace-pre-wrap break-words font-mono text-xs bg-bg-dark border-2 border-border p-4 focus-visible:outline-2 focus-visible:outline-accent-bright"
          data-testid="reply-input"
        >
          {card.input}
        </pre>
        {!card.exact && (
          <p className="m-0 text-xs" id={`${uid}-why`} data-testid="reply-not-exact">
            <span aria-hidden="true">⚠ </span>
            Allow is off: part of this input is hidden here (a secret was redacted, it was too long,
            or it has invisible characters). Deny, or answer in the terminal to see it all.
          </p>
        )}
        <label className="text-xs text-text-muted" htmlFor={`${uid}-msg`}>
          Message to Claude if you deny (optional)
        </label>
        <textarea
          id={`${uid}-msg`}
          className={inputCls}
          rows={2}
          maxLength={MAX_TEXT}
          value={denyMessage}
          onChange={(e) => setDenyMessage(e.target.value)}
        />
        <div className="flex flex-wrap gap-6">
          <Button
            size="sm"
            variant={!card.exact || sent ? 'disabled' : 'accent'}
            disabled={!card.exact || sent}
            aria-describedby={card.exact ? undefined : `${uid}-why`}
            onClick={() => send({ kind: 'answer', id: card.id, behavior: 'allow' })}
            data-testid="reply-allow"
          >
            Allow once
          </Button>
          <Button
            size="sm"
            variant={sent ? 'disabled' : 'default'}
            disabled={sent}
            onClick={() =>
              send({
                kind: 'answer',
                id: card.id,
                behavior: 'deny',
                ...(denyMessage.trim() ? { message: denyMessage.trim() } : {}),
              })
            }
            data-testid="reply-deny"
          >
            Deny
          </Button>
          {release}
        </div>
      </section>
    );
  }

  const answers = questions.map((q, i) => draftAnswer(q, drafts[i] ?? emptyDraft()));
  const complete = answers.every((a) => a !== null);
  const setDraft = (i: number, d: QuestionDraft) =>
    setDrafts((prev) => prev.map((x, j) => (j === i ? d : x)));

  return (
    <section
      aria-label={`Question from ${who}`}
      className="border-2 border-status-permission bg-bg p-6 flex flex-col gap-6"
      data-testid="reply-card"
      data-kind="question"
    >
      <div className="flex items-center gap-6">
        <span aria-hidden="true">?</span>
        <strong className="truncate">{who} asks</strong>
        <span className="ml-auto">{countdown}</span>
      </div>
      {questions.map((q, qi) => {
        const d = drafts[qi] ?? emptyDraft();
        const name = `${uid}-q${qi}`;
        const type = q.multiSelect ? 'checkbox' : 'radio';
        return (
          <fieldset key={qi} className="border-2 border-border m-0 p-4 flex flex-col gap-2">
            <legend className="px-2 text-sm">
              {q.header && (
                <span className="text-xs px-4 mr-4 border-2 border-border">{q.header}</span>
              )}
              {q.question}
              {q.multiSelect && <span className="text-xs text-text-muted"> (pick any)</span>}
            </legend>
            {q.options.map((o, oi) => {
              const picked = d.picked.includes(oi);
              return (
                <div key={oi} className="flex flex-col gap-1">
                  <label className="flex items-start gap-6 cursor-pointer">
                    <input
                      type={type}
                      name={name}
                      checked={picked}
                      onChange={() => setDraft(qi, pickOption(q, d, oi))}
                    />
                    <span>
                      {o.label}
                      {o.description && (
                        <span className="block text-xs text-text-muted">{o.description}</span>
                      )}
                    </span>
                  </label>
                  {picked && (
                    <input
                      className={`${inputCls} ml-20`}
                      aria-label={`Answer text for "${o.label}" (edit it if you like)`}
                      maxLength={MAX_TEXT}
                      value={d.edits[oi] ?? o.label}
                      onChange={(e) =>
                        setDraft(qi, { ...d, edits: { ...d.edits, [oi]: e.target.value } })
                      }
                    />
                  )}
                </div>
              );
            })}
            <label className="flex items-center gap-6 cursor-pointer">
              <input
                type={type}
                name={name}
                checked={d.other}
                onChange={() => setDraft(qi, pickOption(q, d, -1))}
              />
              Other
            </label>
            {d.other && (
              <input
                className={`${inputCls} ml-20`}
                aria-label="Your own answer"
                maxLength={MAX_TEXT}
                value={d.otherText}
                onChange={(e) => setDraft(qi, { ...d, otherText: e.target.value })}
              />
            )}
          </fieldset>
        );
      })}
      <div className="flex flex-wrap gap-6">
        <Button
          size="sm"
          variant={!complete || sent ? 'disabled' : 'accent'}
          disabled={!complete || sent}
          title={complete ? undefined : 'Answer every question first'}
          onClick={() =>
            send({ kind: 'answer', id: card.id, answers: answers as ReplyQuestionAnswer[] })
          }
          data-testid="reply-send"
        >
          Send {questions.length > 1 ? 'answers' : 'answer'}
        </Button>
        {release}
      </div>
    </section>
  );
}
