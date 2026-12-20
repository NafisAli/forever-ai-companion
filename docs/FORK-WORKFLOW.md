# Fork Workflow

How `origin` (`NafisAli/forever-ai-companion`) operates as an autonomous personal fork (`Forever AI Companion Next`) while keeping `main` synced with `upstream` (`lucasmenares/forever-ai-companion`) and enabling on-demand upstream PR extraction.

## Remotes & Branches

| Name | Role | Rule |
| --- | --- | --- |
| `upstream` | `lucasmenares/forever-ai-companion` | Upstream releases and PR target. |
| `origin` | `NafisAli/forever-ai-companion` | Personal fork; default branch on GitHub is `next`. |
| `main` | Pure mirror of `upstream/main` | Fast-forward only from `upstream/main`. |
| `next` | Autonomous fork branch | Daily-driver fork (`Forever AI Companion Next`). Commit directly or merge feature branches freely; keep history linear-safe (no force-push) and merge `main` into `next` periodically. |
| `feat/<slug>` | Optional feature branch | Branched off `next` whenever isolating larger work or experiments is helpful. |
| `pr/<slug>` | Clean upstream PR branch | Branched from fresh `main` (`upstream/main`) on demand by an agent; contains one feature ported to upstream identity and standards. |

## Fork-Only Paths

Reference list audited by `upstream-pr` — none of these paths belong in an upstream PR (`upstream/main..HEAD`). Add any new fork-only path here.

### Tracked on `next`

- `AGENTS.md`
- `CLAUDE.md` (imports `AGENTS.md` for Claude Code)
- `.agents/`
- `.claude/` (Claude Code pointers to `.agents/skills/`)
- `docs/FORK-WORKFLOW.md`
- `docs/agents/`
- `GLOSSARY.md`
- `docs/adr/`
- `docs/research/`
- `.out-of-scope/`
- `companion/src/identity.js` (fork edition identity defaults; upstream PRs omit fork identity changes)

`next` may also freely modify `README.md`, `.gitignore`, `VERSION`, `## Version:` (with its Lua twin `ns.ADDON_VERSION`, which a test keeps equal), and visual assets (`app.ico` / `icon-*.png`) — `upstream-pr` excludes or adapts those when extracting a PR for `upstream/main`.

### Local-only (`.git/info/exclude`)

```gitignore
# Local scratch & experiments
.scratch/
probe-lab/

# Dev-mode runtime helpers written into companion/ (env.dataDir in dev mode)
companion/ForeverAICompanionTray.exe
companion/ForeverAICompanionTray.exe.source-sha256
companion/ForeverAICompanionNextTray.exe
companion/ForeverAICompanionNextTray.exe.source-sha256
companion/ForeverAICompanionTts.cs
companion/ForeverAICompanionTts.dll
companion/ForeverAICompanionTts.dll.source-sha256
companion/ForeverAICompanionNextTts.cs
companion/ForeverAICompanionNextTts.dll
companion/ForeverAICompanionNextTts.dll.source-sha256
companion/app.ico
```

## Developing on `next` & Contributing Upstream

1. Work directly on `next` (or branch `feat/<slug>` off `next` when convenient) without policing commit hygiene for upstream cherry-picks.
2. Keep tracked addon sources under `addon/ForeverAICompanion/` (mapped to `ForeverAICompanionNext/` at bundle/install time per [`docs/adr/0006-fork-edition-isolation.md`](adr/0006-fork-edition-isolation.md)) so `git merge main` merges cleanly.
3. Verify with `npm test` in `companion/`.
4. When you want to contribute a feature upstream, invoke the `upstream-pr` skill ([`.agents/skills/upstream-pr/SKILL.md`](../.agents/skills/upstream-pr/SKILL.md)) to extract and adapt that feature onto a fresh `pr/<slug>` branch off `upstream/main`.

## Syncing Upstream (`main` → `next`)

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
3. **Resolving divergence or squash-merged upstream PRs:** Keep fork edition isolation intact (identity, `FAIN` framing, `47465+` ports, emerald theme/icons, disabled upstream updater & legacy cleanup, English-first test posture) while integrating upstream bugfixes and features. For upstream squash-merges of your own features, prefer upstream's implementation where equivalent while preserving fork-only features. Verify `npm test` in `companion/`, then commit the merge. `rerere.enabled=true` caches resolutions.
4. Push `next` (`git push origin next`) and prune any landed `pr/<slug>` branches.

## Fresh Clone Setup

```bash
git config rerere.enabled true
gh repo set-default NafisAli/forever-ai-companion
```

Then append the **Local-only (`.git/info/exclude`)** block above to `.git/info/exclude`.
