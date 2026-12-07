# TweenMe Agents

A local office where your team watches its Claude Code agents work. Each session, sub-agent and teammate is a pixel character; agents sit with their team (Backend, Frontend, Reviewers…), a board shows who needs you, and handoffs and PASS/FAIL reviews show up as documents and stamps. It runs on your own machine, only watches by default, and redacts secrets before anything is shown.

> **Fork of [Pixel Agents](https://github.com/pixel-agents-hq/pixel-agents)** by Pablo De Lucca (MIT). The office, characters, layout editor and hooks are theirs; this fork adds teams, the Needs-you board, challenges and a read-only security baseline. See [Credits](#credits).

![Office screenshot (upstream)](webview-ui/public/office.png)

## 5-minute setup (macOS)

You need **Node.js 22** (see `.nvmrc`; `nvm use` picks it) and **[Claude Code](https://code.claude.com/docs)** installed and signed in. Then:

```bash
git clone https://github.com/PekxSovann/agent-lens.git
cd agent-lens
npm ci
npm run build
node dist/cli.js
```

The CLI prints `TweenMe Agents server running at http://127.0.0.1:<port>/?token=…`. Open that URL. Measured on a clean clone with an empty npm cache (macOS, Node 22): 40 seconds from `git clone` to the server answering (`npm ci` 14 s, `npm run build` 24 s; your network decides the first).

Fix the port so bookmarks keep working: `node dist/cli.js --port 3100`. Stop it with Ctrl+C.

### One office per project

Install the command once, from this repo:

```bash
npm link
```

Then in any project folder:

```bash
pixel-agents here
```

That project gets its own office (its sessions and their sub-agents only, from the terminal or the Claude desktop app), with control on, opened in your browser. Press **+** to start Claude Code in the page. Run it again in the same folder and you get the same office; run it in another project and that one gets its own. `here` is short for `--project . --allow-control --open`; add `--port 3101` to keep the URL fixed. Not seen: sessions started in a subfolder or a git worktree of the project (Claude Code files them under another folder).

### Approve the hooks (once, in the browser)

On first open, the intro tour ends with **Install Hooks**. Nothing is written until you click it. It adds **one command hook** (`node ~/.pixel-agents/hooks/claude-hook.js`) for Claude Code's events to your **global** `~/.claude/settings.json`, keeps your other settings, and saves a one-time backup as `settings.json.pixel-agents.backup`. The hook sends each event to the server on this machine; if the server isn't running, Claude Code is not slowed down or blocked.

To remove it: **Settings → Instant Detection (Hooks)** off. By hand: delete the entries pointing at `~/.pixel-agents/hooks/claude-hook.js` from `~/.claude/settings.json`. Without hooks the office still works, more slowly, by reading transcripts under `~/.claude/projects/`.

### Flags

| Flag                    | What it does                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--port, -p <n>`        | Port to listen on (default: a free one, so the URL changes each run).                                                                                                                |
| `--host <addr>`         | Address to bind (default `127.0.0.1`). Anything else exposes the office to your network; prefer `--allowed-host` behind Tailscale Serve.                                             |
| `--allowed-host <name>` | Also accept this host name, e.g. your Tailscale name. Repeatable.                                                                                                                    |
| `--no-terminal`         | No embedded terminal: agents can't be launched from the browser.                                                                                                                     |
| `--allow-control`       | Let the tokened browser launch, resume and close agents, use the terminal and skip-permissions mode, and answer permission prompts and questions from the board. **Off by default.** |
| `--public-view`         | Let browsers **without** the token watch (read-only). Off by default: every connection needs the token.                                                                              |
| `--project <dir>`       | An office for that project only; Watch All Sessions stays off and its saved agents are its own. One per project, each on its own port.                                               |
| `--open`                | Open the office in the default browser.                                                                                                                                              |
| `--rotate-token`        | Replace the token. Every old URL and bookmark stops working.                                                                                                                         |
| `--help`                | List the flags.                                                                                                                                                                      |

### Docker (optional, watch-only)

```sh
docker compose up --build   # then open the URL from the logs, with 3100 as the port
```

The container runs `node dist/cli.js --host 0.0.0.0 --port 3100 --no-terminal` as the non-root `node` user. Compose publishes it on `127.0.0.1:3100` only (never your network), mounts `~/.claude/projects` read-only and keeps `~/.pixel-agents` (token, settings) in the `pixel-agents` volume. Turn on **Settings → Watch All Sessions**: the container's own working directory is not your project.

`~/.claude/projects` must already exist (run Claude Code once): compose refuses to start rather than mount an empty folder. The printed URL holds the token, so it also lands in `docker compose logs`; if those logs leak, run once with `--rotate-token` (add it to the command) to revoke the old URL.

**Docker mode watches transcripts only; hooks need the host install.** The hook script on your machine finds servers through `~/.pixel-agents/servers/*.json` and only posts to entries whose process ID is alive on the host. The container's registry lives in its volume, and its process ID means nothing on the host, so hook events never reach it (and don't click Install Hooks in the container's office: it would write the container's own `~/.claude/settings.json`). For instant detection, run the office on the host (`node dist/cli.js`, above) instead.

## Teams

**Quickest start:** run this in your project folder to add a ready team, one per room of the default office:

```bash
npx pixel-agents init-team
```

It adds `.claude/agents/` (thinker and go-further in HQ, two backend builders who challenge each other, frontend, ops, test writer, security and code reviewers), a rule in `.claude/rules/agent-office-team.md` telling the lead how to use them, and `agentoffice.config.json`. It never changes a file that already exists and refuses symlinked folders. Edit the agents afterwards like any other.

A team is a specialty: a name, a colour, its members (subagent types from `.claude/agents/` or agent-team teammate names) and the Areas (rooms) it sits in. Characters get a badge with their role (lead, clarifier, explorer, builder, tester, reviewer, security) and team.

- **Wizard:** **Settings → Teams** in the tokened browser. It lists the agents found in the project's `.claude/agents/`, checks colours for contrast and colour-blindness, and saves `agentoffice.config.json` in the project.
- **By hand:** put `agentoffice.config.json` at the project root (commit it to share it with your team):

```json
{
  "version": 1,
  "teams": [
    {
      "id": "backend",
      "name": "Backend",
      "color": "#0072B2",
      "members": ["backend-builder-a", "backend-builder-b", "code-reviewer"],
      "areas": ["Backend"]
    }
  ],
  "roles": { "code-reviewer": "reviewer" }
}
```

`version` must be `1`, `color` is `#rrggbb`, names are up to 40 characters. `roles` overrides the role guessed from an agent's name. Bad entries are skipped and listed in the Teams panel. Then paint an Area with the same label (`Backend`) in the **Layout** editor so the team sits together.

## Cursor agents

Cursor's agents (the editor's agent chat and the `agent` CLI) can show up too, watch only: **Settings → Cursor Agents** (shown when Cursor is installed and the office runs with control, e.g. `pixel-agents here`). It adds one hook to `~/.cursor/hooks.json`, next to yours, and keeps a backup of your file. The hook sends this office only the event, the conversation id, the project folder, the path of Cursor's transcript file (not its contents), the tool and its command, file path or sub-agent task: never your email, prompts, replies, file contents or error output. It never blocks or answers Cursor. A Cursor chat appears as an agent named "Cursor" in its project's office, with its steps and sub-agents; you can't message it from the office. Untick to remove the hook.

## Following the work

The **Board** (below the zoom buttons) lists every agent in Needs you / Working / Done / Ended. A working agent that has sent nothing for 2 minutes gets "Quiet for N min, maybe stuck" (a long test run is quiet too, hence "maybe"). Tick **Follow the work** on the board and the camera moves to whoever starts a task, staying at least 8 s on each; panning the office turns it off. Tick **Columns** (desktop) to see the four lists side by side as a kanban board; each browser remembers it.

## Challenge kit

[examples/challenge-kit](examples/challenge-kit) has two backend builders and a reviewer that plan independently, challenge each other's plan, then get a PASS/FAIL review. Copy it into a project and run its prompt in an interactive `claude` session (agent teams don't start in `claude -p`). In the office: a document travels with each handoff, the reviewer's stamp shows PASS or FAIL with its evidence, and a "Review round N" chip warns after 2 rounds.

## Scheduler room

The board's **Scheduled** section lists the scheduled Claude Code agents found on this computer and when each runs next: Claude desktop scheduled tasks (`~/.claude/scheduled-tasks/*/SKILL.md`: name and description only, the next run is shown in the Claude app), `/loop` tasks saved in a project's `.claude/scheduled_tasks.json`, `crontab` lines and `~/Library/LaunchAgents` plists that run `claude`. Commands show as a redacted 60-character summary; prompts are never shown. Cloud routines (`/schedule`) run on Anthropic's servers and aren't visible here. Rescanned every minute and when you open the office.

To see a scheduled run in the **Scheduler** room with a `SCHEDULED · <job>` badge, give it a name in `AGENT_OFFICE_SCHEDULE` (up to 60 letters, digits, spaces, `_ . -`). The hook forwards only that value.

```cron
0 3 * * * cd ~/code/app && AGENT_OFFICE_SCHEDULE=nightly-review claude -p "review yesterday's PRs"
```

```xml
<key>EnvironmentVariables</key>
<dict>
  <key>AGENT_OFFICE_SCHEDULE</key>
  <string>nightly-review</string>
</dict>
```

Without it, the run shows as a normal agent: no hook or transcript field reliably says a session was started by a scheduler.

## Security model

- **Read-only by default.** The office watches; it never launches, resumes, closes or types into agents unless started with `--allow-control`. The one write it asks for is the hook install above, after you approve it. Layout, character and team edits only touch `~/.pixel-agents` and your project's `agentoffice.config.json`.
- **Token.** Every page and WebSocket connection needs the `?token=` from the printed URL (kept in `~/.pixel-agents/standalone-token`, file mode 0600). Treat the URL as a secret. Host names other than localhost, the bind address and `--allowed-host` are refused. No CORS; `/api/health` shows the process id only with the token. Data files in `~/.pixel-agents` are 0600.
- **Redaction.** API keys, tokens, passwords and similar secrets in hook payloads, tool labels and titles are replaced before anything is stored or sent to a browser, with a last pass on every broadcast.
- **Local only.** The server listens on `127.0.0.1`. There is no hosted version and nothing is sent anywhere else.
- **Answer cards** (`--allow-control` only). While a tokened office tab is open, visible and used (a click, key or mouse move) in the last 2 minutes, the hooks hold a permission prompt for up to 2 minutes, or an `AskUserQuestion` for up to about 5, so you can answer it from the Needs-you board: Allow once / Deny with a message, or pick options. **Allow** is offered only when the card shows the tool input exactly as it will run (nothing redacted or cut, no hidden characters), checked on the server; it never adds a permission rule. **Answer in the terminal** hands the prompt back at once; with no office open, or after the wait, Claude Code asks in the terminal as usual. Every outcome is logged to `~/.pixel-agents/replies-audit.jsonl` (0600). Viewers never see cards.
- **Viewers** (`--public-view`, no token) see the office, agent names, redacted tool labels, teams and the board. They can't change anything and don't see your plan usage or your scheduled jobs.

## Rolling it out to a team

Each developer clones the repo and runs it on their own machine, against their own Claude Code sessions; there is no shared server. Commit `agentoffice.config.json` (and `.claude/agents/`) to your project so everyone gets the same teams and colours. To let a colleague or your phone watch, use Tailscale: `node dist/cli.js --port 3100 --allowed-host my-mac.my-tailnet.ts.net --public-view`, then `tailscale serve --bg 3100`, and share `https://my-mac.my-tailnet.ts.net/` **without** the token. Only devices on your tailnet can reach it. Claude Code Enterprise admins may restrict hooks; without them the office falls back to transcripts.

## Credits

- [Pixel Agents](https://github.com/pixel-agents-hq/pixel-agents) by Pablo De Lucca and contributors, MIT. This repo is a fork; the npm package name, the `pixel-agents` command and `~/.pixel-agents` paths keep upstream's names so installs stay compatible. Character art is based on [JIK-A-4, Metro City](https://jik-a-4.itch.io/metrocity-free-topdown-character-pack).
- Ideas (team rooms, a board of who needs you) from [claude-office](https://github.com/paulrobello/claude-office) by Paul Robello, MIT: reimplemented here, no code copied.

Everything below is upstream's documentation that still applies to this fork. For the VS Code extension, the npm package and upstream's community, see [upstream's README](https://github.com/pixel-agents-hq/pixel-agents#readme): the VS Code extension and `npx pixel-agents` install **upstream** Pixel Agents, not this fork.

## Customizing the Office

### Layout

Click **Layout** to edit the office: paint floors, walls and carpets, place and recolour furniture, add pets you can click on, and paint named **Areas** that a Directory's agents prefer to sit in. Layouts can be exported and imported as JSON.

### Office assets

Use **Settings → Add Asset Directory** to load external characters, pets, and furniture. See [docs/external-assets.md](docs/external-assets.md) for furniture directory structure and manifest details. The visual asset manager at `scripts/asset-manager.html` helps create furniture manifests.

### Directories

A Directory is a folder you launch agents into. Click **+** to open the drawer, then **+ Directory** to add one: a name, a path (suggested from your past Claude Code sessions), and optionally the Areas its agents should sit in and the characters they wear by default. The pencil on a row you added edits or deletes it; on a phone, long-press the row.

Your workspace folders (VS Code) or the directory the CLI started in (standalone) are listed too once you turn on **Settings → Show Workspace Folders** or **Show Start Directory**.

### Characters

Open the roster from the arrow beside **+** and press a character's pencil (or **+ New**) to open the **Characters** view. Dress a character from the wardrobe tabs, recolour any piece, and touch up pixels in the editor; a piece you redraw can be saved as a custom item for the rest of the cast. Nothing changes in the office until you press **Save**. Characters export as a PNG or a config file, and the whole roster as a zip.

Picking a character in the roster and then a Directory launches an agent as that character. In a Directory's settings you can also list its default characters, so its agents are recognisable at a glance.

## How It Works

Pixel Agents uses two Claude Code detection paths:

- **Hooks mode** (default) — a hook script receives Claude events such as `SessionStart`, `PreToolUse`, `PermissionRequest`, and `Stop`. It discovers active Pixel Agents servers and sends authenticated events to each one.
- **Heuristic mode** (fallback) — when hooks are unavailable, the runtime infers agent status by scanning Claude's JSONL session transcripts under `~/.claude/projects/`. Transcripts are also read in hooks mode for details not present in an event.

Pixel Agents does not modify Claude Code. Its hook configuration and persistent data live under `~/.claude/` and `~/.pixel-agents/` respectively. The usage bars are opt-in (**Settings → Usage Bars**): Claude Code reports plan limits only to its status line, so turning them on wraps your `statusLine` command in `~/.claude/settings.json` (yours keeps running unchanged), and turning them off restores it.

## Development

To build from source, run the tests, or add support for another agent CLI, see [CONTRIBUTING.md](CONTRIBUTING.md). It covers setup, the project structure, how an event reaches the office, the asset format, and the hosted test reports. The end-to-end suite is described in [e2e/README.md](e2e/README.md).

## Troubleshooting

- **Standalone will not start:** verify Node.js 22 (`.nvmrc`), omit `--port` to choose a free port, or select another fixed port.
- **An agent is missing:** confirm **Settings → Instant Detection (Hooks)** is on and that the session belongs to the current workspace. Enable **Watch All Sessions** if needed.
- **The UI looks disconnected:** open **Settings → Debug View** to inspect the server connection, transcript path, and latest agent data.
- **Extension and standalone are both running:** this is supported. Current versions create separate files under `~/.pixel-agents/servers/`; stopping one does not remove the other.

Still stuck? Open an issue on this fork. Upstream's [issues](https://github.com/pixel-agents-hq/pixel-agents/issues) are for upstream Pixel Agents only.

## License

MIT, see [LICENSE](LICENSE). Pixel Agents © 2026 Pablo De Lucca; fork changes © 2026 TweenMe Agents contributors.
