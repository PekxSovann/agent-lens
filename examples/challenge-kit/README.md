# Challenge kit: two backend agents challenging each other

Run in an interactive `claude` session in this folder (agent teams are not spawned in `claude -p`):

> Create an agent team for this task: add a tiny Node HTTP server with GET /health and GET /todos (in-memory) plus tests.
> Spawn teammates backend-builder-a, backend-builder-b and code-reviewer.
> Both builders write a plan independently, then challenge each other's plan by message before anyone writes code.
> The reviewer reviews the merged result and gives a PASS/FAIL verdict. Bring any disagreement you can't settle to me as a choice.

agentoffice.config.json here puts all three in the Backend team, so they sit in the Backend room in Agent Office.

## Use it in your project

1. Copy `.claude/agents/*.md` and `agentoffice.config.json` into your project (or merge the team into your own config with the Teams panel).
2. Agent teams are experimental: `.claude/settings.json` here turns them on for this project only (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`).
3. In the office, give the Backend team an Area named `Backend` in the Layout editor so the three sit together.

What you'll see: a document travels from the lead to each teammate, the reviewer ends with a PASS/FAIL stamp and its evidence, and a "Review round N" chip warns after 2 rounds.
