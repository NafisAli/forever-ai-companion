> **Research snapshot, not current fact.** Written 25 Dec 2026 against `pingdotgg/t3code` commit `b51663e0`, npm registry metadata for `@agentclientprotocol/claude-agent-acp` (`0.119.2`), local `agy` `1.6.4`, and `forever-ai-companion` on branch `next` (`VERSION` `2.2.1`).
>
> **Related:** Issue [#97](https://github.com/NafisAli/forever-ai-companion/issues/97) ("Update the Claude ACP adapter and Antigravity CLI from the companion window"); [ADR-0006](../adr/0006-fork-edition-isolation.md), [ADR-0007](../adr/0007-acp-first-engine-and-session-lifecycle.md), and [ADR-0018](../adr/0018-runtime-model-catalog.md); prior research snapshot [t3code-acp-architecture.md](t3code-acp-architecture.md).
>
> **Check against the code before relying on it.** External repositories, npm versions, and `forever-ai-companion` files move over time; re-verify line references and registry versions before implementing.

# Provider Self-Update Research (Claude ACP Adapter & Antigravity CLI)

- **Ticket:** `NafisAli/forever-ai-companion#97`
- **Primary Sources Inspected:**
  - `pingdotgg/t3code` at commit `b51663e0`:
    - `apps/server/src/provider/ProviderInstallationGate.ts`
    - `apps/server/src/provider/providerMaintenanceRunner.ts`
    - `apps/server/src/provider/providerMaintenanceCommandCoordinator.ts`
    - `apps/server/src/provider/providerCompatibility.ts`
    - `apps/server/src/provider/ProviderAutoUpdate.ts`
    - `apps/server/src/provider/Drivers/ClaudeMaintenance.ts`
    - `apps/server/src/provider/Drivers/AntigravityDriver.ts`
    - `apps/server/src/provider/AntigravityInstallation.ts`
    - `apps/server/src/provider/antigravityCliRelease.ts`
    - `apps/server/src/provider/antigravityAuthSupport.ts`
    - `apps/server/src/provider/providerInstallation.ts`
    - `packages/provider-core/src/server/maintenanceResolver.ts`
    - `packages/provider-core/src/server/ProviderLatestVersions.ts`
  - `forever-ai-companion` (current `next` codebase):
    - `GLOSSARY.md`
    - `docs/adr/0018-runtime-model-catalog.md` (and `docs/adr/` directory listing through `0021`)
    - `companion/src/acp/claude.js`, `companion/src/acp/antigravity.js`, `companion/src/acp/engine.js`, `companion/src/acp/turn.js`
    - `companion/src/claude-code.js`, `companion/src/config.js`, `companion/src/providers/index.js`
    - `companion/src/turns/dispatcher.js`, `companion/src/models/catalog.js`, `companion/src/models/sources/session-discovery.js`, `companion/src/models/sources/claude-code.js`
    - `companion/src/app/cli-adapters.js`, `companion/src/app/controller.js`, `companion/src/app/server.js`, `companion/src/app/ui.html`
  - External primary sources (read-only):
    - npm registry via `npm view @agentclientprotocol/claude-agent-acp` and `npm view @anthropic-ai/claude-agent-sdk@0.3.355`
    - Local CLI check: `%LOCALAPPDATA%\agy\bin\agy.exe --version` (`1.6.4`) and `agy update --help`

---

## Executive Summary

Issue #97 proposes adding in-app updates for the **Claude ACP adapter** (`@agentclientprotocol/claude-agent-acp`) and **Antigravity CLI** (`agy`) from the AI step of the companion app window. Inspecting `pingdotgg/t3code` (`b51663e0`) alongside `forever-ai-companion` confirms that Issue #97's core instincts are sound, and surfaces **five concrete findings and recommended adjustments**:

1. **T3 Code's `Drivers/ClaudeMaintenance.ts` updates the Claude Code CLI, not the ACP adapter.** It targets `@anthropic-ai/claude-code` (or the native launcher at `~/.local/bin/claude.exe` / `claude/versions/`), reading `autoUpdatesChannel` and polling `https://downloads.claude.ai/claude-code-releases/{channel}`. Our adapter update flow is closer to T3 Code's `AntigravityInstallation.ts` **side-by-side versioned staging + validate-before-activate** pattern than to `ClaudeMaintenance.ts`.
2. **`discoverViaSession()` does not verify `verifyClaudeAcpLockdown`.** Our existing `companion/src/models/sources/session-discovery.js` only runs `initialize` → `session/new` → `session/close`. The pre-activation smoke probe for a newly installed adapter **must** explicitly run `verifyClaudeAcpLockdown(initResult)` *before* trusting the new folder or persisting `claudeCode.acpUpdated`.
3. **In-place `agy update` is the right choice for `forever-ai-companion` (skip `AntigravityInstallation.ts`'s managed download).** T3 Code's `AntigravityInstallation.ts` is 2,091 lines of cross-platform archive downloading, SHA-512 verification, disk-space checks, resumable transfers, symlink guards, and `proper-lockfile` leases. Because our players already install `agy` and `agy update` works cleanly in place (with `AGY_CLI_DISABLE_AUTO_UPDATE` removed via `undefined`/omission), a managed copy is disproportionate complexity. However, we **must** drain/block active turns and close warm `agy` ACP processes before running `agy update` on Windows so `agy.exe` is not locked.
4. **Skip `ProviderAutoUpdate` (24h auto-updates); add only a lightweight passive update notice (`versionAdvisory` simplified).** Automatic background updates add persistent state (`attempts`, `installAt`), cross-process work-lease worries, and surprise version changes during WoW play. A manual **Update** button paired with a cached, non-blocking "Update available: X → Y" hint when opening the AI step (or clicking check) delivers nearly all of the value at a fraction of the complexity.
5. **Amend ADR-0018 rather than creating a conflicting ADR number — or decide between amending ADR-0018 and adding ADR-0022.** `docs/adr/0018-runtime-model-catalog.md` already exists and has already received two dated consequence amendments (`#75` and `#94`). Adding a short dated amendment for `#97` directly matches repository convention, unless the maintainer prefers a dedicated `docs/adr/0022-provider-self-update.md` covering both adapters' update lifecycle and turn gating.

---

## 1. Deep Dive: `pingdotgg/t3code` (`b51663e0`) Provider Maintenance Architecture

### 1.1 Turn Draining & Exclusion (`ProviderInstallationGate.ts`)

- **Source:** `apps/server/src/provider/ProviderInstallationGate.ts` (lines 1–206)
- **Two-semaphore fair reader/writer lock (`InstanceGate`, lines 21–27, 117–121):**
  - `turnstile`: `Semaphore.makeUnsafe(1)` — prevents starvation. Because a semaphore lets smaller requests (`1` permit) overtake a waiting larger one (`ROOM_PERMITS = Number.MAX_SAFE_INTEGER`), an update **first** acquires `turnstile` so new turns queue behind it.
  - `room`: `Semaphore.makeUnsafe(ROOM_PERMITS)` — normal provider work (`execute`, lines 128–157) passes through `turnstile` immediately (releasing it) and holds `1` permit from `room`. An update (`update`, lines 159–194) holds `turnstile` and takes **all** `ROOM_PERMITS` to wait for in-flight work to finish.
- **Session idle-release wake (`lines 15–19, 177–180`):** Once all room permits are acquired, no new session can register; the gate signals `Deferred.succeed(session.requestIdleRelease, undefined)` on every tracked `RunningSession` and awaits `session.closed`.
- **Bounded drain with timeout (`lines 182–187`):** `providerMaintenanceRunner.ts` passes `UPDATE_DRAIN_TIMEOUT = Duration.seconds(5)` (line 53). If in-flight turns do not finish within 5 seconds, `onTimeout` either drops the automatic update silently (`dropIfBusy: true`) or fails with `UPDATE_BUSY_MESSAGE`: `"Active turns or a running server are using this provider. Finish or stop them, then try updating again."` (lines 54–55, 783–789).
- **Cross-server marker (`lines 41–44, 134–142, 190`):** Before spawning the updater, `marker.hold(installation)` writes a lock file so other T3 servers on the same machine wait (polling every 1s) instead of launching against a binary being replaced.
- **Deadlock prevention (`line 169`):** Multiple instance IDs sharing an installation are sorted before acquiring their gates.

### 1.2 No-Timeout Execution, Verification & Error Extraction (`providerMaintenanceRunner.ts`)

- **Source:** `apps/server/src/provider/providerMaintenanceRunner.ts` (lines 1–952)
- **No timeout on the installer (`lines 240–243`):**
  > *"No timeout: killing an installer mid-install leaves the provider half-replaced (npm has moved the old package and its shims aside; `claude update` leaves a truncated binary), and an installer still running must keep the update's locks until it exits."*
- **Safe process spawning (`lines 132–168`):**
  - `stdin: "ignore"` so an interactive prompt sees EOF instead of hanging forever.
  - Merges host env with `input.env` (after stripping AppImage runtime vars on Linux).
  - Routes through `resolveSpawnCommand(...)` so Windows `.cmd`/`.bat` shims use shell dispatch cleanly.
  - Samples progress lines at `UPDATE_PROGRESS_INTERVAL = 1s`, stripping VT/ANSI escape codes, capping line length at 200 chars, and capping partial lines at 4,096 chars (`lines 49–52, 180–205, 247–266`).
  - Captures stdout/stderr up to `UPDATE_OUTPUT_MAX_BYTES = 10_000` (`line 47`).
- **Disconnecting caller safety (`lines 909–934`):** The update runs forked in `serviceScope`, so a disconnected UI/client does not kill an installer mid-flight. Server shutdown interrupts it and marks state `"failed"` (`"Update stopped before it finished."`) unless `settled` is already `true`.
- **Single-flight + lock-recheck sequence (`lines 594–624, 686–720, 734–781`):**
  1. Acquire target & lock key via `commandCoordinator.withCommandLock(...)`.
  2. Re-resolve maintenance capabilities (`{ fresh: true }`) in case the executable changed while waiting.
  3. Run a pre-update refresh (`fallbackToStale: false`) — if already `current`, finish immediately with `"Already up to date."` (`lines 697–719`).
  4. Drain via `installationGate.update(...)`, recheck ownership, call `providerRegistry.prepareUpdate(sharingInstances)`, then run the command.
- **Post-command verification (`lines 829–885`):**
  - Invalidates cached latest version (`invalidateLatestProviderVersion`).
  - Calls `providerRegistry.refreshAfterUpdate(...)` with `fallbackToStale: false` (`line 478`).
  - Checks that the provider is still installed, not in a fatal startup error, matches `targetVersion` (if pinned), and is no longer `behind_latest`. Otherwise reports status `"unchanged"` with a specific diagnostic message rather than blindly claiming success.
- **Error-line extraction heuristic (`lines 316–356`):**
  - Strips VT codes and splits both `stderr` and `stdout` into non-empty lines.
  - For **npm**, locates `/^npm (?:error|ERR!) code E/` and picks the **first** subsequent line that does not match `NPM_ERROR_DETAIL` (skipping `code`, `syscall`, `path`, `dest`, `errno`, `file`, and `"A complete log of this run"`).
  - Otherwise prefers, in order:
    1. Last line matching `/\bE(?!RROR\b)[A-Z]{2,}: /` (POSIX/Node error codes like `EACCES:`, `EPERM:`, `EBUSY:`).
    2. Last line matching `/error|fail/i` (excluding npm's `"A complete log of this run can be found"`).
    3. Last non-empty line of stderr, then stdout.

### 1.3 Concurrency & Single-Flight Dedup (`providerMaintenanceCommandCoordinator.ts`)

- **Source:** `apps/server/src/provider/providerMaintenanceCommandCoordinator.ts` (lines 1–234)
- **Three layers of serialization (`lines 140–186`):**
  1. `runningTargetsRef` (`Set<string>`): **immediate rejection** if the exact same `targetKey` is already running (`makeAlreadyRunningError` → `"An update is already running for this provider."`), rather than queuing a duplicate click.
  2. `KeyedLock` on `lockKey`: **in-process queuing** if two different targets share the same underlying installer/package manager (e.g., Homebrew lock). Calls `onQueued` while waiting.
  3. `withMachineLock(lockKey)` (`lines 42–78`): **cross-server file lock** via `proper-lockfile` under `os.tmpdir()/t3code-provider-updates/<sha256>`, with 60s stale window and 10s heartbeat. If the temp dir is unusable, logs a warning and runs anyway.
- **Work leases (`lines 80–138`):** Active servers hold `work-<uuid>` lock files so `ProviderAutoUpdate` can avoid updating a CLI while another T3 server on the machine is busy.

### 1.4 Compatibility Policy, `versionAdvisory`, & Latest-Version Caching

- **`providerCompatibility.ts` (`lines 1–156`):**
  - Validates manifest-driven SemVer policy structs (`driver`, `t3CodeRange`, optional `versionPattern`, `recommendedRange`, `recommendedVersion`, `ranges[]` mapped to `supported | graceful | unsupported | broken | unknown`).
  - `applyProviderCompatibility` (`lines 125–156`) rates both the installed version and `versionAdvisory.latestVersion` (attaching `latestVersionStatus`).
  - `brokenRuntimeError` (`lines 112–123`) refuses to launch runtimes rated `broken`.
- **`versionAdvisory` (`packages/provider-core/src/server/maintenanceResolver.ts`, lines 1585–1629, 1705–1748):**
  - `createProviderVersionAdvisory` returns `{ status, currentVersion, latestVersion, updateCommand, canUpdate, canInstallVersion, checkedAt, message }`.
  - `fetchNpmLatestVersion` (`lines 1616–1629`) hits `https://registry.npmjs.org/<pkg>/latest` directly via HTTP with a `4_000 ms` timeout (`LATEST_VERSION_TIMEOUT_MS`, line 43) instead of spawning `npm view` (noting at lines 47–49 that killing `npm view` leaves a partial packument download in npm's cache tmp dir).
  - `enrichProviderSnapshotWithVersionAdvisory` (`lines 1705–1748`) compares `installedVersion ?? version` against `latestVersion` (yielding `"current"` or `"behind_latest"`).
- **`ProviderLatestVersions.ts` (`lines 1–126`):**
  - In-memory TTL cache: `FOUND_TTL = 1 hour`, `MISSING_TTL = 1 minute` (`lines 12–13`).
  - Deduplicates concurrent in-flight lookups via `Deferred` (`lines 55–103`).
  - Runs each lookup **uninterruptibly** (`Effect.forkIn(scope)`, lines 95–98) so a cancelled caller never aborts an HTTP/npm lookup mid-flight.
  - Keeps `lastKnown` non-null versions across invalidations and transient failures so update notices do not flicker on a brief network blip (`lines 41–49, 105–108`).

### 1.5 Automatic Updates (`ProviderAutoUpdate.ts`)

- **Source:** `apps/server/src/provider/ProviderAutoUpdate.ts` (lines 1–131)
- **Gating (`lines 20–33`):** Requires both `autoUpdateProviders` AND `enableProviderUpdateChecks`, plus no active local provider work (`!KeepAwake.hasProviderWork`) and no remote/sibling server work lease (`!machineBusy`).
- **Schedule (`lines 119–129`):** First sweep runs 5 minutes after startup; subsequent sweeps run every 30 minutes.
- **24-hour soak & single retry (`lines 13, 61–100`):**
  - Persists `(installation, version, install_at, attempts)` in SQLite table `provider_auto_update_releases`.
  - When a new `latest` version appears (or returns after changing), sets `install_at = now + 86_400_000` (1 day) and `attempts = 0`.
  - Skips releases whose `latestVersionStatus` is `"broken"` or `"unsupported"` (deleting the row).
  - Skips if `now < install_at` or `attempts >= 2` (initial attempt + 1 retry a day later).
  - Passes `dropIfBusy: true` and a `canStart(candidateVersion)` callback that re-verifies eligibility and confirms the installer's candidate version still matches the soaked `latest`.
  - Only increments `attempts` if `updateState.finishedAt` actually changed (so a dropped/busy attempt does not burn a retry).

### 1.6 `Drivers/ClaudeMaintenance.ts` (Important Distinction!)

- **Source:** `apps/server/src/provider/Drivers/ClaudeMaintenance.ts` (lines 1–120)
- **What it actually updates:** It manages the **Claude Code CLI** (`@anthropic-ai/claude-code`), **not** `@agentclientprotocol/claude-agent-acp`.
- Configures `nativeUpdate: { args: ["update"], requiresCommandPath: true }` restricted to `~/.local/bin/claude.exe`, `~/.local/share/claude/`, or `/claude/versions/` (`lines 31–44`).
- For native installs (`lockKey === "claudeAgent-native"`), reads `autoUpdatesChannel` (`"latest" | "stable"`) across user `settings.json`, managed settings, and `managed-settings.d/*.json`, then fetches the latest version from `https://downloads.claude.ai/claude-code-releases/${channel}` with a 4s timeout (`lines 21–25, 47–101`).

### 1.7 `AntigravityInstallation.ts`, `AntigravityDriver.ts`, & `antigravityCliRelease.ts`

- **Sources:**
  - `apps/server/src/provider/AntigravityInstallation.ts` (2,091 lines)
  - `apps/server/src/provider/Drivers/AntigravityDriver.ts` (lines 140–325, 516–614)
  - `apps/server/src/provider/antigravityCliRelease.ts` (lines 1–58)
  - `apps/server/src/provider/antigravityAuthSupport.ts` (lines 253–257, 330–335)
- **Managed copy architecture (`AntigravityInstallation.ts`):**
  - Stores releases in `<managedDirectory>/versions/<sha512-prefix-64>/` with an atomic pointer file `<managedDirectory>/active.json` (`lines 80–89, 251–258, 1246, 1261, 1543–1575`).
  - Fetches release manifests from `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests` (`antigravityCliRelease.ts:3–4`), validating `version`, exact Google Cloud Storage URL pattern (`https://storage.googleapis.com/antigravity-public/antigravity-cli/...`), and 128-hex `sha512` (`lines 6–57`).
  - Checks free disk space (`512 MiB` download + `512 MiB` exe + `256 MiB` margin = `1,280 MiB`, `lines 70–73, 1347–1354`).
  - Downloads with HTTP range resume and up to 3 stalled retries (`45 min` timeout, `lines 64–65, 1369–1447`), verifies SHA-512, stages into a temp dir, runs `validate(executable, asset.version)` *before* swapping `active.json`, and removes the new folder on activation failure (`lines 1511–1575`).
  - Uses `proper-lockfile` on `managedDirectory` and per-release locks so active sessions keep holding the old release directory; `pruneInactiveReleases` deletes old folders only when unleased (`lines 576–595, 1233–1240, 1597–1598`).
  - **Key insight for Issue #97 (`providerMaintenanceRunner.ts:794–798`):** Because a managed install lands *beside* the runtime that open sessions hold, **nothing drains** during a managed download/verify!
- **In-place `agy update` path (`AntigravityDriver.ts:140–293, 557–567`):**
  - For standalone user-installed `agy` on `PATH`, T3 Code **still** supports `agy update` directly (with `requireVerifiedLatestVersion: true` and `lookupLatestVersion: installation.fetchChannelVersion`).
  - **Critical env detail (`AntigravityDriver.ts:140–147`):** Normal launches set `AGY_CLI_DISABLE_AUTO_UPDATE: "true"` (`antigravityAuthSupport.ts:255–256, 333` — *"agy's troubleshooting docs specify `"true"`; the interactive CLI keeps self-updating with `"1"`"*). When running `agy update`, T3 explicitly sets `AGY_CLI_DISABLE_AUTO_UPDATE: undefined` (and any case-variant) so `agy` is allowed to update itself.

---

## 2. Current `forever-ai-companion` Baseline & Constraints

### 2.1 Claude ACP Adapter (`companion/src/acp/claude.js`)

- **Pinned version & install path (`lines 25–26, 44–58`):**
  - `DEFAULT_CLAUDE_ACP_VERSION = '0.117.1'`, `CLAUDE_ACP_PACKAGE = '@agentclientprotocol/claude-agent-acp'`.
  - Installed under `<env.dataDir>/tools/claude-acp/<version>/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js`.
  - `config.js:61` defaults `claudeCode: { ..., acpBin: null, acpVersion: '0.117.1' }`.
- **Resolution order (`findClaudeAcp`, lines 118–155):**
  1. `cfgClaudeCode.acpBin` (if absolute and exists) → `source: 'config'`.
  2. `<dataDir>/tools/claude-acp/<version>` (requires `findNode()`) → `source: 'managed'`.
  3. `PATH` (`claude-agent-acp.cmd` / `claude-agent-acp`, requires `findNode()` on Windows) → `source: 'path'`.
- **Windows `--build-sea` `.exe` constraint (`findNode` / `findNpm`, lines 61–103):**
  - Inside a packaged Windows SEA `.exe`, `process.execPath` is the companion binary, not `node.exe`. `findNode()` scans `PATH`, `%ProgramFiles%\nodejs\node.exe`, `%LOCALAPPDATA%\Programs\nodejs\node.exe`, and Scoop shims.
  - `findNpm()` prefers `node_modules/npm/bin/npm-cli.js` invoked directly via `node.exe` (`shell: false`), falling back to `npm.cmd` / `npm` on `PATH`.
  - If the player has no global Node.js (`>=22` per npm `engines`), managed Claude ACP install/update is unavailable and the companion falls back to `claude -p`.
- **Bundled Claude Code override from #94 (`claudeAcpEnv`, lines 158–181):**
  - Always sets `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2: '1'`.
  - Reads `node_modules/@anthropic-ai/claude-agent-sdk/package.json`'s `claudeCodeVersion`. If the player has their own native `claude` executable (not `.cmd`) newer than bundled, sets `CLAUDE_CODE_EXECUTABLE` (unless already set in `process.env`).
- **Existing installer gaps (`installClaudeAcp`, lines 202–268):**
  - Single-flight via module-level `installing` promise (`line 210`).
  - Uses a **hard 5-minute timeout** (`timeout: 5 * 60000`, lines 231, 244).
  - Checks only that `dist/index.js` exists after `npm install` (`lines 253–255`); does **not** spawn the server, check `verifyClaudeAcpLockdown`, or verify `>=1` model.
  - Errors return raw `stderr || e.message` without extracting the useful error line.
  - `claude-acp-install` in `companion/src/app/cli-adapters.js:43–49` short-circuits if `acp.installed` is already `true` — there is no update endpoint today.
- **Lockdown verification (`verifyClaudeAcpLockdown`, lines 318–324):**
  - Requires `protocolGen === 'v2'` (`'info' in initResult`) AND `Boolean(initResult?.capabilities?.session?.systemPrompt?.mode?.override)`.
  - Throws with `code = 'CLAUDE_ACP_LOCKDOWN_FAILED'`.
  - **Gap:** `companion/src/models/sources/session-discovery.js:14–22` does **not** call `verifyClaudeAcpLockdown`! A smoke probe for Issue #97 must invoke it explicitly after `initialize`.

### 2.2 Antigravity CLI (`companion/src/acp/antigravity.js`)

- **Discovery (`antigravityCandidates` / `findAntigravity`, lines 46–73):** Checks configured absolute `cfg.antigravity.bin`, `%LOCALAPPDATA%\agy\bin\agy.exe` (`source: 'native'`), `PATH` (`agy.exe` / `agy.cmd`), `%USERPROFILE%\.local\bin\agy.exe`, and Scoop shims.
- **Environment sanitization (`cleanAntigravityEnv`, lines 32–42):** Strips every `ANTIGRAVITY_*`, `GEMINI_*`, `SSH_*`, and `AGY_*` variable, then sets `AGY_CLI_DISABLE_AUTO_UPDATE = 'true'`.
  - For running `agy update`, we must pass an env that **omits** `AGY_CLI_DISABLE_AUTO_UPDATE` (while still stripping unrelated vars or passing the host env cleanly).
- **Auth check (`antigravityAuthStatus`, lines 84–117):** Spawns `agy acp --stdio` (isolated `--gemini-dir` unless `useDefaultProfile` is true) and calls `initialize` → `session/list`.
- **No version check today:** Nothing in `companion/src/` currently calls `agy --version` or displays the installed `agy` version in the UI.

### 2.3 External Primary Source Checks (Read-Only, 25 Dec 2026)

| Source | Command / Query | Observed Result |
| :--- | :--- | :--- |
| npm `@agentclientprotocol/claude-agent-acp` | `npm view @agentclientprotocol/claude-agent-acp version dist-tags dependencies engines time --json` | `latest`: **`0.119.2`** (published `2026-12-22T13:43:31.624Z`); `preview`: `0.119.3-preview.15`; `engines.node`: `>=22`; `@anthropic-ai/claude-agent-sdk`: **`0.3.355`** (vs `0.3.341` in `0.117.1`). |
| npm `@anthropic-ai/claude-agent-sdk@0.3.355` | `npm view @anthropic-ai/claude-agent-sdk@0.3.355 claudeCodeVersion --json` | `"2.1.355"` |
| Local `agy` | `%LOCALAPPDATA%\agy\bin\agy.exe --version` | **`1.6.4`** (already newer than `1.6.3` cited in #97). |
| Local `agy update --help` | `& agy update --help` | Exit code `1`, prints `Usage of update:` (no flags documented). |

### 2.4 Active Turns, Session Lifecycle, & UI Wiring

- **Turn dispatcher (`companion/src/turns/dispatcher.js`):**
  - Owns serial `queue = Promise.resolve()` and `pendingTurns` map (`lines 221–225, 671–699`).
  - Only **one** turn executes at a time per dispatcher, making a companion-level update gate far simpler than T3 Code's multi-instance `ProviderInstallationGate`.
- **ACP engine (`companion/src/acp/engine.js`):**
  - Tracks `inflightTurns` (`Set`, lines 604, 976, 1390), `servers` (`Map` of warm multiplexed subprocesses), and `closing` (`Set` of in-flight `evictServer` promises).
  - `close()` (`lines 1528–1532`) evicts all warm servers across providers. Note: there is no `closeProvider(provider)` method yet, though `evictServer` already accepts a server object and `server.provider` exists (`companion/src/acp/engine.js:1461`).
  - `companion/src/providers/index.js:214–220` exposes `closeProviderSessions()`, which cancels `acpCompactor` and closes `acpEngine` + `wowMcpServer`.
- **HTTP server & CLI adapters (`companion/src/app/server.js`, `companion/src/app/cli-adapters.js`):**
  - All POST routes require `X-Forever-AI-Companion: 1` (`server.js:15–17, 130–131`) and `127.0.0.1` Host validation.
  - Adapter routes live cleanly in `cli-adapters.js` (`claude-status`, `claude-acp-install`, `antigravity-status`, etc.) — update/check endpoints belong right there.
- **UI (`companion/src/app/ui.html:2183–2206`):**
  - Already renders `claudeAcpCard` (version, install status, Install button) and `agyProfileCard` (`useDefaultProfile` switch) directly in the AI step (Step 4).
  - `models-refresh` (`ui.html:2171–2173`) already sits inside the model picker section.
  - `status` polling runs every 2 seconds while the window is open (`server.js:24`).

### 2.5 ADR Numbering Check

- `docs/adr/0018-runtime-model-catalog.md` is **already taken** and has already been updated in place twice via dated consequence bullets:
  - `_2026-12-22 (#75):_` Gemini API preset joined the runtime Model Catalog seam.
  - `_2026-12-23 (#94):_` `CLAUDE_CODE_EXECUTABLE` override when the player's own Claude Code is newer than the adapter's bundled copy.
- Highest existing ADR file in `docs/adr/` is `0021-extensible-persona-registry-and-microcopy-fallback.md`.
- **Recommendation:** Amend `docs/adr/0018-runtime-model-catalog.md` with a dated `_2026-12-XX (#97):_` bullet recording how `DEFAULT_CLAUDE_ACP_VERSION` (pin) and `claudeCode.acpUpdated` interact (`max(pin, acpUpdated)`), *because* Issue #97's acceptance criterion explicitly names ADR-0018 and #97 directly extends the #94 note already inside ADR-0018.

---

## 3. Design Evaluation & Recommendations for Issue #97

### 3.1 T3 Code Pattern Adoption Matrix

| T3 Code Pattern | Source (`b51663e0`) | Verdict | Rationale for `forever-ai-companion` |
| :--- | :--- | :--- | :--- |
| **Turn gate (wait for running work, hold new turns back)** | `ProviderInstallationGate.ts` | **Simplify** | We have a single local process and one serial turn queue (`dispatcher.js`). A small per-update gate (or `waitForDrain` + admission hold) covering `inflightTurns` + `dispatcher` turns is ~30 lines instead of two-semaphore reader/writer machinery + cross-server file markers. Required before in-place `agy update` (Windows locks running `agy.exe`). |
| **Single-flight deduplication** | `providerMaintenanceCommandCoordinator.ts` (`runningTargetsRef`) | **Take as-is (extend)** | `claude.js` already uses a module-level `installing` promise. Reuse the same pattern per target (`claude-acp`, `antigravity`) so double-clicking **Update** returns the active state / starts only one update. Skip `proper-lockfile` cross-server locking. |
| **No timeout on installer** | `providerMaintenanceRunner.ts:240–243` | **Take as-is** | Killing `agy update` mid-replacement can leave a broken `agy.exe`. Remove the 5-minute timeout on `agy update`. For `claude-acp`, installing into a **new** version folder beside the old one is safer even if aborted, though no hard kill mid-npm-install is still best practice. |
| **Post-update version re-check** | `providerMaintenanceRunner.ts:829–885` | **Take as-is** | For `agy`, run `agy --version` after `agy update` and trust that output over stdout. For `claude-acp`, verify the installed folder's `package.json` version and run the smoke probe before recording `acpUpdated`. |
| **Error-line extraction heuristic** | `providerMaintenanceRunner.ts:316–356` | **Take as-is** | ~25 lines of pure JS. Turns noisy npm/CLI errors (with trailing `"npm error A complete log..."` or hints) into a single readable line for the AI step UI. |
| **Direct npm HTTP registry check** | `maintenanceResolver.ts:1616–1629` | **Take as-is** | Fetching `https://registry.npmjs.org/@agentclientprotocol%2Fclaude-agent-acp/latest` with a 4–5s `AbortSignal.timeout` avoids spawning `npm view` (no partial npm cache tmp dirs on abort) and works cleanly on Windows. |
| **Passive update-available notice (`versionAdvisory`)** | `maintenanceResolver.ts:1585–1614`, `ProviderLatestVersions.ts` | **Simplify (Recommended)** | Add a lightweight cached check (`1h` TTL, in-memory, `lastKnown` on blip) for `claude-acp` when opening the AI step (or clicking Check). For `agy`, checking `antigravity-cli-auto-updater...` manifest is optional — `agy update` itself exits 0 in <1s when current. |
| **Compatibility manifest policy** | `providerCompatibility.ts` | **Skip** | Overkill for a single-user WoW companion. Our pre-activation smoke probe (`verifyClaudeAcpLockdown` + `>=1` model) already guards against incompatible adapter releases dynamically. |
| **24h automatic background updates (`ProviderAutoUpdate`)** | `ProviderAutoUpdate.ts` | **Skip** | Adds persistent retry tables, background timers, and risk of surprising behavior changes mid-session. Manual **Update** button (+ optional passive notice) is transparent and safe. |
| **Managed SHA-512 Antigravity copy** | `AntigravityInstallation.ts` | **Skip** | 2,091 lines of download/resume/disk-space/symlink/lease machinery is unnecessary when players already install `agy` and `agy update` works cleanly in place. Revisit only if Google removes `agy update` or breaks in-place updates on Windows. |

### 3.2 Recommended Claude ACP Adapter Update Flow

1. **Version resolution rule:**
   - Effective version = `acpBin` override (if set in `config.json`) → otherwise `max(cfg.claudeCode.acpVersion || DEFAULT_CLAUDE_ACP_VERSION, cfg.claudeCode.acpUpdated)` using `compareVersions` from `companion/src/claude-code.js`.
   - When a future companion release raises `DEFAULT_CLAUDE_ACP_VERSION` above `acpUpdated`, the pin automatically wins.
   - If `cfg.claudeCode.acpBin` is manually set (absolute path), hide/disable the adapter Update button with a clear hint ("Managed externally via `acpBin`").
2. **Check latest version:**
   - Query `https://registry.npmjs.org/@agentclientprotocol%2Fclaude-agent-acp/latest` (`fetch` with `AbortSignal.timeout(5000)`), reading `json.version`. Cache for 1h in memory.
   - Compare against installed version. If `compareVersions(latest, current) <= 0`, report `"already the latest"` (no npm spawn needed).
3. **Side-by-side install:**
   - Install `${CLAUDE_ACP_PACKAGE}@${latest}` into `<dataDir>/tools/claude-acp/<latest>/` using `findNode()` + `findNpm()`.
   - Run with `stdin: 'ignore'`, no hard timeout, and `windowsHide: true`.
   - If npm fails, delete the incomplete `<latest>` staging folder (best-effort) and surface the extracted error line (`failureReason`).
   - Also validate `engines.node` (or detect unsupported Node error) cleanly on Windows `--build-sea` installs where the player may have an older Node `<22` or no Node at all.
4. **Pre-activation smoke probe (do NOT reuse `discoverViaSession` unguarded):**
   - Spawn the **new** folder's `dist/index.js` with `claudeAcpEnv(...)` (no prompt sent, 30s timeout).
   - Call `initialize` → **explicitly call `verifyClaudeAcpLockdown(initResult)`** (checks `v2` + `systemPrompt.mode.override`).
   - Call `session/new` → normalize models via `sources/claude-code.js` and verify `models.length >= 1`.
   - Call `session/close` (best effort) and close the probe process.
   - **If any step fails:** delete `<dataDir>/tools/claude-acp/<latest>/`, do **not** update `claudeCode.acpUpdated`, and return a readable error while leaving the previous version intact and usable.
5. **Activate & refresh:**
   - Save `claudeCode.acpUpdated = latest` via `saveConfig(...)`.
   - Close provider sessions (`closeProviderSessions()`, or a targeted `closeProvider('claude-code')` once no turn is in flight).
   - Re-check sign-in (`checkLogin()`) and refresh the **Model Catalog** (`catalog.refresh('claude-code')`).
   - **Cleanup policy:** After activation and session close, keep the previous version folder temporarily (or remove old versions except `pin` and `acpUpdated` on next startup / after close) so an already-running process on Windows never hits `EBUSY`.

### 3.3 Recommended Antigravity CLI Update Flow

1. **In-place `agy update` (recommended over managed copy):**
   - Wait for any active turn to finish (with a short busy failure message if a turn does not drain within ~5–10s, or queue behind the turn lock).
   - Hold new turns back while the update runs.
   - Close warm `agy` ACP sessions so Windows releases file locks on `agy.exe` (and any child `agy_acp_server.exe`).
   - Capture `beforeVersion = getAgyVersion(found.path)` via `agy --version` (5s timeout).
   - Spawn `found.path` with args `['update']`, `stdin: 'ignore'`, `windowsHide: true`, **no timeout**, and env from `cleanAntigravityEnv` **without** `AGY_CLI_DISABLE_AUTO_UPDATE` (set to `undefined` / omitted).
   - On non-zero exit, surface extracted error line (`failureReason`).
   - On exit 0, capture `afterVersion = getAgyVersion(found.path)` — **trust `agy --version` rather than command stdout**.
   - Re-run `antigravityAuthStatus` (clearing `resetAntigravityAuthCache()`), refresh the **Model Catalog** (`catalog.refresh('antigravity')` — respecting `manualOnly` when `useDefaultProfile` is on), and report `"updated from X to Y"` or `"already the latest"` (or a neutral warning if `afterVersion` could not be read).
   - Release the turn gate.
2. **Windows edge case:** If `agy.exe` is open in another editor/IDE (e.g., VS Code or Antigravity IDE) while `agy update` runs, `agy` may fail with a file-lock error (`EBUSY` / access denied); our error-line extractor will surface that cleanly and leave the CLI intact.
3. **Optional passive update check:** Not strictly required for v1 because `agy update` exits 0 in under a second when already current; T3 Code's manifest endpoint (`antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests`) is documented here if passive notices for `agy` are wanted later.

### 3.4 Scope Confirmation / Revision Table (Issue #97)

| Issue #97 Item | Status | Concrete Evaluation / Proposal |
| :--- | :--- | :--- |
| Claude ACP: Query npm for latest version; install into its own version folder beside current | **Confirmed** | Prefer direct `fetch` to `registry.npmjs.org` (4–5s timeout) over spawning `npm view`. Install into `<dataDir>/tools/claude-acp/<latest>/`. |
| Claude ACP: Start once without a prompt, verify `verifyClaudeAcpLockdown` and list `>=1` model | **Confirmed (Detail)** | **Must** call `verifyClaudeAcpLockdown` explicitly — `discoverViaSession()` alone does *not* call it. |
| Claude ACP: Store `claudeCode.acpUpdated`; use newer of pin and `acpUpdated` | **Confirmed** | Use `compareVersions` from `companion/src/claude-code.js`. Also allow `acpVersion` in config to stay aligned with the pin (`DEFAULT_CLAUDE_ACP_VERSION`). |
| Claude ACP: If check fails, delete new folder and keep current version | **Confirmed** | Best-effort `fs.rmSync(newDir, { recursive: true, force: true })` in catch/finally before releasing lock. |
| Claude ACP: Do not offer when `acpBin` is manually set in `config.json` | **Confirmed** | Check `cfg.claudeCode?.acpBin` in both API status and handler (return unsupported / hide button). |
| Antigravity CLI: Run `agy update` with auto-updates allowed, trust `agy --version` | **Confirmed** | Omit/unset `AGY_CLI_DISABLE_AUTO_UPDATE` (do not set to `"1"` or `"true"`). Drain active turns and close warm `agy` ACP processes first so Windows does not lock `agy.exe`. |
| Both: Show installed version & **Update** button in AI step ("updated from X to Y", "already the latest") | **Confirmed** | Extend `claudeAcpCard` and add an Antigravity version/update row in `companion/src/app/ui.html`. |
| Both: Afterwards, close provider sessions, check sign-in again, refresh model list | **Confirmed** | Note: for `antigravity` with `useDefaultProfile: true`, manual click of Update is explicit player action, so refreshing the catalog is appropriate. |
| T3 Code: Turn gate (wait for running work, hold new work back) | **Confirmed (Simplify)** | Build a small companion-local gate (~30 lines) coordinating `dispatcher.js` and `acp/engine.js` instead of porting T3's two-semaphore + cross-server marker stack. |
| T3 Code: No timeout on installer | **Confirmed** | Drop the 5-minute timeout for `agy update` and `npm install` during update. |
| T3 Code: Check version again afterwards | **Confirmed** | Re-run `agy --version` and verify adapter folder + smoke probe. |
| T3 Code: Show useful error line | **Confirmed** | Port `failureReason()` (~25 lines) from `providerMaintenanceRunner.ts:316–356`. |
| T3 Code: Passive update-available notice (`versionAdvisory`) | **Open Decision → Recommend Minimal** | Recommended for **Claude ACP** (1h cached npm registry fetch on AI step open). Optional for **Antigravity** (manifest URL documented above). |
| T3 Code: Automatic updates after 24h (`ProviderAutoUpdate`) | **Revise (Skip)** | Skip automatic background updates; manual **Update** button avoids surprise mid-play changes and SQLite state. |
| T3 Code: Managed Antigravity copy (`AntigravityInstallation.ts`) | **Revise (Skip)** | Skip; in-place `agy update` is dramatically simpler and matches existing user-installed `agy`. |
| AC: "ADR-0018 records how the pin and `acpUpdated` interact." | **Confirmed** | Amend `docs/adr/0018-runtime-model-catalog.md` with a dated `#97` note (matches `#75` and `#94` already in ADR-0018). No new ADR needed unless maintainer prefers ADR-0022. |
