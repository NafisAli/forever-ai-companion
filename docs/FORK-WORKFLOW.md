# Fork Workflow

How this fork (`origin`: `NafisAli/forever-ai-companion`) stays playable with local features and agent tooling while contributing clean, single-feature pull requests back to `upstream` (`lucasmenares/forever-ai-companion`).

## Remotes & Branches

| Name | Role | Rules |
| --- | --- | --- |
| `upstream` | `lucasmenares/forever-ai-companion` | Source of truth for upstream releases and PR targets. |
| `origin` | `NafisAli/forever-ai-companion` | Personal fork; default branch on GitHub is `next`. |
| `main` | Pure mirror of `upstream/main` | Fast-forward only from `upstream/main`. Commit all work elsewhere. |
| `next` | Integration & playable fork branch | Holds fork-only files directly plus `--no-ff` merges of active feature branches. Long-lived; merge `main` into it rather than rebasing/force-pushing. |
| `<feature>` / `feat/<slug>` | Feature development branch | Branched from `next` so `AGENTS.md`, skills, and live fork features are available while building and play-testing. |
| `pr/<slug>` | Clean upstream PR branch | Branched from fresh `main` (`upstream/main`); contains only the extracted upstream commits for one feature. |

## Fork-Only Paths

Authoritative list of paths that belong only on this fork and must never appear in an upstream PR diff (`main..HEAD`):

- `AGENTS.md`
- `.agents/`
- `docs/FORK-WORKFLOW.md`
- `docs/agents/`
- `GLOSSARY.md`
- `docs/adr/`
- `.out-of-scope/`

Local-only paths (excluded via `.git/info/exclude`, never tracked anywhere):

- `.scratch/` (temporary notes, prototypes, experiments)
- `probe-lab/`
- `companion/ForeverAICompanionTray.exe`
- `companion/ForeverAICompanionTray.exe.source-sha256`
- `companion/ForeverAICompanionTts.cs`
- `companion/ForeverAICompanionTts.dll`
- `companion/ForeverAICompanionTts.dll.source-sha256`
- `companion/app.ico`

> Keep upstream's `README.md` and `.gitignore` untouched by fork-only edits so `upstream/main` merges cleanly. Whenever you add a new fork-only file or folder to `next`, add its path to the list above.

## Developing a Feature

1. Start from an up-to-date `next`:
   ```bash
   git checkout next
   git checkout -b feat/<slug>
   ```
2. Keep fork-only edits (`AGENTS.md`, `.agents/`, `docs/FORK-WORKFLOW.md`) in separate commits directly on `next` rather than mixing them into feature commits.
3. Verify with `npm test` inside `companion/`.
4. Integrate into `next` with a merge commit so the feature boundary stays clear:
   ```bash
   git checkout next
   git merge --no-ff feat/<slug>
   ```

## Contributing a Feature Upstream

When a feature is ready for `upstream/main`, extract only its upstream commits onto fresh `main` into a `pr/<slug>` branch, verify tests pass without fork-only files, and open the PR against `lucasmenares/forever-ai-companion:main`.

Agents have a dedicated procedure for this in [`.agents/skills/upstream-pr/SKILL.md`](../.agents/skills/upstream-pr/SKILL.md) (triggers on requests like *"prepare an upstream PR for `<feature>`"* or *"extract `<feature>` onto main"*).

High-level flow:
1. Fetch `upstream` and fast-forward `main` to `upstream/main`.
2. Create `pr/<slug>` from `main` and `cherry-pick` only the feature's non-merge commits.
3. Audit `git diff --name-status main..HEAD` against **Fork-Only Paths** above (stripping any accidentally mixed fork-only hunks).
4. Run `npm test` inside `companion/` on the clean PR branch.
5. Push `pr/<slug>` to `origin`, return to `next`, and open the PR targeting `upstream/main`.
6. If the feature genuinely depends on an unmerged upstream PR, keep them separate: wait for the dependency to land, decouple it, or open a stacked/draft PR noting the dependency.

## Syncing with Upstream & Post-Merge Cleanup

Run this whenever `upstream/main` advances (including after one of your PRs is merged upstream):

1. Fast-forward `main` to `upstream/main` and mirror to `origin`:
   ```bash
   git fetch upstream
   git checkout main
   git merge --ff-only upstream/main
   git push origin main
   ```
2. Merge `main` into `next`:
   ```bash
   git checkout next
   git merge main
   ```
3. **If upstream squash-merged or edited one of your PRs:** `git merge main` may flag conflicts where `next` already carries the original feature commits. Resolve in favor of upstream's version (`git checkout --theirs <file>` where appropriate, preserving unrelated fork features), verify `cd companion && npm test`, and complete the merge. `rerere.enabled=true` records resolutions to reduce repeat conflict work.
4. Push `next` to `origin` (`git push origin next`).
5. Clean up obsolete branches for features that have landed upstream:
   ```bash
   git branch -d feat/<slug> pr/<slug>          # use -D if upstream squash-merged
   git push origin --delete pr/<slug>           # and feat/<slug> if pushed
   ```

## Fresh Clone Setup

On a new machine or fresh clone, configure `rerere` and add the local-only excludes to `.git/info/exclude` (keeping upstream's `.gitignore` untouched):

```bash
git config rerere.enabled true
gh repo set-default NafisAli/forever-ai-companion
```

Append to `.git/info/exclude`:

```gitignore
# Local scratch & experiments
.scratch/
probe-lab/

# Dev-mode runtime helpers written into companion/ (env.dataDir in dev mode)
companion/ForeverAICompanionTray.exe
companion/ForeverAICompanionTray.exe.source-sha256
companion/ForeverAICompanionTts.cs
companion/ForeverAICompanionTts.dll
companion/ForeverAICompanionTts.dll.source-sha256
companion/app.ico
```
