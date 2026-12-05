---
name: upstream-pr
description: >-
  Extract a single feature from next or a feature branch onto fresh upstream/main
  (pr/<slug>), audit against fork-only files, verify tests, push to origin, and
  prepare an upstream PR. Use when contributing a feature upstream, cherry-picking
  feature commits onto main, or opening a clean PR to upstream/main.
---

# Upstream PR Extraction

Extract exactly one feature onto fresh `upstream/main`, verify it passes tests with zero fork-only files or unrelated fork features, push `pr/<slug>` to `origin`, and confirm with the user before opening the PR on `lucasmenares/forever-ai-companion`.

## Steps

### 1. Capture fork-only paths and fetch upstream

1. **While still on `next`**, read the **Fork-Only Paths** section of [`docs/FORK-WORKFLOW.md`](../../../docs/FORK-WORKFLOW.md). (`docs/FORK-WORKFLOW.md` does not exist on `main`, so capture the list first.)
2. Run `git fetch upstream`.
3. Confirm the target feature (branch name, `--no-ff` merge commit on `next`, or explicit commit range/SHAs) and the PR branch name `pr/<slug>`.

**Done when:** `upstream/main` is fetched and you hold the exact **Fork-Only Paths** list plus the target feature identifier.

### 2. Resolve the exact commits to extract

- **Feature branch merged `--no-ff` into `next`:**
  `git log --reverse --no-merges --format="%H %s" <merge-sha>^1..<merge-sha>^2`
- **Active feature branch off `next` (not yet merged):**
  Find its fork point from `next` (`git merge-base next <feature-branch>`) and list its commits:
  `git log --reverse --no-merges --format="%H %s" <fork-point>..<feature-branch>`
- **Explicit commit range or SHA list (fallback for loose commits on `next`):**
  Order the requested SHAs oldest-first and drop any merge commits.

Inspect each commit's file list (`git show --stat --oneline <sha>`):
- Omit commits that touch *only* paths from **Fork-Only Paths**.
- Note any commit that mixes upstream files with a fork-only path so Step 4 strips the fork-only hunk(s).

**Done when:** You have an ordered list of non-merge SHAs belonging solely to this feature.

### 3. Prepare a clean `pr/<slug>` checkout off `upstream/main`

Check tracked working-tree state with `git status --porcelain --untracked-files=no`.

- **In-place checkout (default when tracked files are clean and the user has not asked to keep the checkout on `next`):**
  1. Record the current branch (usually `next`).
  2. Fast-forward `main` to `upstream/main`: `git checkout main` then `git merge --ff-only upstream/main`.
  3. Create the PR branch: `git checkout -b pr/<slug> main`.
  *(Untracked local files stay untouched and `companion/node_modules` is reused immediately.)*
- **Temporary worktree fallback (when tracked files have uncommitted edits or the active checkout must stay on `next`):**
  1. `git worktree add -b pr/<slug> .scratch/pr-<slug> upstream/main`
  2. To run tests offline, create a junction/symlink to `companion/node_modules` (on Windows PowerShell: `New-Item -ItemType Junction -Path .scratch/pr-<slug>/companion/node_modules -Target (Resolve-Path companion/node_modules)`) or run `npm ci` inside `.scratch/pr-<slug>/companion`.

**Done when:** You have a clean `pr/<slug>` checkout at `upstream/main`.

### 4. Cherry-pick commits with dependency and fork-only guards

Cherry-pick the ordered SHAs onto `pr/<slug>` (`git cherry-pick <sha>`), preserving clean individual commits. Offer to squash only if the commit history is noisy/WIP and the user asks for it.

- **Mixed upstream + fork-only commit:** If an applied commit added or modified any path from **Fork-Only Paths**, remove those fork-only changes from the commit (`git rm -rf -- <path>` if newly added, or `git checkout upstream/main -- <path>` if modified), amend (`git commit --amend --no-edit`), and record the commit SHA and stripped paths for Step 6.
- **Cross-feature / stacked dependency gate:** If a cherry-pick conflict or missing symbol shows that this feature genuinely depends on an unmerged upstream PR (rather than a trivial context conflict), **stop immediately** (`git cherry-pick --abort` if mid-conflict), restore the checkout, and ask the user whether to:
  1. Wait until the dependency PR merges into `upstream/main`,
  2. Decouple this feature from the dependency, or
  3. Re-target as a stacked/draft PR based on the dependency branch (noting the dependency PR).
  Keep `upstream/main` PRs strictly single-feature — never pull another unmerged feature's commits into `pr/<slug>`.

**Done when:** Every target commit is cleanly applied on `pr/<slug>` with zero fork-only hunks remaining.

### 5. Audit the diff and run tests

1. Run `git diff --name-status upstream/main..HEAD` and check **every** listed path:
   - Zero paths match **Fork-Only Paths** from `docs/FORK-WORKFLOW.md`.
   - Zero local/generated artifacts (`.scratch/`, `probe-lab/`, `companion/ForeverAICompanionTray.*`, `companion/ForeverAICompanionTts.*`, `companion/app.ico`) appear in the diff or index.
   - `VERSION` in `companion/src/app/controller.js` and `## Version:` in `addon/ForeverAICompanion/ForeverAICompanion.toc` are unchanged unless explicitly intended.
2. Run `npm test` inside `companion/` on `pr/<slug>`.
   - If a failure is caused by a dependency on an unmerged fork feature, trigger the Step 4 dependency gate.

**Done when:** Every changed path passes the audit and `cd companion && npm test` exits 0.

### 6. Push `pr/<slug>`, restore checkout, and pause for confirmation

1. Push the clean PR branch to the fork: `git push -u origin pr/<slug>`.
2. Restore the workspace:
   - **In-place:** `git checkout <original-branch>` (usually `next`).
   - **Worktree fallback:** Remove the `node_modules` junction first without recursing into its target (Windows: `cmd /c rmdir .scratch\pr-<slug>\companion\node_modules`), then run `git worktree remove .scratch/pr-<slug>`.
3. Present a concise summary and **wait for explicit user confirmation before opening the PR**:
   - Base (`upstream/main` SHA) and pushed branch (`origin/pr/<slug>`)
   - Extracted commits (SHAs + subjects)
   - Diff audit result (`git diff --name-status` list + any stripped fork-only hunks)
   - `npm test` result
   - Drafted PR title and body for `lucasmenares/forever-ai-companion:main`
   - Ask whether to open as **ready**, open as **draft**, or stop at the pushed branch.

**Done when:** `origin/pr/<slug>` is pushed, the checkout is back on `next`, and the review package is presented to the user.

### 7. Open the upstream PR (only after confirmation)

Once the user confirms ready vs. draft, open the PR targeting `lucasmenares/forever-ai-companion` base `main` from head `NafisAli:pr/<slug>` (using the available PR tool or `gh pr create --repo lucasmenares/forever-ai-companion --base main --head NafisAli:pr/<slug>` with `--draft` if requested), and report the PR URL.
