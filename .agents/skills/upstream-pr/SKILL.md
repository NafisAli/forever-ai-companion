---
name: upstream-pr
description: >-
  Extract one feature from next or a feature branch onto upstream/main as a clean
  upstream PR (pr/<slug>). Use when contributing a feature upstream or isolating
  feature commits onto main.
---

# Upstream PR Extraction

One feature, fresh `upstream/main` base, zero fork-only files, explicit user confirmation before opening on `lucasmenares/forever-ai-companion`.

## Steps

### 1. Capture fork-only paths and fetch upstream

1. **While on `next`**, read **Fork-Only Paths** in [`docs/FORK-WORKFLOW.md`](../../../docs/FORK-WORKFLOW.md) (absent on `main`).
2. Run `git fetch upstream`.
3. Confirm the target feature (branch, `--no-ff` merge commit, or explicit commit range/SHAs) and branch slug `pr/<slug>`.

**Done when:** `upstream/main` is fresh and you hold the exact **Fork-Only Paths** list plus the target feature.

### 2. Resolve the feature's commits

- **Merged `--no-ff` into `next`:** `git log --reverse --no-merges --format="%H %s" <merge-sha>^1..<merge-sha>^2`
- **Unmerged feature branch off `next`:** `git log --reverse --no-merges --format="%H %s" $(git merge-base next <branch>)..<branch>`
- **Loose commits on `next`:** Order the specified non-merge SHAs oldest-first.

Inspect every commit (`git show --stat --oneline <sha>`): drop commits touching only **Fork-Only Paths**, and flag commits mixing upstream files with a fork-only path for Step 4.

**Done when:** Ordered list of non-merge SHAs for this feature alone, every commit inspected.

### 3. Prepare a clean `pr/<slug>` checkout

Check tracked state (`git status --porcelain --untracked-files=no`).

- **In-place (default when tracked files are clean and checkout need not stay on `next`):**
  Record the current branch, fast-forward `main` (`git checkout main`, `git merge --ff-only upstream/main`), then `git checkout -b pr/<slug> main`.
- **Dirty tracked tree or active `next` checkout:** Use the **Worktree fallback** below.

**Done when:** Checked out on `pr/<slug>` at `upstream/main`.

### 4. Cherry-pick with fork-only and dependency guards

Apply the ordered SHAs (`git cherry-pick <sha>`), preserving clean individual commits (offer to squash only if history is noisy/WIP).

- **Mixed commit (upstream + fork-only path):** Strip fork-only changes (`git rm -rf -- <path>` if added, `git checkout upstream/main -- <path>` if modified), `git commit --amend --no-edit`, and record the SHA and stripped paths for Step 6.
- **Cross-feature dependency gate:** If a conflict or missing symbol indicates a genuine dependency on an unmerged upstream PR, abort (`git cherry-pick --abort`), restore the checkout, and ask the user whether to (1) wait for the dependency PR, (2) decouple, or (3) open a stacked/draft PR noting the dependency. Keep `upstream/main` PRs strictly single-feature.

**Done when:** Every target commit is cleanly applied on `pr/<slug>` with zero fork-only hunks.

### 5. Audit every changed path and run tests

1. Run `git diff --name-status upstream/main..HEAD` and verify **every** path:
   - Zero matches against the **Fork-Only Paths** (tracked and local-only) captured in Step 1.
   - Version files (`controller.js`, `.toc`) unchanged unless explicitly intended.
2. Run `npm test` in `companion/` on `pr/<slug>`. A failure caused by an unmerged fork feature triggers the Step 4 dependency gate.

**Done when:** Every diff path audited clean and `npm test` exits 0.

### 6. Push, restore workspace, and stop for confirmation

1. Push: `git push -u origin pr/<slug>`.
2. Restore: `git checkout <original-branch>` (or tear down via **Worktree fallback** below).
3. Present the review package:
   - `upstream/main` base SHA and pushed `origin/pr/<slug>`
   - Extracted commits (SHAs + subjects)
   - `git diff --name-status` audit + any stripped fork-only hunks
   - `npm test` summary
   - Drafted PR title and body for `lucasmenares/forever-ai-companion:main`
4. **Stop here.** End your turn and wait for the user to choose **ready**, **draft**, or **stop** before running Step 7.

### 7. Open the upstream PR (after confirmation)

Open the PR against `lucasmenares/forever-ai-companion` (`--base main --head NafisAli:pr/<slug>`, adding `--draft` if chosen) and return the PR URL.

## Worktree fallback

- **Create:** `git worktree add -b pr/<slug> .scratch/pr-<slug> upstream/main`. Reuse `node_modules` offline via a junction (PowerShell: `New-Item -ItemType Junction -Path .scratch/pr-<slug>/companion/node_modules -Target (Resolve-Path companion/node_modules)`) or run `npm ci` in `.scratch/pr-<slug>/companion`.
- **Teardown:** Remove the junction without recursing into its target first (Windows: `cmd /c rmdir .scratch\pr-<slug>\companion\node_modules`), then `git worktree remove .scratch/pr-<slug>`.
