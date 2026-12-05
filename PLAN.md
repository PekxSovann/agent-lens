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
| 2   | **Teams & colours**: teams in config (name, colour, members = agent types / teammate names, Area labels), wizard in the browser (detects `.claude/agents/`), contrast + colour-blind checks with safe suggestions, team → Area seating, role badge (lead, clarifier, explorer, builder, tester, reviewer, security) + team label on characters | Owner creates teams in the wizard; a subagent of type `backend-dev` sits in the Backend room with its badge; warnings fire on close colours                                                                                             |
| 3   | **Needs-you board + Command Center**: server-side ended record; sessions grouped Needs-you / Working / Done / Ended; Needs-you sign at the office entrance; click focuses the agent                                                                                                                                                            | Recorded permission scenario lands in Needs-you; ending a session moves it to Ended                                                                                                                                                     |
| 4   | **Handoffs & challenges**: document travels lead → subagent on handoff; reviewer PASS/FAIL stamp with evidence note; review-round counter (warn > 2); debate kit (agent-team prompt + `.claude/agents` for 2 backend builders + reviewer)                                                                                                      | Scenario 1 replay shows handoff, stamps, round counter                                                                                                                                                                                  |
| 5   | Costs per agent/team from transcripts (estimated, dated price table) + event history (SQLite)                                                                                                                                                                                                                                                  | Cost visible per agent and team                                                                                                                                                                                                         |
| 6   | Team mode (private network, login) + Docker bound to loopback                                                                                                                                                                                                                                                                                  | later                                                                                                                                                                                                                                   |
| 7   | README (5-min setup), CHANGELOG, upstream PR list                                                                                                                                                                                                                                                                                              | Clean-machine setup under 5 minutes                                                                                                                                                                                                     |

Each phase: own branch `phase-N-*`, builder + test writer + independent reviewer subagents (fresh context; correctness, security, accessibility, readability), max 2 fix rounds, commit, short demo note.

## Tests

- Unit (vitest, existing setup): redaction with realistic fake secrets, team config parsing, contrast/colour-blind checker, status grouping.
- Integration: replay recorded hook payloads + transcripts through `normalizeHookEvent` → store → expected messages (upstream has fixtures and mock-claude scenarios to build on).
- Security: listed in phase 1.
- Real sessions: subagent scenarios with `claude -p` in the sandbox; the agent-team challenge scenario needs one interactive run by the owner (teams aren't spawned in `-p`).
- CI: upstream's workflows already run lint, types, tests.

## Upstream PR candidates

S1 control switch, S3 token on watch socket, S2 redaction, S4 CORS, and `.gitleaks.toml` without `useDefault = true` (upstream's pre-commit scan runs zero rules) — all useful upstream.

## Risks

- Upstream moves fast (v1.7 branches in flight): rebase after each phase, small commits.
- Teams need an interactive session; hooks need the owner's approval in the browser.
- Company rollout (TweenMe): Enterprise admins may restrict hooks; side-project clause to check.
