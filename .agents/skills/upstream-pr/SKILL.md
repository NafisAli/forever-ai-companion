---
name: upstream-pr
description: >-
  Extract and adapt one feature from next (or a feature branch) onto upstream/main
  as a clean upstream PR (pr/<slug>). Use when contributing a feature upstream.
---

# Upstream PR Extraction

One feature, fresh `upstream/main` base, upstream identity & standards, zero fork-only files, explicit user confirmation before opening on `lucasmenares/forever-ai-companion`.

Because `next` is a fork-first personal branch (with its own edition identity, `FAIN` wire magic, English-first strings, and autonomous commit history), extraction is **porting/adapting** — not assuming `next` commits cherry-pick verbatim.

## Steps

### 1. Capture fork-only context and fetch upstream

1. **While on `next`**, read **Fork-Only Paths** in [`docs/FORK-WORKFLOW.md`](../../../docs/FORK-WORKFLOW.md) and [`docs/adr/0006-fork-edition-isolation.md`](../../../docs/adr/0006-fork-edition-isolation.md) (both absent on `main`).
2. Run `git fetch upstream`.
3. Confirm the target feature (scope, source branch/commits/files on `next`) and branch slug `pr/<slug>`.

**Done when:** `upstream/main` is fresh and the target feature scope is clear.

### 2. Inspect the feature's implementation on `next`

Gather the exact behavior, files, and tests implementing the feature on `next` (from a branch range, merge commit, or direct diff against `upstream/main`). Identify:
- **Upstream-bound changes:** code, addon Lua, UI, tests, and docs belonging strictly to this feature.
- **Fork-only bleed to strip/adapt:** references to `ForeverAICompanionNext`, `FAIN`/`FAIN:`, port `47465`, fork-only `identity.js`, emerald branding, disabled updater/legacy cleanup, or unrelated `next` features.
- **Upstream requirements missing on `next`:**
  - `es` and `de` translations with matching `{placeholder}` / `%s` tokens in `companion/src/i18n.js`, `companion/src/app/ui.html`, and `addon/ForeverAICompanion/Locale.lua`.
  - macOS compatibility or verification notes if the feature touches cross-platform paths.
- **Cross-feature dependencies:** If the feature genuinely depends on another unmerged upstream PR, stop and ask the user whether to (1) wait for the dependency PR, (2) decouple, or (3) open a stacked/draft PR noting the dependency. Keep `upstream/main` PRs strictly single-feature.

**Done when:** Clear porting plan covering code, translations, tests, and any dependencies.

### 3. Prepare a clean `pr/<slug>` checkout

Check tracked state (`git status --porcelain --untracked-files=no`).

- **In-place (when tracked files are clean and checkout need not stay on `next`):**
  Record the current branch, fast-forward `main` (`git checkout main`, `git merge --ff-only upstream/main`), then `git checkout -b pr/<slug> main`.
- **Dirty tracked tree or active `next` checkout:** Use the **Worktree fallback** below.

**Done when:** Checked out on `pr/<slug>` at `upstream/main`.

### 4. Port & adapt the feature cleanly onto `pr/<slug>`

Apply the feature onto `pr/<slug>` using cherry-picks (when clean) or fresh adapted commits (when `next` history is intertwined with fork-only changes):
- Use upstream's identity (`ForeverAICompanion`, `FAIC`, port `47365`, `ForeverAICompanion_DB`, upstream icon/theme).
- Add complete `en`/`es`/`de` translations with identical placeholders/specifiers for every new user-facing string.
- Leave `VERSION` (`controller.js`), `## Version:` (`.toc`) with its Lua twin `ns.ADDON_VERSION` (`transport/Live.lua`), `README.md`, and `.gitignore` unchanged unless explicitly part of this upstream PR.
- Keep commit history clean and readable.

**Done when:** Feature is cleanly implemented and committed on `pr/<slug>` against `upstream/main`.

### 5. Audit every changed path and run tests

1. Run `git diff --name-status upstream/main..HEAD` and verify **every** path:
   - Zero matches against **Fork-Only Paths** captured in Step 1.
   - Zero fork identity strings (`ForeverAICompanionNext`, `FAIN`, `47465`, `NEXT · DEV`) in `git diff upstream/main..HEAD`.
   - Version files (`controller.js`, `.toc`) unchanged unless explicitly intended.
2. Run `npm test` in `companion/` on `pr/<slug>` (which enforces upstream's full `en`/`es`/`de` parity and Lua/JS checks).

**Done when:** Every diff path audited clean and `npm test` exits 0.

### 6. Push, restore workspace, and stop for confirmation

1. Push: `git push -u origin pr/<slug>`.
2. Restore: `git checkout <original-branch>` (or tear down via **Worktree fallback** below).
3. Present the review package:
   - `upstream/main` base SHA and pushed `origin/pr/<slug>`
   - Commits on `pr/<slug>` (SHAs + subjects)
   - `git diff --name-status` audit + summary of any fork-only adaptations/translations added
   - `npm test` summary
   - Drafted PR title and body for `lucasmenares/forever-ai-companion:main`
4. **Stop here.** End your turn and wait for the user to choose **ready**, **draft**, or **stop** before running Step 7.

### 7. Open the upstream PR (after confirmation)

Open the PR against `lucasmenares/forever-ai-companion` (`--base main --head NafisAli:pr/<slug>`, adding `--draft` if chosen) and return the PR URL.

## Worktree fallback

- **Create:** `git worktree add -b pr/<slug> .scratch/pr-<slug> upstream/main`. Reuse `node_modules` offline via a junction (PowerShell: `New-Item -ItemType Junction -Path .scratch/pr-<slug>/companion/node_modules -Target (Resolve-Path companion/node_modules)`) or run `npm ci` in `.scratch/pr-<slug>/companion`.
- **Teardown:** Remove the junction without recursing into its target first (Windows: `cmd /c rmdir .scratch\pr-<slug>\companion\node_modules`), then `git worktree remove .scratch/pr-<slug>`.
