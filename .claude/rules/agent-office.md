# Agent Office fork rules

This repo is "Agent Office", a fork of Pixel Agents. Upstream's CLAUDE.md still applies; these rules add to it.

- Read PLAN.md (phases, decisions) and AUDIT.md (architecture, security findings) first. IDEAS.md is the backlog.
- Standalone CLI only. Don't change `adapters/vscode/` beyond what keeps it compiling.
- Read-only by default: anything that acts on agents or writes `~/.claude` must be refused unless `--allow-control` is set. Every new client message type must be checked against that.
- Redaction runs on the server before anything is stored or broadcast. Every new pattern gets a test with a realistic fake secret.
- Never rely on colour alone (badge + label too); respect reduced motion.
- Keep upstream-friendly: small focused commits; note PR candidates in PLAN.md.
- Before calling a phase done: `npm run check-types && npm run lint && npm test`.
- Don't read `.env*` or `~/.pixel-agents/standalone-token`.
