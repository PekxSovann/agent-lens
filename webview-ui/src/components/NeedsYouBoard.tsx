import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { ChatMessage, ReplyPending, ScheduleList } from '../../../core/src/messages.js';
import {
  BOARD_COLUMNS_KEY,
  BOARD_COLUMNS_MAX_WIDTH_PX,
  STAMP_FAIL_FILL,
  STAMP_PASS_FILL,
  STAMP_TEXT,
} from '../constants.js';
import { roundText, roundWarns, stampLabel, stampText } from '../office/challenges.js';
import {
  BOARD_SECTIONS,
  type BoardBucket,
  type BoardRow,
  type boardTokenTotals,
  type DebateLine,
  debateText,
  formatSince,
  formatTokens,
  nextRunText,
  quietText,
  SCHEDULE_SOURCE,
  tokensLabel,
  totalTokens,
} from './board.js';
import type { ChatSendPayload } from './ChatComposer.js';
import { ChatToggle } from './ChatToggle.js';
import { cardsByRow, toolErrorLabel, toolErrorText } from './replies.js';
import { ReplyCard, type ReplyCardAction } from './ReplyCard.js';
import { Button } from './ui/Button.js';
import { PixelIcon } from './ui/PixelIcon.js';

/** How often the "time since" texts refresh. */
const SINCE_TICK_MS = 30_000;

interface NeedsYouBoardProps {
  sections: Record<BoardBucket, BoardRow[]>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A row pressed: select its character (and what a card click does). */
  onSelect: (row: BoardRow) => void;
  /** Phone layout: the panel opens below the buttons, across the screen. */
  mobile?: boolean;
  /** The summary line's token totals (boardTokenTotals). */
  tokenTotals: ReturnType<typeof boardTokenTotals>;
  /** Board option: token counts next to the office badges (persisted). */
  showTokens: boolean;
  onShowTokensChange: (show: boolean) => void;
  /** Board option: the camera follows whoever starts work (off on a manual pan). */
  followWork?: boolean;
  onFollowWorkChange?: (on: boolean) => void;
  /** Answer cards (only a tokened office of a --allow-control server gets any). */
  replyCards?: ReplyPending[];
  onReplyAction?: (action: ReplyCardAction) => void;
  /** Chat to the lead (--allow-control only): absent = no composer. */
  chatMessages?: ChatMessage[];
  onChatSend?: (payload: ChatSendPayload) => void;
  /** One Debate line per running debate (debateLines). */
  debates?: DebateLine[];
  /** Scheduled agents found locally: only a tokened office gets them (null: none sent). */
  schedules?: ScheduleList | null;
  /** When an agent last sent news (any agent or sub-agent message under its id). */
  activityAt?: (id: number) => number | undefined;
}

const SECTION_TEXT: Record<BoardBucket, string> = {
  needsYou: 'text-status-permission',
  working: 'text-status-active',
  done: 'text-text',
  ended: 'text-text-muted',
};

/**
 * The "Needs you" sign (shown while someone waits on the owner), the Board toggle, and
 * the board itself: every agent in Needs you / Working / Done / Ended. Read-only: a row
 * only selects its character. Each section has an icon and a title, never colour alone.
 */
export function NeedsYouBoard({
  sections,
  open,
  onOpenChange,
  onSelect,
  mobile = false,
  tokenTotals: totals,
  showTokens,
  onShowTokensChange,
  followWork = false,
  onFollowWorkChange,
  replyCards = [],
  onReplyAction,
  chatMessages = [],
  onChatSend,
  debates = [],
  schedules = null,
  activityAt,
}: NeedsYouBoardProps) {
  const [now, setNow] = useState(() => Date.now());
  const [cleared, setCleared] = useState<ReadonlySet<string>>(new Set());
  const [columnsPref, setColumnsPref] = useState(storedColumns);
  // Kanban columns need the width: the phone keeps the list.
  const columns = columnsPref && !mobile;
  // Columns: the panel's left edge inside the office (the toolbar column widens with the
  // "needs you" sign), so its width ends inside the office, never under its clipped edge.
  const [panelInset, setPanelInset] = useState(0);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), SINCE_TICK_MS);
    return () => clearInterval(t);
  }, []);

  // Opened: focus moves into the panel, so Escape (and Tab) work from there at once.
  useEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open]);

  const sinceOf = (row: BoardRow): number => row.since ?? now;

  const needing = sections.needsYou.filter((r) => !r.child);
  const n = needing.length;
  const cards = cardsByRow(Object.values(sections).flat(), replyCards);
  const c = [...cards.values()].reduce((sum, list) => sum + list.length, 0);
  const rowLabel = new Map(
    Object.values(sections)
      .flat()
      .map((r) => [r.key, r.label]),
  );
  const announce =
    n === 0
      ? ''
      : `${n} ${n === 1 ? 'agent needs' : 'agents need'} you` +
        (c > 0 ? `, ${c} ${c === 1 ? 'card' : 'cards'} to answer on the board` : '');
  const onAction = (action: ReplyCardAction) => {
    onReplyAction?.(action);
    // The card goes away once the server confirms: keep focus in the board.
    panelRef.current?.focus();
  };
  const ended = sections.ended.filter((r) => !cleared.has(r.key));
  const liveRow = (id: number) =>
    Object.values(sections)
      .flat()
      .find((r) => !r.child && r.id === id && r.bucket !== 'ended' && r.selectable);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !columns || !panel) return;
    const office = panel.parentElement?.closest('.\\@container');
    if (office) {
      setPanelInset(panel.getBoundingClientRect().left - office.getBoundingClientRect().left);
    }
  }, [open, columns, n, c]);

  const close = () => {
    onOpenChange(false);
    toggleRef.current?.focus();
  };
  const onEscape = (e: { key: string; stopPropagation: () => void }) => {
    if (e.key === 'Escape' && open) {
      e.stopPropagation();
      close();
    }
  };

  return (
    <>
      <span className="sr-only" aria-live="polite">
        {announce}
      </span>
      <Button
        ref={toggleRef}
        size="sm"
        variant={open ? 'active' : 'default'}
        className="border-border! shadow-pixel mt-4 h-40"
        aria-expanded={open}
        aria-controls={open ? 'needs-you-board' : undefined}
        onClick={() => onOpenChange(!open)}
        onKeyDown={onEscape}
        title={open ? 'Hide the board' : 'Show who needs you, who works, who is done'}
      >
        Board
      </Button>
      {n > 0 && (
        <Button
          size="sm"
          className="border-status-permission! shadow-pixel h-40 whitespace-nowrap"
          onClick={() => (open ? onSelect(needing[0]) : onOpenChange(true))}
          title={open ? 'Go to the first agent waiting on you' : 'Open the board'}
          data-testid="needs-you-sign"
        >
          <span className="inline-flex items-center gap-6">
            <PixelIcon name="warning" />
            {n} need{n === 1 ? 's' : ''} you
            {c > 0 && ` · ${c} to answer`}
          </span>
        </Button>
      )}
      {open && (
        <section
          id="needs-you-board"
          ref={panelRef}
          tabIndex={-1}
          aria-label="Agents board"
          data-testid="needs-you-board"
          className={`absolute max-h-[75vh] overflow-y-auto bg-bg-dark border-2 border-border shadow-pixel p-8 flex flex-col gap-8 focus-visible:outline-2 focus-visible:outline-accent-bright ${
            mobile
              ? 'left-0 top-full mt-8 w-[calc(100vw-16px)]'
              : columns
                ? 'left-full top-0 ml-8'
                : 'left-full top-0 ml-8 w-320'
          }`}
          style={
            columns
              ? {
                  width: `min(${BOARD_COLUMNS_MAX_WIDTH_PX}px, calc(100cqw - ${panelInset + 8}px))`,
                }
              : undefined
          }
          onKeyDown={onEscape}
        >
          {debates.map((debate) => (
            <button
              key={debate.leadId}
              type="button"
              className={`w-full text-left px-6 py-2 border-2 text-sm ${
                debate.waiting ? 'border-status-permission' : 'border-border'
              } ${debate.first ? 'cursor-pointer hover:bg-btn-hover focus-visible:outline-2 focus-visible:outline-accent-bright' : ''}`}
              disabled={!debate.first}
              onClick={() => debate.first && onSelect(debate.first)}
              title={debate.first ? 'Follow the first agent in the debate' : undefined}
              data-testid="board-debate"
            >
              <span aria-hidden="true">{debate.waiting ? '⚠ ' : '🗣 '}</span>
              {debateText(debate, now)}
            </button>
          ))}
          <div className="flex flex-col gap-2 text-sm" data-testid="board-tokens">
            {totals && (
              <p
                className="m-0 text-text-muted"
                title={`${tokensLabel(totals.all)}. Estimated from the transcripts. Your plan's 5-hour and weekly limits are on the usage bars.`}
              >
                Tokens (estimated): all {formatTokens(totalTokens(totals.all))}
                {totals.teams.map((t) => (
                  <span key={t.team} title={`${t.team}: ${tokensLabel(t.tokens)}`}>
                    {' · '}
                    {t.team} {formatTokens(totalTokens(t.tokens))}
                  </span>
                ))}
                <span className="sr-only">
                  {`. All agents: ${tokensLabel(totals.all)}`}
                  {totals.teams.map((t) => `. ${t.team}: ${tokensLabel(t.tokens)}`).join('')}
                </span>
              </p>
            )}
            <label className="flex items-center gap-6 cursor-pointer">
              <input
                type="checkbox"
                checked={showTokens}
                onChange={(e) => onShowTokensChange(e.target.checked)}
              />
              Show tokens in the office
            </label>
            {onFollowWorkChange && (
              <label className="flex items-center gap-6 cursor-pointer">
                <input
                  type="checkbox"
                  checked={followWork}
                  onChange={(e) => onFollowWorkChange(e.target.checked)}
                />
                Follow the work (camera moves to whoever starts a task; panning stops it)
              </label>
            )}
            {!mobile && (
              <label className="flex items-center gap-6 cursor-pointer">
                <input
                  type="checkbox"
                  checked={columnsPref}
                  onChange={(e) => {
                    setColumnsPref(e.target.checked);
                    storeColumns(e.target.checked);
                  }}
                  data-testid="board-columns-toggle"
                />
                Columns (kanban view)
              </label>
            )}
          </div>
          <div
            className={
              columns
                ? 'grid grid-cols-[repeat(4,minmax(200px,1fr))] gap-8 items-start overflow-x-auto'
                : 'flex flex-col gap-8'
            }
            data-testid="board-sections"
            data-layout={columns ? 'columns' : 'list'}
          >
            {BOARD_SECTIONS.map(({ bucket, title, icon }) => {
              const rows = bucket === 'ended' ? ended : sections[bucket];
              return (
                <div
                  key={bucket}
                  data-testid={`board-section-${bucket}`}
                  className={columns ? 'min-w-0 border-2 border-border p-4' : undefined}
                >
                  <div className="flex items-center justify-between gap-8">
                    <h2 className={`text-base m-0 ${SECTION_TEXT[bucket]}`}>
                      <span aria-hidden="true" className="inline-block w-16">
                        {icon}
                      </span>
                      {title} ({rows.filter((r) => !r.child).length})
                    </h2>
                    {bucket === 'ended' && rows.length > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setCleared(new Set([...cleared, ...rows.map((r) => r.key)]))}
                      >
                        Clear
                      </Button>
                    )}
                  </div>
                  {rows.length === 0 ? (
                    <p className="text-sm text-text-muted m-0 pl-16">Nobody</p>
                  ) : (
                    <ul className="list-none m-0 p-0 flex flex-col gap-2">
                      {rows.map((row) => (
                        <li key={row.key} className={row.child ? 'pl-24' : ''}>
                          <BoardRowView
                            row={row}
                            since={formatSince(sinceOf(row), now)}
                            quiet={quietText(row, activityAt?.(row.id), now)}
                            onSelect={onSelect}
                          />
                          {onReplyAction &&
                            cards
                              .get(row.key)
                              ?.map((card) => (
                                <ReplyCard
                                  key={card.id}
                                  card={card}
                                  who={rowLabel.get(row.key) ?? 'An agent'}
                                  onAction={onAction}
                                />
                              ))}
                          {onChatSend && !row.child && !row.watchOnly && row.bucket !== 'ended' && (
                            <ChatToggle
                              agentId={row.id}
                              who={row.label}
                              messages={chatMessages.filter((m) => m.agentId === row.id)}
                              onSend={onChatSend}
                            />
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
          {schedules && (
            <div data-testid="board-section-scheduled">
              <h2 className="text-base m-0 text-text">
                <span aria-hidden="true" className="inline-block w-16">
                  ⏰
                </span>
                Scheduled ({schedules.items.length})
              </h2>
              {schedules.items.length === 0 ? (
                <p className="text-sm text-text-muted m-0 pl-16">
                  No scheduled agents found on this computer
                </p>
              ) : (
                <ul className="list-none m-0 p-0 flex flex-col gap-2 text-sm">
                  {schedules.items.map((item) => {
                    const source = SCHEDULE_SOURCE[item.source];
                    const row = item.running === undefined ? undefined : liveRow(item.running);
                    return (
                      <li key={item.id} className="px-6 py-2 border-2 border-border">
                        <div className="flex items-center justify-between gap-8">
                          <span>
                            <span aria-hidden="true">{source.icon} </span>
                            {item.name}
                            <span className="text-text-muted"> · {source.word}</span>
                          </span>
                          {row && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => onSelect(row)}
                              title={`Go to ${row.label}`}
                              aria-label={`Go to ${item.name}, running now`}
                            >
                              <span aria-hidden="true">▶ </span>running now
                            </Button>
                          )}
                        </div>
                        <div className="text-text-muted">{nextRunText(item, now)}</div>
                        {item.detail && <div className="text-text-muted">{item.detail}</div>}
                      </li>
                    );
                  })}
                </ul>
              )}
              {schedules.notes.map((note) => (
                <p key={note} className="text-sm text-text-muted m-0 pl-16">
                  {note}
                </p>
              ))}
            </div>
          )}
        </section>
      )}
    </>
  );
}

function BoardRowView({
  row,
  since,
  quiet,
  onSelect,
}: {
  row: BoardRow;
  since: string;
  quiet?: string;
  onSelect: (row: BoardRow) => void;
}) {
  const body = (
    <>
      <span className="flex items-center gap-6 min-w-0">
        {row.child && <span aria-hidden="true">└</span>}
        {row.badge && (
          <span className="text-xs px-4 border-2 border-border shrink-0">{row.badge}</span>
        )}
        <span className="truncate">{row.label}</span>
        <span className="ml-auto text-xs text-text-muted shrink-0">{since}</span>
      </span>
      <span className="block text-sm text-text-muted truncate">{row.detail}</span>
      {row.note && (
        <span className="block text-sm text-text-muted truncate">
          <span aria-hidden="true">💭 </span>
          <span className="sr-only">Note: </span>
          {row.note}
        </span>
      )}
      {quiet && (
        <span className="block text-sm truncate text-status-permission" data-testid="board-quiet">
          <span aria-hidden="true">⏸ </span>
          {quiet}
        </span>
      )}
      {row.toolError && (
        <span
          className="block text-sm truncate text-status-permission"
          title={toolErrorLabel(row.toolError)}
          data-testid="board-tool-error"
        >
          <span aria-hidden="true">⚠ {toolErrorText(row.toolError)}</span>
          {row.toolError.error && <span aria-hidden="true">: {row.toolError.error}</span>}
          <span className="sr-only">{toolErrorLabel(row.toolError)}</span>
        </span>
      )}
      {row.tokens && (
        <span
          className="block text-xs text-text-muted truncate"
          title={
            row.sessionTokens
              ? `Own: ${tokensLabel(row.tokens)}. With its sub-agents: ${tokensLabel(row.sessionTokens)}`
              : tokensLabel(row.tokens)
          }
          data-testid="board-row-tokens"
        >
          <span aria-hidden="true">
            {formatTokens(totalTokens(row.tokens))} tokens est.
            {row.sessionTokens && ` · session ${formatTokens(totalTokens(row.sessionTokens))}`}
          </span>
          <span className="sr-only">
            {`Estimated ${tokensLabel(row.tokens)}`}
            {row.sessionTokens && `, with its sub-agents ${tokensLabel(row.sessionTokens)}`}
          </span>
        </span>
      )}
      {row.verdict && (
        <span
          className="block text-sm truncate"
          title={stampLabel(row.verdict)}
          data-testid="board-verdict"
        >
          <span
            className="text-xs px-4 mr-6"
            style={{
              background: row.verdict.verdict === 'pass' ? STAMP_PASS_FILL : STAMP_FAIL_FILL,
              color: STAMP_TEXT,
            }}
          >
            {stampText(row.verdict)}
          </span>
          {row.verdict.evidence}
        </span>
      )}
      {row.rounds?.map((r) => (
        <span
          key={r.reviewer}
          className={`block text-xs truncate ${roundWarns(r) ? 'text-status-permission' : 'text-text-muted'}`}
          data-testid="board-rounds"
        >
          {roundWarns(r) && <span aria-hidden="true">⚠ </span>}
          {roundText(r)} · {r.reviewer}
        </span>
      ))}
    </>
  );
  const cls = 'w-full text-left px-6 py-2 border-2 border-transparent block';
  if (!row.selectable) return <div className={cls}>{body}</div>;
  return (
    <button
      type="button"
      className={`${cls} cursor-pointer hover:bg-btn-hover focus-visible:outline-2 focus-visible:outline-accent-bright`}
      onClick={() => onSelect(row)}
      data-testid="board-row"
      data-agent-id={row.id}
    >
      {body}
    </button>
  );
}

function storedColumns(): boolean {
  try {
    return localStorage.getItem(BOARD_COLUMNS_KEY) === '1';
  } catch {
    return false;
  }
}

function storeColumns(on: boolean): void {
  try {
    if (on) localStorage.setItem(BOARD_COLUMNS_KEY, '1');
    else localStorage.removeItem(BOARD_COLUMNS_KEY);
  } catch {
    // Not remembered; the toggle still works for this visit.
  }
}
