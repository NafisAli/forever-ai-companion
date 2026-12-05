# Agent Guide

This repository is a personal fork (`origin`) of `lucasmenares/forever-ai-companion` (`upstream`).

## Fork Rules & Pointers

- **Branch roles:** Keep `main` as a fast-forward mirror of `upstream/main`; develop features on branches created off `next` and integrate them into `next` with `git merge --no-ff`. Commit fork-only files directly on `next`, and keep upstream's `README.md` and `.gitignore` free of fork-only edits.
- **Branching, upstream sync, squash-merge reconciliation, fork-only path list, or fresh-clone excludes:** Read [`docs/FORK-WORKFLOW.md`](docs/FORK-WORKFLOW.md).
- **Extracting a feature from `next` or a feature branch to open an upstream PR:** Use the `upstream-pr` skill ([`.agents/skills/upstream-pr/SKILL.md`](.agents/skills/upstream-pr/SKILL.md)).
- **Temporary work:** Put scratch notes, prototypes, and experiments in `.scratch/` (excluded via `.git/info/exclude`). Stage files explicitly by path so `.scratch/`, `probe-lab/`, and dev-mode runtime helpers written into `companion/` (`ForeverAICompanionTray.exe*`, `ForeverAICompanionTts.*`, `app.ico`) stay untracked.

## Repository Invariants

- **Dual runtime:** `addon/ForeverAICompanion/*.lua` runs in WoW Classic/Forever's Lua 5.1 sandbox; `companion/` is Node.js ESM (`>=22` for dev/tests, `>=25.5` for `--build-sea` Windows `.exe` builds).
- **Verification:** Run `npm test` inside `companion/`. It executes the addon's real Lua via `fengari`, checks JS syntax including the inline `<script>` in `companion/src/app/ui.html` (`test/syntax.test.js`), and enforces `en`/`es`/`de` translation parity (`test/i18n.test.js`).
- **Localization:** Add every new user-facing string to all three locales (`en`, `es`, `de`) with matching `{placeholder}` names in `companion/src/i18n.js` (and `addon/ForeverAICompanion/Locale.lua` for in-game strings).
- **Release versions:** Keep `VERSION` in `companion/src/app/controller.js` and `## Version:` in `addon/ForeverAICompanion/ForeverAICompanion.toc` unchanged during feature work — upstream bumps them at release time.

## Agent skills

### Issue tracker

GitHub Issues on `NafisAli/forever-ai-companion` (`origin`, via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.
