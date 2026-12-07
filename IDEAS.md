# Ideas backlog

Features from the first Agent Lens prototype (Next.js, isometric SVG, Dec 2026) that are **not** in the Agent Office brief yet. The prototype code is kept in git as tag `archive/agent-lens-2.5d` for reference. Each idea is a candidate, not a commitment.

## Agents that challenge you and each other (the core goal)

- **Debate kit.** A command that writes `.claude/agents/` + a CLAUDE.md rule so that, per domain, two agents (e.g. 2 backend) plan the same task independently, then attack each other's plan; the lead merges and brings real disagreements to the owner as a choice. Built on Claude Code agent teams (peer messaging) where available, subagents otherwise.
- **HQ / "thinkers" room.** A central room for the lead and thinker agents, team rooms around it. The thinker challenges the owner's prompt before anything is delegated.
- ✅ Built (phase 12, in the team kit). **"Go further" role.** Reads the prompt and answers: what's missing, what wasn't asked but should be, what would make the result better.
- ✅ Built (phase 12): `pixel-agents init-team`. **Team kit command.** One command adds a ready set of specialist subagents (thinker, backend-dev, frontend-dev, ops-engineer, code-reviewer, test-writer) and their teams to a repo, append-only, never overwriting the owner's edits, refusing symlinks.

## Talking to agents (control: opt-in, off by default, owner only)

- **Answer from the office.** Permission requests (Allow/Deny), AskUserQuestion (choice cards: pick, edit, or "Other"), and end-of-turn messages ("keep going with…") answered from the UI through waiting HTTP hooks: `PermissionRequest`, `PreToolUse` for AskUserQuestion (allow + `updatedInput.answers`), `Stop`/`SubagentStop` (`decision: "block"` + `reason`). No answer before the timeout → Claude Code falls back to its own prompt.
- Safety rules that worked: Allow only when the owner sees the exact input (nothing redacted, cut, or hidden characters); answers need a reply key held by the owner's browser; never from remote viewers; audit table; global "pause replies"; presence heartbeat so hooks don't wait when nobody is watching.
- **Main chat that dispatches.** One chat box; `@agent` routes a message to that agent (delivered at its next turn end).
- **Per-agent chat view.** Conversation from the transcript as a chat, auto-scroll to the bottom unless the owner is reading higher up.

## Office radio

- **YouTube Music playlist doesn't play yet** (owner, 2026-12-07). The setting and the embedded player are in (01d6588) but nothing plays. Check: the embed's error (videoseries + list from music.youtube.com links, auto-generated "RD…"/"OLAK…" lists, signed-out browser), autoplay policy, and whether YouTube Music-only playlists embed at all.

## Following the work

- ✅ Built (phase 12, board option). **Follow mode.** The camera follows the work room to room (handoffs, newest activity).
- ✅ Built (phase 12, board option). **Board view.** Kanban columns per status next to the office view.
- **Verdict guess.** PASS/FAIL guessed from a reviewer's last message (with negation handling), labelled "guessed".
- ✅ Built (phase 12, board marker). **Stuck detection.** Running with no event for N seconds (default 120) → "maybe stuck".

## From the owner, 2026-12-05

- **Talk to the lead from the office (opt-in, `--allow-control`).** A chat box that sends a message to the lead as its next prompt (or at the end of its turn via a waiting Stop hook). Pictures: drag/drop or paste into the chat, saved locally (e.g. `<project>/.agent-office/uploads/`), and the message tells the lead the file path; Claude Code can read images from a path. Claude Code itself stays the main place to talk (pictures, links, everything as usual).
- **Debate room.** Agents in a challenge loop (debate kit, review rounds) walk to the Debate room while they argue, so the owner can watch the debate before being asked for feedback.
- **Scheduler room.** Shows which scheduled agents exist and when each triggers next (sources to verify: Claude Code desktop scheduled tasks, cloud routines, local cron/launchd); each scheduled run appears as a character when it starts.

## Later

- **Browser desk.** Agents using a browser tool (Claude in Chrome, Playwright MCP) get a desk; show the pages they visited.
- ✅ Built (2026-12-07, watch only). **Cursor agents** in the office via Cursor's hooks. Next: answer Cursor's approval prompts from the board; launch `agent` from the + button.
- **Remote and scheduled agents' office.** Scheduled local runs report like any session; cloud sessions can't reach 127.0.0.1, needs another path (e.g. the owner's tailnet) — verify first.
- **3D office view** fed by the same state.

## Facts verified while building the prototype (Claude Code 2.1.331, Dec 2026)

- Hook payloads: `agent_id`/`agent_type` on tool events inside subagents (absent = lead); no `parent_agent_id`; no tokens. `SubagentStop` has `agent_transcript_path` and `last_assistant_message`.
- Custom subagents may run in the background: the `Agent` tool can finish before `SubagentStart` fires. Results come back as `<task-notification>` prompts.
- Transcripts: `~/.claude/projects/<project>/<session>.jsonl`, subagents in `<session>/subagents/agent-<id>.jsonl`. Usage is per assistant entry; dedupe by `requestId`; cache writes split into 5m / 1h. `thinking` text was empty. Skip `<synthetic>` entries. Format is not a stable contract: read user/assistant entries only, fail soft, only under `~/.claude/projects`.
- AskUserQuestion is not offered in `claude -p`, even with a hook: test answers in an interactive session.
- Colour checks that worked: WCAG contrast + OKLab distance + Viénot colour-blindness simulation; suggested palette `#0072B2 #D55E00 #009E73 #CC79A7 #A0522D` (Okabe-Ito based), outlines when graphic contrast < 2.
