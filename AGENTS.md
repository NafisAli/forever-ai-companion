# Agent Guide

Personal fork (`origin`: `NafisAli/forever-ai-companion`) of `lucasmenares/forever-ai-companion` (`upstream`).

## Fork Rules

- **Branches:** Keep `main` a fast-forward mirror of `upstream/main`. Branch features off `next` and integrate with `git merge --no-ff`. Commit fork-only files directly on `next`, keeping `README.md` and `.gitignore` upstream-only.
- **Syncing upstream, reconciling squash merges, fork-only path list, or fresh-clone setup:** Read [`docs/FORK-WORKFLOW.md`](docs/FORK-WORKFLOW.md).
- **Scratch & staging:** Put notes, prototypes, and experiments in `.scratch/` (git-excluded). Stage files explicitly by path; dev mode writes untracked C# helpers into `companion/`.

## Repository Invariants

- **Lua sandbox & SEA builds:** `addon/ForeverAICompanion/*.lua` runs in WoW Classic/Forever's Lua 5.1 sandbox. Windows `--build-sea` `.exe` builds require Node `>=25.5`.
- **Verification:** Run `npm test` in `companion/` — it executes real addon Lua via `fengari`, syntax-checks all JS plus the inline `<script>` in `companion/src/app/ui.html`, and enforces `en`/`es`/`de` i18n parity.
- **Localization:** Add every user-facing string to `en`, `es`, and `de` with identical `{placeholder}` names in `companion/src/i18n.js` (and `addon/ForeverAICompanion/Locale.lua` in-game).
- **Release versions:** Leave `VERSION` (`companion/src/app/controller.js`) and `## Version:` (`addon/ForeverAICompanion/ForeverAICompanion.toc`) unchanged in feature work; upstream bumps them at release.

## Agent skills

- **Issue tracker:** GitHub Issues on `NafisAli/forever-ai-companion` (`origin`, via `gh`) → [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md).
- **Triage labels:** Five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) → [`docs/agents/triage-labels.md`](docs/agents/triage-labels.md).
- **Domain docs:** Single-context (`GLOSSARY.md`, `docs/adr/` at repo root) → [`docs/agents/domain.md`](docs/agents/domain.md).
