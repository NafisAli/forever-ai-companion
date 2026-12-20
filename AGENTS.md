# Agent Guide

Personal fork (`origin`: `NafisAli/forever-ai-companion`) of `lucasmenares/forever-ai-companion` (`upstream`).

## Fork Rules

- **Fork-first `next`:** `next` is the autonomous daily-driver fork (`Forever AI Companion Next` — see [`docs/adr/0006-fork-edition-isolation.md`](docs/adr/0006-fork-edition-isolation.md)). Commit directly or merge feature branches as appropriate; `README.md`, `.gitignore`, `VERSION`, and `## Version:` (with its Lua twin `ns.ADDON_VERSION`) are owned freely on `next`.
- **Upstream sync & PRs:** Keep `main` a fast-forward mirror of `upstream/main` and merge `main` into `next` periodically. When contributing a feature upstream, use the `upstream-pr` skill to port/extract it cleanly onto fresh `upstream/main`. Read [`docs/FORK-WORKFLOW.md`](docs/FORK-WORKFLOW.md) for details and fresh-clone setup.
- **Scratch & staging:** Put notes, prototypes, and experiments in `.scratch/` (git-excluded). Stage files explicitly by path; dev mode writes untracked C# helpers into `companion/`.

## Repository Invariants

- **Parallel fork identity:** Keep tracked addon source under `addon/ForeverAICompanion/` (mapped to `ForeverAICompanionNext/` at bundle/install time for clean `git merge main`). Keep companion/addon identity, `FAIN` framing, `47465+` ports, and isolated **Voice Uplink** centralized so upstream and `next` coexist safely side-by-side.
- **Lua sandbox & SEA builds:** `addon/ForeverAICompanion/*.lua` runs in WoW Classic/Forever's Lua 5.1 sandbox. Windows `--build-sea` `.exe` builds require Node `>=25.5` and numeric `VERSION` (`X.Y.Z`) for `rcedit`.
- **Verification:** Run `npm test` in `companion/` — it executes real addon Lua via `fengari`, syntax-checks all JS plus the inline `<script>` in `companion/src/app/ui.html`, and validates `en` strings and placeholder formatting.
- **English-first & Windows-first on `next`:** Keep existing `es`/`de` translations and macOS code intact to minimize upstream merge conflicts, but new fork-only strings may be English-only (falling back to `en` at runtime) and Windows-only features are not blocked on macOS parity. Add `es`/`de` translations and macOS parity when extracting an upstream PR.

## Agent skills

Canonical skills live in `.agents/skills/`. Claude Code reads `CLAUDE.md` (which imports this file) and `.claude/skills/`; when adding a skill, add a matching pointer `SKILL.md` under `.claude/skills/<name>/` with the same frontmatter.

- **Upstream PR extraction:** Port a feature from `next` onto fresh `upstream/main` → [`.agents/skills/upstream-pr/SKILL.md`](.agents/skills/upstream-pr/SKILL.md).
- **Issue tracker:** GitHub Issues on `NafisAli/forever-ai-companion` (`origin`, via `gh`) → [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md).
- **Triage labels:** Five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) → [`docs/agents/triage-labels.md`](docs/agents/triage-labels.md).
- **Domain docs:** Single-context (`GLOSSARY.md`, `docs/adr/` at repo root; dated research snapshots in `docs/research/`) → [`docs/agents/domain.md`](docs/agents/domain.md).
