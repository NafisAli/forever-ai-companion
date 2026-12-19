# Issue Tracker: GitHub (`NafisAli/forever-ai-companion`)

Issues and specs live as GitHub Issues on `NafisAli/forever-ai-companion` (`origin`), accessed via `gh` (`>=2.94`).

**Target guard:** File issues only in `NafisAli/forever-ai-companion`. Before the first `gh issue create` of a session, confirm `gh repo view --json nameWithOwner` returns `NafisAli/forever-ai-companion` (in a fork, `gh` can default to `upstream`).

**PRs as a request surface: no.** _(Read by `/triage`; flip to `yes` only if external PRs become triage work.)_

## Conventions

- **Create ("publish to the issue tracker"):** `gh issue create --title "..." --body "..."` (for multi-line bodies in PowerShell 5.1, pipe a here-string: `@' ... '@ | gh issue create --title "..." --body-file -`).
- **Read ("fetch the relevant ticket"):** `gh issue view <n> --json number,title,body,labels,comments`.
- **List:** `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` (add `--label` / `--state` as needed).
- **Sub-issues:** `gh issue create --parent <parent> ...` or `gh issue edit <parent> --add-sub-issue <child>`.
- **Blocking (native dependencies):** `gh issue create --blocked-by <n>,<n> ...` or `gh issue edit <child> --add-blocked-by <blocker>`. Unblocked when every blocker is closed.
- **Count open blockers:** `gh api repos/NafisAli/forever-ai-companion/issues/<n> --jq .issue_dependencies_summary.blocked_by` (`0` = startable). If using `gh issue view <n> --json blockedBy`, filter to open: `--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`.
- **Comment / label:** `gh issue comment <n> --body "..."` · `gh issue edit <n> --add-label "..."` / `--remove-label "..."`.
- **Close:** Post explanation via `gh issue comment <n> --body "..."` first, then `gh issue close <n>` (`gh issue close --comment` drops comments on already-closed issues).

## Wayfinding (`/wayfinder`)

- **Map:** One issue labelled `wayfinder:map` holding Notes / Decisions-so-far / Fog (`gh issue create --label wayfinder:map`).
- **Child ticket:** Linked as a sub-issue (`--parent <map>`) with label `wayfinder:<type>` (`research` / `prototype` / `grilling` / `task`).
- **Frontier:** Open child issues of the map with `0` open blockers and no assignee; first in map order wins.
- **Claim:** `gh issue edit <n> --add-assignee '@me'` as the session's first write.
- **Resolve:** `gh issue comment <n> --body "<answer>"`, `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
- **Parallel research on Windows:** Run parallel `wayfinder:research` subagents in the shared workspace writing reports to `.scratch/research/<slug>.md`, then commit and push each throwaway `research/<slug>` branch sequentially from the coordinator. Afterwards, tag each branch `archive/research/<slug>`, and bring reports that are still useful into `docs/research/` with a dated status header (see its README).
