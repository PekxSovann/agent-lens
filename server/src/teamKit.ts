// `pixel-agents init-team [dir]`: adds a ready team of specialist sub-agents to a project, one
// per room of the default office. Append-only: a file that exists is never touched, symlinked
// folders are refused, nothing outside <dir>/.claude and <dir>/agentoffice.config.json is written.

import * as fs from 'node:fs';
import * as path from 'node:path';

import { TEAM_CONFIG_FILE } from '../../core/src/teamConfig.js';

interface KitAgent {
  name: string;
  description: string;
  body: string;
  /** Allowed tools; absent = all. Thinkers and reviewers don't edit files. */
  tools?: string;
}

const READ_ONLY = 'Read, Grep, Glob';
const REVIEW_TOOLS = 'Read, Grep, Glob, Bash';

const VERDICT_RULE =
  'End with one line: `VERDICT: PASS` or `VERDICT: FAIL`, then the evidence (file:line or a failing test). At most 2 review rounds; after that, report what is still open to the lead.';

export const TEAM_KIT_AGENTS: readonly KitAgent[] = [
  {
    name: 'thinker',
    tools: READ_ONLY,
    description:
      "Challenges the owner's request before any work is delegated: ambiguities, hidden assumptions, risks, simpler options.",
    body: "Read the request and the code it touches. Do not write code. List, briefly: what is ambiguous, what is assumed without being said, what could go wrong, and a simpler way to get the same result if there is one. End with at most 3 questions the owner must answer before work starts (or 'No questions').",
  },
  {
    name: 'go-further',
    tools: READ_ONLY,
    description:
      'Says what is missing from the request, what was not asked but should be, and what would make the result better.',
    body: "Read the request and the code it touches. Do not write code. Answer three short lists: what is missing (cases, errors, tests, docs), what wasn't asked but should be, and what would make the result clearly better for its users. Rank by value; keep each point to one line.",
  },
  {
    name: 'backend-builder-a',
    description: 'Backend builder A: plans and implements server-side work; challenges builder B.',
    body: "Plan the backend task independently first, then compare with backend-builder-b's plan and attack its weak points (correctness, security, data loss, load) with evidence. Concede where B is right. Implement the agreed plan with tests.",
  },
  {
    name: 'backend-builder-b',
    description: 'Backend builder B: plans and implements server-side work; challenges builder A.',
    body: "Plan the backend task independently first, then compare with backend-builder-a's plan and attack its weak points (correctness, security, data loss, load) with evidence. Concede where A is right. Implement the agreed plan with tests.",
  },
  {
    name: 'frontend-dev',
    description: 'Builds user-facing UI: components, state, accessibility.',
    body: "Follow the project's existing components and styles. Every control is a real button or link with a label, works with the keyboard, never relies on colour alone, and respects reduced motion. Add a test for new behaviour.",
  },
  {
    name: 'ops-engineer',
    description: 'Handles build, CI, Docker and deployment changes.',
    body: 'Keep changes small and reversible. Never print or commit secrets. Bind services to localhost unless told otherwise. Say how to verify each change and how to roll it back.',
  },
  {
    name: 'test-writer',
    description: 'Writes tests for behaviour, including the failure paths.',
    body: "Use the project's test runner. Test behaviour, not implementation; cover the error and edge cases. Run the tests and report the real output.",
  },
  {
    name: 'security-reviewer',
    tools: REVIEW_TOOLS,
    description: 'Reviews changes for security problems and gives a PASS or FAIL verdict.',
    body: `Check input validation at trust boundaries, auth on every handler, secrets in code or logs, injection, path traversal and unsafe defaults. ${VERDICT_RULE}`,
  },
  {
    name: 'code-reviewer',
    tools: REVIEW_TOOLS,
    description: 'Reviews changes with fresh eyes and gives a PASS or FAIL verdict with evidence.',
    body: `Check correctness, tests, readability and whether every line is needed. ${VERDICT_RULE}`,
  },
];

/** The rule the lead reads (Claude Code loads `.claude/rules/*.md` as project instructions). */
export const TEAM_KIT_RULE = `# Working as a team

For any task that isn't trivial:

1. Ask \`thinker\` and \`go-further\` first. Bring their questions to the owner before delegating.
2. Backend work: \`backend-builder-a\` and \`backend-builder-b\` plan independently, then challenge each other's plan. Merge the result; bring any disagreement you can't settle to the owner as a choice.
3. Other work goes to \`frontend-dev\`, \`ops-engineer\` or \`test-writer\`.
4. \`code-reviewer\` (and \`security-reviewer\` for anything touching auth, input or secrets) reviews the result and ends with VERDICT: PASS or FAIL. At most 2 fix rounds, then report what is still open.
`;

/** One team per room of the default office (scripts/generate-office-layout.mjs), same colours. */
export const TEAM_KIT_CONFIG = {
  version: 1,
  leadTeam: 'hq',
  teams: [
    team('hq', 'HQ', '#F0E442', ['thinker', 'go-further']),
    team('backend', 'Backend', '#56B4E9', ['backend-builder-a', 'backend-builder-b']),
    team('frontend', 'Frontend', '#E69F00', ['frontend-dev']),
    team('ops', 'Ops', '#44BB99', ['ops-engineer']),
    team('testing', 'Testing', '#EE6677', ['test-writer']),
    team('security', 'Security', '#AA88FF', ['security-reviewer']),
    team('review', 'Review', '#BBBBBB', ['code-reviewer']),
  ],
  roles: {
    thinker: 'clarifier',
    'go-further': 'clarifier',
    'frontend-dev': 'builder',
    'ops-engineer': 'builder',
    'test-writer': 'tester',
    'security-reviewer': 'security',
    'code-reviewer': 'reviewer',
  },
};

function team(id: string, name: string, color: string, members: string[]) {
  return { id, name, color, members, areas: [name] };
}

export const agentMarkdown = (a: KitAgent): string =>
  // JSON strings are valid YAML: a description with ": " in it stays one value.
  `---\nname: ${a.name}\ndescription: ${JSON.stringify(a.description)}\n${a.tools ? `tools: ${a.tools}\n` : ''}---\n\n${a.body}\n`;

export interface TeamKitResult {
  written: string[];
  /** Paths left alone because they already exist. */
  kept: string[];
}

/** A folder we may write into: created if missing, refused if it is a symlink or not a folder. */
function ensureRealDir(dir: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    fs.mkdirSync(dir);
    return;
  }
  if (st.isSymbolicLink()) throw new Error(`${dir} is a symlink; refusing to write through it.`);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder.`);
}

/** Install the kit into `root` (an existing project folder). Throws on a refused folder. */
export function installTeamKit(root: string): TeamKitResult {
  if (!fs.statSync(root).isDirectory()) throw new Error(`${root} is not a folder.`);
  const claude = path.join(root, '.claude');
  const agents = path.join(claude, 'agents');
  const rules = path.join(claude, 'rules');
  for (const dir of [claude, agents, rules]) ensureRealDir(dir);

  const files: Array<[string, string]> = [
    ...TEAM_KIT_AGENTS.map((a): [string, string] => [
      path.join(agents, `${a.name}.md`),
      agentMarkdown(a),
    ]),
    [path.join(rules, 'agent-office-team.md'), TEAM_KIT_RULE],
    [path.join(root, TEAM_CONFIG_FILE), `${JSON.stringify(TEAM_KIT_CONFIG, null, 2)}\n`],
  ];
  const result: TeamKitResult = { written: [], kept: [] };
  for (const [file, text] of files) {
    try {
      // 'wx': fails on any existing entry, a symlink (even dangling) included.
      fs.writeFileSync(file, text, { flag: 'wx' });
      result.written.push(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      result.kept.push(file);
    }
  }
  return result;
}
