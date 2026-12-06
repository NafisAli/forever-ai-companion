# Fork Workflow

How `origin` (`NafisAli/forever-ai-companion`) stays playable with local features and agent tooling while sending clean, single-feature PRs to `upstream` (`lucasmenares/forever-ai-companion`).

## Remotes & Branches

| Name | Role | Rule |
| --- | --- | --- |
| `upstream` | `lucasmenares/forever-ai-companion` | Upstream releases and PR target. |
| `origin` | `NafisAli/forever-ai-companion` | Personal fork; default branch on GitHub is `next`. |
| `main` | Pure mirror of `upstream/main` | Fast-forward only from `upstream/main`. |
| `next` | Playable integration branch | Holds fork-only commits directly plus `--no-ff` merges of features. Merge `main` into `next`; keep history linear-safe (no rebase/force-push). |
| `feat/<slug>` | Feature branch | Branched from `next` so agent tooling and live fork features are available during development. |
| `pr/<slug>` | Clean upstream PR branch | Branched from fresh `main` (`upstream/main`); contains one feature's upstream commits only. |

## Fork-Only Paths

Authoritative list audited by `upstream-pr` — none of these paths belong in an upstream PR (`main..HEAD`). Add any new fork-only path here.

### Tracked on `next`

- `AGENTS.md`
- `.agents/`
- `docs/FORK-WORKFLOW.md`
- `docs/agents/`
- `GLOSSARY.md`
- `docs/adr/`
- `.out-of-scope/`

Keep `README.md` and `.gitignore` upstream-only so `upstream/main` merges cleanly.

### Local-only (`.git/info/exclude`)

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

## Developing & Contributing a Feature

1. Branch off `next`: `git checkout next` → `git checkout -b feat/<slug>`.
2. Keep edits to **Fork-Only Paths** in separate commits on `next` so feature commits stay upstream-clean.
3. Verify with `npm test` in `companion/`.
4. Integrate into `next` with a merge commit (`git checkout next` → `git merge --no-ff feat/<slug>`).
5. To contribute the feature to `upstream/main`, run the `upstream-pr` skill ([`.agents/skills/upstream-pr/SKILL.md`](../.agents/skills/upstream-pr/SKILL.md)).

## Syncing Upstream & Post-Merge Cleanup

Run whenever `upstream/main` advances (including after one of your PRs lands upstream):

1. Fast-forward `main` and mirror to `origin`:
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
3. **Squash-merged or edited upstream PRs:** When `next` already holds the original feature commits and `git merge main` conflicts, take upstream's resolution (`git checkout --theirs <file>` where appropriate, preserving unrelated fork features), verify `npm test` in `companion/`, and commit the merge. `rerere.enabled=true` caches resolutions.
4. Push `next` (`git push origin next`) and remove landed branches:
   ```bash
   git branch -d feat/<slug> pr/<slug>   # -D if upstream squash-merged
   git push origin --delete pr/<slug>    # and feat/<slug> if pushed
   ```

## Fresh Clone Setup

```bash
git config rerere.enabled true
gh repo set-default NafisAli/forever-ai-companion
```

Then append the **Local-only (`.git/info/exclude`)** block above to `.git/info/exclude`.
