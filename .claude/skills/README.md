# Agent skills

These skills come from Matt Pocock's AI Hero skills (https://github.com/mattpocock/skills),
copied at commit fe3b143 (plugin v1.3.2, Nov 30 2026). MIT licensed; see LICENSE-mattpocock-skills.

They're pinned: nothing here changes unless you copy in a newer version yourself.
Edit them freely to fit this repo.

## First run

Run `/setup-matt-pocock-skills` once in Claude Code. It asks where you track issues
(GitHub Issues or local markdown under `.scratch/`) and writes `docs/agents/*.md`
plus an "Agent skills" section in CLAUDE.md. `/to-spec`, `/to-tickets` and `/code-review` read that config.

## What's here

- `/grill-me` (uses `grilling`): interviews you until a plan has no open branches.
- `/to-spec`: turns the current conversation into a spec on your issue tracker.
- `/to-tickets`: breaks a plan or spec into small tickets with blocking order.
- `diagnosing-bugs`: structured loop for hard bugs and slowdowns (Claude picks it up when you say "debug this").
- `code-review`: reviews a branch against your standards and the spec, in parallel sub-agents.
- `pr`: shape for a pull request body.
- `/handoff`: compacts a conversation into a doc another agent can pick up.
- `/improve-codebase-architecture`: scans for places to deepen modules (server.js is a prime target) and walks one through with you. Uses `codebase-design` and `domain-modeling`.
- `domain-modeling`: keeps a GLOSSARY.md and ADRs in docs/adr/ current.

## Heads-up

- Setup, `/to-spec` and `/to-tickets` create GitHub issues and labels with `gh` if you choose GitHub as the tracker.
- `diagnosing-bugs` runs commands to reproduce a bug.
- The architecture report loads Tailwind and Mermaid from public CDNs when you open it.
