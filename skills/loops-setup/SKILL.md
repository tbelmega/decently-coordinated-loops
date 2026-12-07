---
name: loops-setup
description: Use when the user asks to set up decently-coordinated-loops (DCL), stand up a work-stream board / data repo, or wire a new machine into an existing one
---

# Setting up decently-coordinated-loops

DCL is two layers: the DCL clone (skills + tools + templates, shared) and a private
**data repo** per user (board, queues, registries, house rules). Setup = wire this
machine's harnesses to the DCL clone, then create or join a data repo.

## 1. Ask which case this is

- **New**: no data repo exists yet → seed a fresh one.
- **Join**: a data repo already exists (e.g. this is the user's second computer) →
  clone it from its git remote if not present, then wire this machine to it.
  Join fills in `package.json` / `.loops-version` if missing, adds any generated
  script an older `package.json` lacks, and installs this machine's agent-config
  block. It touches board data never, and `loops.json` only on an explicit reviewer
  answer: `--reviewer <id>|none`, or the prompt when a human is present. An
  unattended join, or one you decline, leaves it alone. That one write is
  repo-global: it retargets the review gate for every clone, not just this machine.

## 2. Run the setup

From the DCL clone root (`bun` required; install from bun.sh if missing):

```bash
# harness wiring (skill symlinks) + seed in one go:
./install.sh --seed <data-repo-dir> --owner <NAME> --branch <integration-branch> \
  [--projects name=path,name=path] [--reviewer codex|claude|cursor|grok|opencode|kiro] [--join]
```

Gather `--owner` (how agents should address the user), `--branch` (default
integration branch, default `master`), optionally the initial projects
(name=repo-path pairs), and optionally `--reviewer` (activate the bundled local code
reviewer; see loops-review) from the user before running; the script prompts
interactively otherwise (including which detected reviewer CLI to activate), which an
agent can't answer. If you seed non-interactively with `--owner`, offer the reviewer
choice explicitly so the user doesn't miss it.

The seeding installs a `<DECENTLY-COORDINATED-LOOPS>` section (inside the shared
`<GENERATED>` wrapper) into each detected harness global config (`~/.claude/CLAUDE.md`,
`~/.codex/AGENTS.md`, and **every** alternate profile `~/.claude-*/CLAUDE.md`, created
if absent), carrying the data-repo path and owner name; a legacy `LOOPS:START/END`
block is migrated into that grammar on refresh. Content outside the tags is never
touched; re-running is safe. Warn the user that all alternate Claude profiles are
written, so they can rename any `.claude-*` directory that is not really a profile.

Other harnesses get the same body in their own form: a DCL-owned rule file
`~/.cursor/rules/decently-coordinated-loops.mdc`, a DCL-owned steering file
`~/.kiro/steering/decently-coordinated-loops.md` plus the read-only Kiro reviewer agent
`~/.kiro/agents/dcl-reviewer.json`, and the section in `~/.gemini/AGENTS.md`
(Antigravity), `~/.grok/AGENTS.md` and `~/.config/opencode/AGENTS.md`. Grok and OpenCode
also read `~/.claude/CLAUDE.md`, so
when Claude Code is detected they get no file of their own: Grok would load the
section twice, and creating OpenCode's `AGENTS.md` would hide `CLAUDE.md` from it. An
OpenCode `AGENTS.md` that already exists does get the section.

## 3. After seeding

1. Verify: `cd <data-repo> && bun run check` (expect a green preflight).
2. Offer to fill in the seeded TODOs interactively. This is where the instance
   becomes real:
   - `HOUSE-RULES.md`: harness/model roster, review mechanism, merge policy,
     guardrail additions.
   - `PROJECTS.md`: each project's mechanical quality gate, verify gate, tracker locations
     (and matching `loops.json` entries: repo path, integration branch, landed
     adapter).
3. For a new repo: have the user add a git remote and push; origin is the source
   of truth across machines.
4. Point the user at the other skills: loops-board (contract), loops-queues
   (inbox/outbox), loops-pickup (unattended work), loops-dispatch (standing a session
   up as a periodic dispatcher), loops-review (the bundled local code reviewer, if
   activated).

## Updating an instance

`git pull` in the DCL clone, re-run `./install.sh`, then run
`bun setup/seed.ts <data-repo> --join`. The join adds newly generated commands while
preserving existing scripts and data. If the DCL clone moved, the join leaves the old
path in the data repo's `package.json`, which other machines share: have the user export
`DCL_HOME` on that machine, or edit the path by hand if it moved everywhere.
