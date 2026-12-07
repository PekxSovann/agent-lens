import type { BoardRow, RecapLine } from './board.js';

interface HelperRecapProps {
  recaps: Array<{ lead: BoardRow; lines: RecapLine[]; more: number }>;
  onSelect: (row: BoardRow) => void;
  /** A lead (or one of its helpers) is selected: show every recent note, not only the latest. */
  expanded?: boolean;
}

/** Recent notes, oldest first, wrapping (the expanded recap). Spans: it sits inside a button. */
function NoteList({ notes }: { notes: string[] }) {
  return notes.map((n, i) => (
    <span key={i} className="block pl-12 text-xs text-text-muted break-words">
      <span aria-hidden="true">💭 </span>
      <span className="sr-only">Note: </span>
      {n}
    </span>
  ));
}

/**
 * What each lead's sub-agents are doing, in words: who (role · team), the task it was given,
 * and its current step. A line goes to that helper. Icons and words, never colour alone.
 */
export function HelperRecap({ recaps, onSelect, expanded = false }: HelperRecapProps) {
  if (recaps.length === 0) return null;
  return (
    <section
      aria-label="What the sub-agents are doing"
      className={`w-[360px] max-w-full ${expanded ? 'max-h-[50vh]' : 'max-h-[35vh]'} overflow-y-auto bg-bg-dark border-2 border-border p-6 flex flex-col gap-6 text-sm`}
      data-testid="helper-recap"
    >
      {recaps.map(({ lead, lines, more }) => (
        <div key={lead.key}>
          <h2 className="text-base m-0 truncate">
            {lead.label}: {lines.length + more} {lines.length + more === 1 ? 'helper' : 'helpers'}
          </h2>
          {expanded && <NoteList notes={lead.notes ?? []} />}
          <ul className="list-none m-0 p-0 flex flex-col gap-2">
            {lines.map((l) => (
              <li key={l.row.key}>
                <button
                  type="button"
                  className="w-full text-left px-4 py-1 cursor-pointer hover:bg-btn-hover focus-visible:outline-2 focus-visible:outline-accent-bright"
                  onClick={() => onSelect(l.row)}
                  title={`Go to ${l.who}: ${l.task}`}
                >
                  <span className="block truncate">
                    {l.needsYou && <span aria-hidden="true">⚠ </span>}
                    <span className="text-text-muted">{l.who}:</span> {l.task}
                  </span>
                  <span
                    className={`block truncate pl-12 ${l.needsYou ? 'text-status-permission' : 'text-text-muted'}`}
                  >
                    {l.needsYou && <span className="sr-only">Needs you: </span>}
                    now: {l.now}
                  </span>
                  {expanded ? (
                    <NoteList notes={l.notes} />
                  ) : (
                    l.note && (
                      <span className="block truncate pl-12 text-text-muted">
                        <span aria-hidden="true">💭 </span>
                        <span className="sr-only">Note: </span>
                        {l.note}
                      </span>
                    )
                  )}
                </button>
              </li>
            ))}
          </ul>
          {more > 0 && <p className="m-0 pl-4 text-text-muted">and {more} more on the board</p>}
        </div>
      ))}
    </section>
  );
}
