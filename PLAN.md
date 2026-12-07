# Agent Office – PLAN

Fork of Pixel Agents into a virtual office where a dev team sees what Claude Code agents and subagents are doing, organised in **teams of specialists** that build and challenge each other. Brief: Notion "Agent Office – Pixel Agents fork (ship by Fri 11 Dec)". Findings behind this plan: [AUDIT.md](AUDIT.md). Ideas not in the brief: [IDEAS.md](IDEAS.md).

## Decisions (owner, 2026-12-05)

- Repo: `PekxSovann/agent-lens` (GitHub fork of pixel-agents), local `~/Perso/agent-lens`. Old Next.js prototype kept only as tag `archive/agent-lens-2.5d`. `upstream` remote = pixel-agents-hq.
- Ship the **standalone CLI** only; leave the VS Code adapter as upstream has it (it must still compile and pass tests).
- Agent teams enabled only in the scratch project `~/Perso/agent-office-sandbox`. Windows: unit tests for paths only this week.
- No day-by-day schedule: phases in order, as far as possible.

## Defaults I chose (say if wrong)

- **Hooks stay upstream's**: one command hook in the global `~/.claude/settings.json`, installed only after the owner approves it in the browser. Per-project hooks would mean a second installer to maintain against upstream.
- **"Team" = specialty** (Backend, Frontend, Reviewers…). A team groups subagent types and teammate names; Claude's "agent team" (a lead's teammates) keeps its name and can span several of our teams.
- **Team rooms = upstream Areas.** A team maps to Area labels like a Directory already does; the team mapping wins over the Directory mapping.
- **Read-only = no agent control.** Launching, resuming, closing agents, the terminal and bypass-permissions need `--allow-control`. Still allowed with the token: the one-time, consented hook / usage-bar install in `~/.claude/settings.json`, and layout, character, Directory and Area edits (only `~/.pixel-agents`).
- Config in `~/.pixel-agents/config.json` next to `areaMappings`, plus an optional `agentoffice.config.json` in a project to share teams with the dev team.

## Phases

| #   | What                                                                                                                                                                                                                                                                                                                                           | Done when                                                                                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | Fork, run, audit, this plan                                                                                                                                                                                                                                                                                                                    | AUDIT.md + PLAN.md; tests green ✅                                                                                                                                                                                                      |
| 1   | **Security baseline**: `--allow-control` (off), token on every `/ws` + Host allow-list (`--public-view` opt-in), `redact()` on hook payloads, tool labels, titles and a last pass on broadcast, no CORS, health without PID, 0600 data files                                                                                                   | ✅ 2026-12-05. Security tests: tokenless/foreign-Host sockets refused; every control message refused without the flag; fake secrets never reach a broadcast or a reconnect replay; redaction capped against ReDoS; upstream suite green |
| 2   | **Teams & colours**: teams in config (name, colour, members = agent types / teammate names, Area labels), wizard in the browser (detects `.claude/agents/`), contrast + colour-blind checks with safe suggestions, team → Area seating, role badge (lead, clarifier, explorer, builder, tester, reviewer, security) + team label on characters | ✅ 2026-12-05. Wizard saves agentoffice.config.json; badges show role + team; team Areas win seating; config reads/writes hardened against symlinks and huge files                                                                      |
| 3   | **Needs-you board + Command Center**: server-side ended record; sessions grouped Needs-you / Working / Done / Ended; Needs-you sign at the office entrance; click focuses the agent                                                                                                                                                            | ✅ 2026-12-05. Board (Needs you / Working / Done / Ended) on desktop and phone; sign "N need you"; ended record 50 entries / 24 h; awaitingInput survives reconnect                                                                     |
| 4   | **Handoffs & challenges**: document travels lead → subagent on handoff; reviewer PASS/FAIL stamp with evidence note; review-round counter (warn > 2); debate kit (agent-team prompt + `.claude/agents` for 2 backend builders + reviewer)                                                                                                      | ✅ 2026-12-05 with fake events (real agent-team run pending, owner). Handoff documents, PASS/FAIL stamps matched via sub-agent meta files, round chip warns over 2; kit in examples/challenge-kit                                       |
| 5   | **Tokens** per agent, sub-agent, teammate, team and session from transcript usage (estimated, deduplicated per request). Tokens only: the owner is on a flat subscription, so no $ costs, budgets or SQLite event history (dropped)                                                                                                            | ✅ 2026-12-05. Board rows + team totals line, `agentTokens` throttled and resent on connect, "Show tokens" chips in the office (off by default, persisted); history seeded async                                                        |
| 6   | Team mode (private network, login) + Docker bound to loopback                                                                                                                                                                                                                                                                                  | later                                                                                                                                                                                                                                   |
| 8   | **Answer cards** (opt-in `--allow-control`): Allow-once / Deny permissions and answer AskUserQuestion from the Needs-you board; failed-tool marker                                                                                                                                                                                             | ✅ 2026-12-05. Exact-input allowlist gate on the server, hook script accepts only allow/deny shapes, presence needs a visible and recently used tab, audit log. Interactive Claude Code check pending (owner)                           |
| 9   | **Debate room**: agents walk to the Debate Area while they challenge each other (teammate messages, review round ≥ 2), back when done or when the lead asks the owner                                                                                                                                                                          | ✅ 2026-12-05. One debate per lead; board line per debate; home seats kept on save; lead walks for sub-agent-only debates                                                                                                               |
| 10  | **Scheduler room**: board "Scheduled" section (Claude desktop tasks, saved /loop tasks, crontab, launchd running `claude`) with next run; opt-in `AGENT_OFFICE_SCHEDULE` marker seats a run in the Scheduler Area with a SCHEDULED badge; cloud routines noted as not visible                                                                  | ✅ 2026-12-05. Tokened offices only; cron/launchd next-run maths tested (DST, steps, lists, 0/7); bounded reads, 3 s timeouts; no entrypoint heuristic (unreliable)                                                                     |
| 12  | **Team kit + following the work**: `pixel-agents init-team` (9 specialists, a lead rule, a config matching the 9 rooms; append-only, no symlinks); board marks a working agent quiet for 2 min "maybe stuck"; "Follow the work" camera option; "Columns" kanban layout of the board                                                            | ✅ 2026-12-05. Kit, quiet marker and follow logic unit-tested                                                                                                                                                                           |
| 7   | Own intro tour (teams, Needs-you, read-only) replacing upstream's welcome; display name "TweenMe Agents" (TweenMe agreed, 2026-12-05), kept in one setting so upstream rebases stay clean; README (5-min setup), CHANGELOG, upstream PR list                                                                                                   | ✅ 2026-12-05 (CHANGELOG, own tour, name, README). Clean clone to running server: 40 s                                                                                                                                                  |

Each phase: own branch `phase-N-*`, builder + test writer + independent reviewer subagents (fresh context; correctness, security, accessibility, readability), max 2 fix rounds, commit, short demo note.

## Tests

- Unit (vitest, existing setup): redaction with realistic fake secrets, team config parsing, contrast/colour-blind checker, status grouping.
- Integration: replay recorded hook payloads + transcripts through `normalizeHookEvent` → store → expected messages (upstream has fixtures and mock-claude scenarios to build on).
- Security: listed in phase 1.
- Real sessions: subagent scenarios with `claude -p` in the sandbox; the agent-team challenge scenario needs one interactive run by the owner (teams aren't spawned in `-p`).
- CI: upstream's workflows already run lint, types, tests.

## Upstream PR candidates

Each is a separate small PR against upstream `main`; cherry-pick the files listed from the commit (the phase commits also carry fork-only changes).

- **Control switch (S1)**: `--allow-control`, every mutating message refused without it — `53ea2b0` (`server/src/clientMessageHandler.ts`, `server/src/cli.ts`, tests).
- **Token on the watch socket (S3)**: token required on every `/ws`, Host allow-list, `--public-view` opt-in — `53ea2b0` (`server/src/wsAuth.ts`, `server/src/httpServer.ts`, `httpServerWs.test.ts`).
- **Redaction (S2)**: `core/src/redact.ts` on hook payloads, tool labels, titles and broadcasts — `53ea2b0` (`redact.ts`, `redact.test.ts`, call sites).
- **CORS / health (S4)**: no reflected CORS, `/api/health` PID only with the token — `53ea2b0` (`server/src/httpServer.ts`).
- **gitleaks `useDefault`**: `.gitleaks.toml` with `[extend] useDefault = true` so the pre-commit scan runs the default rules — `53ea2b0` (`.gitleaks.toml`).
- **Symlink-safe `writeJsonAtomic`**: random `wx` temp file instead of a fixed `.tmp` a planted symlink can redirect — `5615f55` (`server/src/jsonFileWatcher.ts`).

## Risks

- Upstream moves fast (v1.7 branches in flight): rebase after each phase, small commits.
- Teams need an interactive session; hooks need the owner's approval in the browser.
- Company rollout (TweenMe): Enterprise admins may restrict hooks; side-project clause to check.
