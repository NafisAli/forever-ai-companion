> **Research snapshot, not current fact.** Written 11 Dec 2026 against `pingdotgg/t3code` commit `08e24a0`, the ACP Registry as fetched that day (`claude-agent-acp` `0.117.0`), and the companion's ACP code before [ADR-0007](../adr/0007-acp-first-engine-and-session-lifecycle.md) was implemented. Imported unchanged from tag `archive/research/t3code-acp-architecture` (commit `a5a996c`) by [#67](https://github.com/NafisAli/forever-ai-companion/issues/67).
>
> **Related:** [ADR-0007](../adr/0007-acp-first-engine-and-session-lifecycle.md) (records the decision only; the quirk matrix and prompt-cache analysis live here); research issue [#17](https://github.com/NafisAli/forever-ai-companion/issues/17); feeds [#50](https://github.com/NafisAli/forever-ai-companion/issues/50), [#51](https://github.com/NafisAli/forever-ai-companion/issues/51) and [#52](https://github.com/NafisAli/forever-ai-companion/issues/52).
>
> **Check against the code before relying on it.** The "gaps" and bugs below describe the old flat `companion/src/acp.js` / `providers.js` / `antigravity.js`, now `companion/src/acp/` and `companion/src/providers/`; many are fixed, and file and line references may not resolve.

# `pingdotgg/t3code` ACP Architecture Research (Antigravity & Claude)

- **Ticket:** `NafisAli/forever-ai-companion#17` (parent map `#16`)
- **Primary Sources Inspected:**
  - `pingdotgg/t3code` at commit `08e24a0db258608de0fc153d12664236def030f1` (2026-12-11)
  - Official ACP Registry manifest: `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` (fetched 2026-12-11)
  - `forever-ai-companion` current implementation: `companion/src/acp.js`, `companion/src/antigravity.js`, `companion/src/providers.js`, `companion/src/claude-code.js`, `companion/src/prompt.js`

---

## Executive Summary

`pingdotgg/t3code` treats ACP as a layered, version-negotiated protocol stack (`effect-acp` → `provider-acp` → driver flavors for Antigravity and ACP Registry agents like `claude-acp`). Its architecture is built around real-world quirks discovered across shipped ACP agents—especially **ACP v1 vs. v2 wire divergence**, **Antigravity's non-standard behaviors**, **prompt-cache preservation across session resume and compaction**, and **zero-subprocess local MCP attachment**.

Comparing `t3code` directly against `forever-ai-companion`'s current `companion/src/acp.js` / `providers.js` / `antigravity.js` reveals **six high-leverage gaps and surprises**:

1. **ACP v1/v2 dual negotiation:** `t3code` negotiates ACP v2 while remaining v1-compatible, and detects v2 by response shape (`"info" in response`), *not* `protocolVersion`, because Antigravity reports `protocolVersion: 2` while speaking the v1 wire shape. Our `acp.js` hardcodes `protocolVersion: 1`.
2. **Antigravity supports native system-prompt appending via `_meta`:** `agy` advertises `agentCapabilities._meta.antigravity.systemPrompt.append === true` and accepts `_meta: { antigravity: { systemPrompt: { append } } }` on `session/new` and `session/resume`. Our `providers.js` currently flattens the entire system prompt into Turn 1's user message and resets the whole ACP session whenever `baseSystem` changes.
3. **No Windows binary for `claude-acp` in the ACP Registry:** `claude-acp` (`@agentclientprotocol/claude-agent-acp@0.117.0`) publishes prebuilt binaries only for `darwin-*` and `linux-*`; Windows falls back to `npx`/npm. For `forever-ai-companion`'s Windows `--build-sea` `.exe` (where players may not have Node/npm installed), this is a major packaging constraint compared to Antigravity's native `agy.exe` / `agy_acp_server.exe` or Claude Code's native `claude.exe`.
4. **Bug in our `usage_update` & Gemini usage parsing:** ACP `usage_update` carries `{ used, size, cost }` (context-window occupancy), *not* `{ inputTokens, outputTokens, cachedReadTokens }` (which arrive on `PromptResponse.usage` / v2 `state_update`). Our `acp.js:969-974` passes `usage_update` into `acpUsage()`, silently dropping all context-window updates. Additionally, `acp.js:103`'s `cached > rawInput` heuristic undercounts Gemini/Antigravity total input whenever cache hit rate is ≤50% (`t3code` unconditionally sums `usage.inputTokens + (usage.cachedReadTokens ?? 0)` for `geminiPromptUsage: true`).
5. **Compaction awareness & draft-clearing recovery:** `t3code` tracks `compaction_update` / `compaction_summary_chunk`, re-injects runtime/app instructions on the first turn after a completed compaction (`compactionMarkers`), clears discarded draft summaries when a failed compaction sends `summary: null`, and proactively triggers `/compact` 2 minutes before Claude's prompt cache expires (only at ≥200k tokens).
6. **Zero-subprocess local MCP over HTTP or MCP-over-ACP:** `t3code` prefers `mcp/connect` (ACP v2) → direct localhost HTTP MCP (`mcpOverHttp: true`, which `agy 1.5.22` accepts even without advertising `mcpCapabilities.http`) → stdio bridge (`acp-mcp-bridge`). Exposing **heavy, cold WoW context** (bank, recipes, AH prices, full guide topics) over local HTTP MCP while keeping core live state inline avoids extra latency on ordinary 1-turn questions while cutting per-turn prompt bloat.

---

## 1. Session Lifecycle & Prompt Caching

### 1.1 Wire Negotiation: ACP v1 vs. ACP v2

- **Source:** `packages/effect-acp/src/client.ts:694-725, 1105-1126` (`toNegotiatingInitializeRequest`, `isV2InitializeResponse`, `initialize`)
- `t3code` sends a single hybrid `initialize` payload carrying **both** v2 fields (`protocolVersion: 2`, `info`, `capabilities`) and v1 fields (`clientCapabilities`, `clientInfo`).
- **Critical Antigravity quirk (`client.ts:1113-1117`):**
  > *"ACP v1 `protocolVersion` values were not generation identifiers in every shipped agent. Antigravity, for example, reports version 2 with the v1 `agentInfo`/`agentCapabilities` response shape."*
  Therefore `t3code` determines protocol generation via `isV2InitializeResponse`: `"info" in response` → generation `2`, otherwise generation `1`.
- Protocol generation switches method names and completion semantics transparently inside `AcpClient`:

| Operation | ACP v1 (`negotiatedProtocolGeneration === 1`) | ACP v2 (`negotiatedProtocolGeneration === 2`) | Citation |
| :--- | :--- | :--- | :--- |
| Auth login / logout | `authenticate` / `logout` | `auth/login` / `auth/logout` | `client.ts:1127-1137` |
| Load history | `session/load` | `session/resume` with `replayFrom: { type: "start" }` | `client.ts:93-99, 1158-1174` |
| Resume without replay | `session/resume` | `session/resume` (no `replayFrom`) | `client.ts:571-581, 1196-1214` |
| Config option write | `session/set_config_option` (`{ sessionId, configId, value }`) | `session/set_config_option` (`{ ..., type: "id" \| "boolean" }`) | `client.ts:1255-1276` |
| Legacy model/mode RPCs | `session/set_model`, `session/set_mode` | Removed (fails with `-32601`) | `client.ts:1237-1254` |
| Prompt completion | `session/prompt` RPC response returns `{ stopReason, usage }` | `session/prompt` acks immediately; `session/update` `state_update { state: "idle", stopReason, usage, error }` resolves the turn | `client.ts:833-850, 1277-1308` |
| MCP server encoding | Stdio omits `type`; HTTP uses `type: "http"` | All entries carry `type: "stdio" \| "http" \| "acp"` | `client.ts:559-569` |

### 1.2 `session/load` vs. `session/resume`

- **Sources:**
  - `packages/provider-acp/src/server/AcpSessionRuntime.ts:2189-2297, 2501-2531, 2773-2804`
  - `packages/provider-acp/src/server/runtimeModel.ts:1700-1783`
  - `packages/provider-acp/src/server/adapter.ts:10083-10153`
  - `apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts:314-318`
  - `apps/server/src/provider/acp/AntigravityAcpSupport.ts:148`
- **Decision rule (`adapter.ts:10137-10141`, `AcpSessionRuntime.ts:2503-2525`):**
  - If `agentCapabilities.sessionCapabilities.resume != null` **and** (`flavor.preferResumeSession === true` or `!canLoadSession`), call `session/resume`.
  - Otherwise, if `agentCapabilities.loadSession === true`, call `session/load`.
  - **Antigravity sets `preferResumeSession: true` and `resumeMethod: "resume"`** because *"Loading history replays tool calls; resume avoids replay"* (`AntigravityAdapterV2.ts:314-315`).
- **Replay-idle readiness workaround for buggy `session/load` (`AcpSessionRuntime.ts:2095-2297`):** Some ACP v1 agents stream replayed `session/update` notifications during `session/load` and hang or never send the JSON-RPC response. `t3code` optionally races `session/load` against `waitForSessionLoadReplayIdle` (polling every 25ms for an idle gap after load replay activity) and adopts a late real response via `followLateSessionLoad` only if no newer config/session change occurred in between.
- **Antigravity startup auto-resume race (`AntigravityAdapterV2.ts:316-318`):** `agy` auto-resumes interrupted sessions during startup *before* `session/resume` attaches client MCP servers, so `t3code` sets `cancelResumedSessionBeforeRestartContinuation: true` to cancel stale background execution before continuing with MCP bound.

### 1.3 Process / Server Pooling & Warm Restart Recovery

- **Sources:** `packages/provider-acp/src/server/adapter.ts:9774-10082, 11443-11467, 12824-12875`
- **Process ownership model:** `t3code` spawns **one ACP subprocess per open `AcpAdapterV2` session** (tied to a workspace/thread lifecycle via Effect `Scope`). It reuses that same warm process across consecutive turns AND across `session/new` / `session/resume` switches on the same thread (`startFreshSession`, `adapter.ts:10040-10054`: *"A new process is only needed when this one is gone or belongs to another thread: replacing it ends the agent's terminals, and with them any dev server it started."*).
- **Zero-downtime runtime replacement (`startReplacementAcpRuntime`, `adapter.ts:9820-9989`):** When a process must be recycled (thread switch, `runtimeRestartRequired` after interrupt, or broken transport), `t3code` spawns and initializes the replacement under a new `replacementGeneration`, buffers early `session/update` notifications into `stagedSessionUpdates`, atomically swaps under `runtimeCallbackPermit`, replays staged notifications, cancels stale pending requests, and closes the old `Scope`.
- **Warm/cold restart recovery (`adapter.ts:10058-10081`):** On `openSession` with a persisted `initialNativeThreadId`, `t3code` attempts `startAcpRuntime(threadId, initialNativeThreadId)` (`session/resume` or `session/load`). If that fails specifically on `session/load` or `session/resume`, it records `initialSessionActivationFailure` and transparently starts a fresh session via `session/new`.
- **Broken session quarantine (`AntigravityTurnOutcome.ts:278-289`, `adapter.ts:12830-12836`):** If a turn fails with an unrecoverable native history corruption (e.g. Claude `INVALID_THINKING_SIGNATURE` inside Antigravity's saved conversation), `threadDisposition: "broken"` marks the provider thread `error` so `resumeThread` refuses to reuse it and forces a fresh session.

### 1.4 Keeping Prompt-Cache Prefixes Hot Across Turns

- **Sources:**
  - `apps/server/src/provider/acp/AntigravityAcpSupport.ts:99-117, 153-154`
  - `packages/provider-acp/src/server/adapter.ts:11381-11498, 11551-11603`
- **Three concrete cache-stability techniques in `t3code`:**
  1. **Antigravity native system-prompt append (`_meta.antigravity.systemPrompt.append`):** When `initializeResult.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true`, `t3code` passes `_meta: { antigravity: { systemPrompt: { append: text } } }` on `session/new` and `session/resume` (`AntigravityAcpSupport.ts:110-117`). This keeps static instructions in the native system prompt instead of polluting Turn 1 user text.
  2. **Delta-only app context & instruction state (`adapter.ts:11383-11433`):** `t3code` tracks per-session `promptInstructionStates`, `promptRuntimeInstructions`, and `deliveredAppContext`. Follow-up turns send **only newly changed or unsent context entries** (`unsentAcpAppContext`) and omit `runtimeInstructions` unless they changed or a compaction occurred. Native slash commands (`/compact`, etc.) skip injecting app context and runtime instructions entirely (`!isNativeSlashCommand`).
  3. **Transactional commit/rollback (`adapter.ts:11524-11603`):** Offered context/instructions are committed only when `stopReason` is not `"cancelled"`, `"refusal"`, or `"error"`. If a turn fails or is refused, `rollbackOfferedAppContext()` restores the prior delivery watermark so the next retry doesn't silently lose context.

### 1.5 Concrete Comparison vs. `forever-ai-companion`

| Dimension | `pingdotgg/t3code` | Current `forever-ai-companion` (`acp.js` / `providers.js` / `prompt.js`) | Recommended Adoption |
| :--- | :--- | :--- | :--- |
| Protocol version | Hybrid v1/v2 negotiation (`"info" in response`) | Hardcoded `protocolVersion: 1` (`acp.js:791, 1002`) | Add hybrid v1/v2 detection so Claude ACP v2 and future `agy` releases work cleanly. |
| Process pooling | 1 process per active thread (`Scope`), kept warm | 1 shared warm process per `(bin, args, cwd)` multiplexing up to 60 `sessionKey`s (`acp.js:850-1226`), 15m idle TTL | **Keep our shared-process pool** (much lighter RAM for a game companion), but persist `sessionId` per chat thread and call `session/close` on eviction. |
| Restart recovery | Persists `nativeThreadId` → `session/resume` (or `session/load`) → fallback to `session/new` | In-memory `server.sessions` only (`acp.js:933`); process exit or 15m idle timeout loses all `sessionId`s and replays full `history` via `session/new` | Persist `sessionId` per chat thread and call `session/resume` (when `agentCapabilities.sessionCapabilities.resume != null`) on process respawn; fall back to `session/new` + flattened history only if resume fails. |
| System prompt placement | `_meta.antigravity.systemPrompt.append` on `session/new` & `session/resume` | Flattened into Turn 1 `session/prompt` user text (`providers.js:406`); any change to `baseSystem` invalidates `contextKey` and discards the entire session (`acp.js:1175`) | Check `agentCapabilities._meta.antigravity.systemPrompt.append === true` and send stable persona + rules + base guide via `_meta`; decouple volatile sections (freshness date, web toggle, character snapshot) into delta updates so the session and prompt cache stay warm. |
| Per-turn character state | Delta-only `unsentAcpAppContext` with commit/rollback | `prompt.js:189` embeds the **entire** `req.context` JSON in *every* user message | Send compact/diffed character state deltas on follow-up turns (with commit/rollback on turn failure/refusal) + optional read-only MCP for cold data. |

---

## 2. Claude ACP Alongside Antigravity

### 2.1 How `t3code` Runs Claude over ACP

- **Sources:**
  - `packages/provider-acp-registry/src/server/adapter.ts:223-256, 276-314`
  - `packages/provider-acp-registry/src/server/claudeAcp.ts:1-53`
  - `packages/provider-acp-registry/src/server/AcpRegistrySupport.ts:53, 350-485`
  - `packages/provider-acp-registry/src/server/auth.ts:169-409`
  - Live ACP Registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`, fetched 2026-12-11)
- **Exact adapter / binary:** `t3code` runs Claude ACP through its generic `acpRegistry` driver with registry ID `"claude-acp"` (or local binary matching `/^claude-agent-acp(\.exe|\.cmd)?$/i`).
  - Official registry entry (`v0.117.0`): **`@agentclientprotocol/claude-agent-acp@0.117.0`** (`https://github.com/agentclientprotocol/claude-agent-acp`, authored by Anthropic, Zed Industries, and JetBrains).
- **CRITICAL WINDOWS PACKAGING SURPRISE:**
  - In the live ACP Registry (`v0.117.0`), `claude-acp` publishes prebuilt `distribution.binary` archives ONLY for `darwin-aarch64`, `darwin-x86_64`, `linux-aarch64`, `linux-x86_64`, `linux-aarch64-musl`, and `linux-x86_64-musl`. **There is NO `windows-x86_64` or `windows-aarch64` binary.**
  - On Windows, `resolveAcpRegistryDistribution` (`AcpRegistrySupport.ts:443-484`, preference order `["binary", "npx", "uvx"]`) falls back to `distribution.npx` (`@agentclientprotocol/claude-agent-acp@0.117.0`).
  - `t3code` avoids slow `npx` cold starts by installing the exact pinned npm package once into `<toolsDir>/claude-acp/<version>/npm/` (stripped of inherited `NPM_CONFIG_PREFIX`, `AcpRegistrySupport.ts:321-330, 375-377`) and executing the installed shim directly.
  - By contrast, `antigravity-acp` (`v1.5.2`) publishes native `windows-x86_64` and `windows-aarch64` (`./agy_acp_server.exe`), and `AntigravityDriver` launches `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp` (`antigravityAuthSupport.ts:579-606`).
- **ACP v2 opt-in environment variable (`provider-acp-registry/src/server/adapter.ts:247-256`):**
  - For `isClaude`, `t3code` sets `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2: "1"` (unless user-overridden). This switches `claude-agent-acp` from ACP v1 to ACP v2, enabling `state_update`, `compaction_update`, `session/resume`, `auth/login`, and `mcp/connect`.

### 2.2 Auth, Model/Effort Config, and Session Reuse

- **Authentication:**
  - **Antigravity (`AntigravityAcpSupport.ts:146-147, 164-169`, `AcpSessionRuntime.ts:2550-2561`):** Calls `authenticate` **eagerly** (`authenticateEagerly: true`, `authMethodId: "oauth-personal"`, or API key/Vertex which `agy` accepts even when omitted from `initialize.authMethods`). Captures Google loopback OAuth URLs from stdout/stderr (`https://accounts.google.com/o/oauth2/v2/auth` → `http://127.0.0.1:<port>/`), with `agy acp --login` code-paste fallback (`https://antigravity.google/oauth-callback`). This matches our existing `companion/src/antigravity.js`.
  - **Claude ACP (`packages/provider-acp-registry/src/server/auth.ts:169-409`):** Discovers methods from `initialize.authMethods` and handles all 3 ACP auth types:
    1. `type: "agent"` (or omitted in v1): calls `authenticate` / `auth/login` and handles `elicitation/create` (`mode: "url"`) for browser OAuth consent.
    2. `type: "terminal"`: spawns the agent's login command (`resolved.spawn.args` + `method.args`) in a PTY, then starts a fresh ACP runtime to pick up persisted credentials.
    3. `type: "env_var"`: injects API key env vars (e.g. `ANTHROPIC_API_KEY`); never calls `authenticate` with an `env_var` method ID (`auth.ts:392-393`).
    - In addition, `claude-agent-acp` inherits existing Claude Code CLI OAuth credentials when already signed in (the same sign-in our `companion/src/claude-code.js` already checks via `claude auth status --json`).
- **Model & Effort Config:**
  - **Antigravity (`AntigravityAcpSupport.ts:304-384`, `AntigravityProvider.ts:128-187`):** `agy` 1.3 encoded thinking levels in model IDs (`gemini-3.8-flash-high`), while `agy` 1.4+ exposes a separate `category: "thought_level"` select config option. `t3code` handles legacy 1.3 IDs via `legacyAntigravityFamily()` + `setConfigOption("model", id, { allowUnlistedValue: true })` and caches per-model thinking options learned during live sessions. Also `agy` 1.5.1+ removed the editor allowlist (`OPEN_MODEL_ACCESS_RELEASE = [1, 5, 1]`).
  - **Claude ACP (`sessionConfig.ts:33-163`, `client.ts:1255-1276`):** Uses standard ACP `configOptions` (`category: "model"`, `category: "thought_level"`, `category: "mode"`) updated via `session/set_config_option` (`type: "id"` for selects, `type: "boolean"` for booleans in ACP v2). Note: `claude-agent-acp` carries Claude Code's built-in coding-agent system prompt unless configured—unlike our current `claude -p --system-prompt-file ... --tools ... --setting-sources ""` (`providers.js:205-222`) which strips ~38k tokens of Claude Code's coding prompt!
- **Session Reuse:**
  - Both support persistent multi-turn sessions via `session/resume` (Antigravity explicitly sets `preferResumeSession: true` to avoid `session/load` tool replay; Claude ACP v2 uses `session/resume` natively because ACP v2 removed `session/load`).

### 2.3 Antigravity vs. Claude ACP: Quirk & Capability Comparison Matrix

| Capability / Quirk | Antigravity (`agy acp`) | Claude ACP (`claude-agent-acp`) | Source Citation |
| :--- | :--- | :--- | :--- |
| **Windows packaging** | Native `.exe` (`agy.exe` / `agy_acp_server.exe`) | **No Windows binary in registry** (`npx` / Node package `@agentclientprotocol/claude-agent-acp@0.117.0`) | Live `registry.json`, `AcpRegistrySupport.ts:454-482` |
| **ACP generation** | Reports `protocolVersion: 2`, speaks **v1** wire shape (`agentInfo`, `agentCapabilities`) | Speaks **v2** when `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=1` (`info`, `capabilities`, `state_update`) | `client.ts:1113-1117`, `provider-acp-registry/adapter.ts:247-256` |
| **System prompt injection** | Native `_meta.antigravity.systemPrompt.append` (when advertised) | No `_meta` system prompt append in `t3code` (sent via turn instructions; Claude Code base prompt stays active unless overridden) | `AntigravityAcpSupport.ts:99-117` |
| **Turn completion** | `session/prompt` RPC returns `{ stopReason, usage }`; every reply also ends with `usage_update` (`replyEndsWithUsageUpdate: true`) | ACP v2: `session/prompt` returns `{}`; `state_update { state: "idle", stopReason, usage, error }` completes turn | `client.ts:833-850, 1277-1308`, `AntigravityAdapterV2.ts:325` |
| **Upstream error reporting** | **Silent failure quirk:** emits API error as chat text + `end_turn` (and maps `QUOTA_EXHAUSTED` to `refusal`); `t3code` reads `antigravity-acp/conversations/<id>.db` via `node:sqlite` for step type 17 (`ERROR_STEP_TYPE`) | Clean structured `state_update { state: "idle", stopReason, error }` | `AntigravityTurnOutcome.ts:17-362`, `protocol.ts:173-184` |
| **Usage semantics** | `reportsPerTurnPromptUsage: true`, `geminiPromptUsage: true` (`input = inputTokens + cachedReadTokens`) | Standard ACP `usage_update` (`used`, `size`, `cost`); per-turn flag not set | `AntigravityAdapterV2.ts:387-388`, `adapter.ts:411-446` |
| **Cancel / Stop** | `cancelBehavior: "wait-for-prompt"` + `restartRuntimeAfterInterrupt: true` (recycles `agy` to avoid wedged prompts) | `followAgentWorkState: true`; hard stop sends `session/close` (`ACP_STOP_CONFIRM_TIMEOUT_MS`) | `AntigravityAcpSupport.ts:149`, `AntigravityAdapterV2.ts:336-337`, `adapter.ts:13074-13125` |
| **Mid-turn steering** | `agy >= 1.5.0` treats a mid-turn `session/prompt` as a steer (`antigravitySteersWithPrompt`) | Interrupt/queue (standard) | `AntigravityAcpSupport.ts:83-91` |
| **MCP transport & deferral** | `mcpOverHttp: true`, `acceptsUnadvertisedHttpMcp: true`; freezes toolbox per turn (`deferMcpTools: "proxy"`) | Prefers `mcp/connect` (ACP v2) or `stdio`; native `ToolSearch` (no `deferMcpTools: "proxy"`) | `AntigravityAcpSupport.ts:151`, `AntigravityAdapterV2.ts:298-300`, `provider-acp-registry/adapter.ts:277-278` |
| **Subagent & Plan updates** | Subagents via SQLite trajectory DB (`AntigravityChildWork.ts`); plans synthesized from `update_steps` tool calls | Subagents via `Agent`/`Task` tool calls + `_meta.claudeCode.toolResponse.isAsync` (`claudeAcp.ts:20-53`); native ACP `plan`/`plan_update` | `AntigravityProtocol.ts:681-690`, `claudeAcp.ts:20-53` |
| **Profile isolation** | Isolated `--gemini-dir <profile> --app-data-dir antigravity-acp`, `extendEnv: false`; retires `antigravity-acp/tmp` off startup path (slow deletion on Windows) | Runs with merged environment; `AcpRegistryRuntimeCoordinator` serializes background probes vs. foreground startups | `antigravityAuthSupport.ts:579-606`, `AntigravitySessionFiles.ts:174-200`, `AcpRegistryRuntimeCoordinator.ts:144-184` |

---

## 3. Streaming & Progressive Turn Updates (`session/update` & `session/cancel`)

### 3.1 Complete `session/update` Dispatch Map

- **Sources:** `packages/effect-acp/src/protocol.ts:171-200, 663-730`, `packages/effect-acp/src/client.ts:375-557`, `packages/provider-acp/src/server/runtimeModel.ts:1808-2074`, `packages/provider-acp/src/server/adapter.ts:7780-8280`
- **Fault-tolerant decoding (`protocol.ts:663-694`):** Any `session/update` that fails schema decoding is dropped with a **warn-once-per-signature** log (`warnedDecodeFailures`) instead of terminating the session, keeping forward-compatibility when agents ship new update variants. Unknown variants are wrapped as `{ sessionUpdate: "_t3_unknown", originalSessionUpdate, raw }`.

| `update.sessionUpdate` | Generation | Payload Shape / Semantics | How `t3code` Handles It | Current `forever-ai-companion` (`acp.js:951-974`) |
| :--- | :--- | :--- | :--- | :--- |
| `agent_message_chunk` | v1 & v2 | `{ content: ContentBlock, messageId? }` | Streams `ContentDelta` text progressively (`adapter.ts:8100+`, `runtimeModel.ts:1951-1962`). | Appends `text` to `turn.chunks[]`; buffers until turn finishes (no streaming callback yet). |
| `agent_message` | v2 | `{ content: ContentBlock[] \| null, messageId? }` | Replaces full assistant text (`replaceText`, `adapter.ts:8128-8147`). | **Not handled.** |
| `agent_thought_chunk` / `agent_thought` | v1 & v2 | `{ content: ContentBlock(s), messageId? }` | Streams `ThoughtDelta` into reasoning item (`runtimeModel.ts:1963-1972`, `adapter.ts:8120-8147`). Counts as turn progress for inactivity watchdog! | **Ignored** (no progress heartbeat, no thinking indicator). |
| `tool_call` / `tool_call_update` | v1 & v2 | `{ toolCallId, name?, title?, kind?, status?, rawInput?, rawOutput?, content?, locations?, _meta? }` | Merged via `mergeToolCallState` (`runtimeModel.ts:977-1004`), coalesced (`>=256` chars or 10 skipped updates, `runtimeModel.ts:1006-1008`), output bounded to 320 KB. v1 `name: null` normalized to unchanged; v2 `null` clears field (`client.ts:533-540`). | Stored in `turn.toolCalls` map solely to merge metadata for `session/request_permission` (`acp.js:965-968`). |
| `tool_call_content_chunk` | v2 | `{ toolCallId, content: ToolCallContent }` | Incrementally appends text or diff patch chunks (`adapter.ts:8149-8195`). | **Not handled.** |
| `plan` / `plan_update` / `plan_removed` | v1 (`plan`), v2 (`plan_update`, `plan_removed`) | v1: `entries[]`; v2: `{ plan: { planId, type: "items" \| "markdown" \| "file", ... } }` | Emits `PlanUpdated` (`runtimeModel.ts:1849-1926`). Antigravity synthesizes `plan` from `update_steps` tool calls (`AntigravityProtocol.ts:681-690`). | **Not handled.** |
| `usage_update` | v1 & v2 | `{ used: number, size: number, cost?: { amount, currency } }` | Emits `UsageUpdated` → updates `contextUsageBySessionId` (`runtimeModel.ts:2022-2034`, `adapter.ts:7803-7838`). On Antigravity, also marks `context.replyOpen = false` and starts 10s `unsettledReplyVerifyGrace` (`adapter.ts:7792-7796`). | **BUG:** Passes `u` into `acpUsage()`, which only looks for `inputTokens`/`outputTokens`, silently dropping every `used`/`size` update! |
| `compaction_update` / `compaction_summary_chunk` | v2 | `{ compactionId, status: "in_progress" \| "completed" \| "failed" \| "cancelled", summary?, error? }` | Projects `acp-compaction:<id>` item, clears `contextUsage` & sets `compactionMarkers` on `completed`; clears draft summary if `summary: null` on `failed` (`runtimeModel.ts:1973-2021`, `adapter.ts:6657-6684, 8196-8210`). | **Not handled.** |
| `state_update` | v2 | `{ state: "running" \| "idle", stopReason?, usage?, error? }` | `state: "idle"` resolves the in-flight `session/prompt` `Deferred` (`client.ts:833-850`, `adapter.ts:7841-7870`). | **Not handled** (required for Claude ACP v2!). |
| `config_option_update` / `current_mode_update` | v1 & v2 | `{ configOptions }` / `{ currentModeId }` | Updates live `SubscriptionRef` + emits `ConfigOptionsUpdated` / `ModeChanged` (`runtimeModel.ts:1817-1848`). | Handles `config_option_update` (`acp.js:956-964`); ignores `current_mode_update`. |
| `available_commands_update` | v1 & v2 | `{ availableCommands: [{ name, description, input? }] }` | Publishes slash commands (including detecting whether `/compact` is supported, `adapter.ts:11878-11887`). | **Not handled.** |
| `session_info_update` / `notice` | v1 & v2 | `{ title?, updatedAt? }` / `{ severity, title, description? }` | Updates session title/timestamp or surfaces notice banner (`runtimeModel.ts:2035-2060`). | **Not handled.** |

### 3.2 Cancellation Semantics (`session/cancel`) & Watchdogs

- **Sources:** `packages/effect-acp/src/protocol.ts:127-134, 468-471`, `packages/provider-acp/src/server/AcpSessionRuntime.ts:2649-2720, 2935-3022`, `packages/provider-acp/src/server/adapter.ts:13064-13160`
- **Ordering barrier (`AcpOutgoingQueued`):** `session/cancel` waits until the target `session/prompt` has actually been queued onto stdin (`awaitPromptQueued`, `AcpSessionRuntime.ts:2674-2680`) because agents silently drop a `session/cancel` that arrives ahead of its prompt.
- **Two cancel behaviors (`AcpSessionRuntime.ts:2681-2720`):**
  1. `"interrupt"` (default): interrupts the local prompt fiber and immediately writes `session/cancel`.
  2. `"wait-for-prompt"` (**Antigravity**): holds `promptDispatchSemaphore` (preventing a next prompt from racing ahead and consuming the cancel), writes `session/cancel`, waits up to `cancelTimeout` for the `session/prompt` RPC to settle and `drainEvents` to flush, and if it stalls, calls `retireRuntime()` to force-kill the process.
- **Post-interrupt recycling (`AntigravityAdapterV2.ts:336-337`):** `restartRuntimeAfterInterrupt: true` recycles `agy` after an explicit Stop so an off-by-one/wedged prompt cannot corrupt future turns.
- **Inactivity watchdog (`AntigravityAdapterV2.ts:386-393`, `adapter.ts:12245-12251`):** Instead of only a hard wall-clock timeout from prompt start (like our `acp.js:1144-1149`), `t3code` tracks `context.promptSentAt` / last-progress clock (`promptInactivityTimeout`, paused during approvals) AND on Antigravity adds `unsettledReplyVerifyGrace: "10 seconds"` after `usage_update` closes a reply while `session/prompt` stays open.
- **Implication for `forever-ai-companion`:** Adding an `onUpdate` callback to `acp.js` lets us (1) stream progressive **Reply Chunks** over the **Downlink** (or show live status in the companion UI: "Thinking…", "Searching web…"), (2) reset an inactivity timer on every `agent_thought_chunk` / `agent_message_chunk` / `tool_call`, and (3) support clean user-initiated `session/cancel` with an outgoing-queue barrier and graceful wait-for-prompt + recycle on timeout.

---

## 4. Automatic Compaction & Context-Window Tracking

### 4.1 Context-Window Tracking & Usage Normalization

- **Sources:** `packages/provider-acp/src/server/runtimeModel.ts:2022-2034`, `packages/provider-acp/src/server/adapter.ts:406-446, 6670-6676, 7818-7824`, `packages/client-runtime/src/state/contextWindow.ts:145-257`
- **Two distinct telemetry streams:**
  1. **Context-window occupancy (`usage_update` notification):** `{ used, size, cost }`. Stored per session in `contextUsageBySessionId` and mapped to `ContextWindowSnapshot` (`usedTokens`, `maxTokens`, `remainingTokens`, `usedPercentage`, `remainingPercentage`).
  2. **Per-turn token billing (`PromptResponse.usage` or v2 `state_update.usage`):** `{ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens }`. Normalized by `acpPerTurnPromptUsage()` (`adapter.ts:411-446`):
     - When `geminiUsage === true` (Antigravity), `inputTokens = usage.inputTokens + (usage.cachedReadTokens ?? 0)` because Gemini/Antigravity reports `inputTokens` exclusive of cached reads.
     - Clamps `cachedInputTokens <= inputTokens`, `cacheCreationTokens <= inputTokens - cachedInputTokens`, and `reasoningTokens <= outputTokens`.
- **Post-compaction reset (`adapter.ts:6670-6676`, `contextWindow.ts:161-174`):** When a compaction completes, `adapter.ts` deletes the stale `contextUsageBySessionId` entry, and `deriveLatestContextWindowSnapshot` prefers the compaction's `afterTokenCount` whenever `compactedAt > usageUpdatedAt` so the UI doesn't display pre-compaction context pressure.

### 4.2 Detecting Pressure & Triggering Compaction

- **Sources:**
  - `packages/provider-acp/src/server/adapter.ts:1160-1167, 11877-11900, 12253-12280`
  - `apps/server/src/orchestration-v2/IdleCompaction.ts:1-109`
  - `apps/server/src/orchestration-v2/IdleCompactionService.ts:1-185`
  - `packages/shared/src/claudeCompaction.ts:1-46`
  - `packages/client-runtime/src/state/contextWindow.ts:277-387`
- **How compaction is invoked over ACP:**
  1. **Advertised `/compact` slash command (`compactViaAdvertisedCommand: true` on both Antigravity and ACP Registry):** After session activation, `adapter.ts:11878-11899` waits for `available_commands_update` (bounded by `ACP_LOADED_COMMANDS_WAIT`) and verifies `"compact"` is advertised. If supported, `/compact` (optionally with preservation instructions) is sent as a normal `session/prompt` without prepending app context or runtime instructions (`!isNativeSlashCommand`, `adapter.ts:11376, 11410`). If not advertised, fails fast with `ProviderCompactionUnsupportedError`.
  2. **Optional custom compaction RPC (`flavor.compactSession`):** Supported in `AcpAdapterV2Flavor` (`adapter.ts:12253-12280`) for agents with a dedicated extension method.
- **How `t3code` decides *when* to auto-compact (Cache-TTL-Aware Idle Compaction):**
  - `IdleCompaction.ts` + `IdleCompactionService.ts` run an in-memory per-thread timer (`FiberMap<ThreadId>`) after each completed run (currently scoped to `claudeAgent` where cache TTL is known: 1h on subscriptions, 5m on API keys):
    - **Minimum token floor:** `COMPACTION_SUGGESTION_MIN_TOKENS = 200_000` (`claudeCompaction.ts:46`). Below 200k tokens, a cold re-read is cheap enough that compacting loses useful context for negligible savings (`IdleCompaction.ts:6-9`).
    - **Guards:** Skips archived/settled/snoozed threads, skips if the last message was already `/compact` (at most one compaction per idle spell), skips if there are pending permission requests, merge-backs, or running background tasks.
    - **`beforeCacheExpires` window:** Schedules `/compact` at `promptCacheExpiresAt - 2 minutes` (`LEAD_MS = 2 * 60_000`, `IdleCompaction.ts:12, 105-108`) so the compaction itself hits the warm prompt cache instead of paying a full uncached read!
    - **Stale-thread return fallback (`compactBeforeSendTokens`, `contextWindow.ts:277-387`):** If the user returns after the cache TTL has elapsed (fallback 70m) with ≥200k tokens, offers "Compact and continue" before sending the new message.
- **Re-injecting lost instructions after compaction (`compactionMarkers`):**
  - `adapter.ts:3106-3126, 9101-9106`: Whenever `compaction_update { status: "completed" }` arrives (whether triggered manually, automatically by the agent mid-turn, or while idle), `markSessionCompacted(sessionId, compactionId)` stores a unique `Symbol()` in `compactionMarkers` (deduplicated by `${sessionId}\0${compactionId}`).
  - On the next `session/prompt` (`adapter.ts:11381-11440, 11589-11600`), seeing `compactionMarker !== undefined` forces full re-delivery of `instructionState`, `runtimeInstructions`, and `appContext`, and clears the marker only if the same marker is still current when the turn succeeds!

### 4.3 Safe Recovery from Failed Compaction

- **Sources:**
  - `scripts/scenarios/acp-failed-compaction-drops-cleared-summary.e2e.ts:1-111`
  - `packages/provider-acp/src/server/runtimeModel.ts:882-884, 977-1004, 1973-2021`
  - `packages/provider-acp/src/server/adapter.ts:6657-6684, 8196-8210`
- **The exact failure scenario (`acp-failed-compaction-drops-cleared-summary.e2e.ts:27-36`):**
  1. Agent sends `compaction_update { compactionId: "compact-1", status: "in_progress" }`.
  2. Agent streams `compaction_summary_chunk { compactionId: "compact-1", content: { type: "text", text: "Draft summary the agent discarded" } }`.
  3. Compaction fails; agent sends `compaction_update { compactionId: "compact-1", status: "failed", summary: null }`.
  4. Agent continues and replies normally on the uncompacted context.
- **How `t3code` handles it safely:**
  - `runtimeModel.ts:1991`: `rawOutput: upd.summary === undefined ? undefined : summary || null`. Distinguishing `undefined` (patch omits field → keep prior value) from `null` (explicit clear → wipe field in `mergeToolCallState`) guarantees that `summary: null` **erases the streamed draft text**.
  - `adapter.ts:6659-6660`: On `status === "failed"`, displays `compactionError` (if present) or remaining `rawOutput`, never the cleared draft.
  - `adapter.ts:6670-6684`: **Only `status === "completed"` clears `contextUsage` and calls `markSessionCompacted()`.** A failed compaction leaves `contextUsage` intact and does NOT falsely reset session instructions or drop history.

### 4.4 Recommendation for `forever-ai-companion`

- **Parse `usage_update` (`{ used, size }`)** in `acp.js` and store `{ usedTokens, maxTokens }` on each `server.sessions` entry.
- **Track `available_commands_update`** per session to know whether the active agent advertises `"compact"`.
- **Two-tier automatic compaction for long WoW play sessions:**
  1. **Native compaction first:** When `used / size >= 0.75` (or `used >= 120k–150k` tokens for WoW chats, where character snapshots accumulate faster than code chats) AND `"compact"` is advertised, trigger `/compact` cleanly between player questions (or wait for the agent's own auto-compaction via `compaction_update`).
  2. **Session-rollover fallback (if `"compact"` is not advertised or compaction fails):** Open a fresh `session/new` seeded with our stable system prompt + latest character state + compact summary of recent Q&A turns from the addon's history—preserving zero-interruption gameplay!
- **Always adopt `compactionMarkers`:** If `compaction_update { status: "completed" }` arrives, mark the session so the next turn re-sends persona/format guardrails (`ANTIGRAVITY_NOTE`) and resets `state.sentDetails` (unless already anchored in `_meta.antigravity.systemPrompt.append`).

---

## 5. Local MCP over ACP (`AcpMcpStdioBridge`, `mcpOverAcpBridge`, `mcpServers`)

### 5.1 Three-Tier Transport Architecture

- **Sources:**
  - `packages/provider-acp/src/server/AcpSessionRuntime.ts:1108-1114, 2411-2429`
  - `packages/provider-acp/src/server/adapter.ts:1295-1395, 9757-9772`
  - `packages/provider-acp/src/server/mcpOverAcpBridge.ts:1-299`
  - `apps/server/src/mcp/AcpMcpStdioBridge.ts:1-456`
  - `apps/server/src/cli/acpMcpBridge.ts:1-22`
  - `packages/provider-acp-registry/src/server/mcpTransport.ts:1-27`
- `acpMcpContext()` builds **three** server lists for every session (`servers` [stdio], `acpServers`, `httpServers`), and `sessionMcpServers()` (`AcpSessionRuntime.ts:2411-2429`) selects the best transport supported by the agent at `initialize` time:

| Priority | Transport | Condition | Wire Entry in `session/new` / `session/resume` | Subprocess Overhead |
| :--- | :--- | :--- | :--- | :--- |
| **1 (Best)** | **MCP-over-ACP** (`mcpOverAcpBridge.ts`) | `agentCapabilities.mcpCapabilities.acp === true` (ACP v2) | `{ type: "acp", name: "t3-code", serverId: "t3-code" }` | **Zero** — agent invokes `mcp/connect`, `mcp/message`, `mcp/disconnect` directly over the existing ACP stdio stream. |
| **2 (Fast)** | **Streamable HTTP MCP** | `agentCapabilities.mcpCapabilities.http === true` **AND** flavor opts in (`mcpOverHttp: true`) — *or* flavor sets `acceptsUnadvertisedHttpMcp: true` | `{ type: "http", name: "t3-code", url: "http://127.0.0.1:<port>/...", headers: [{ name: "Authorization", value: "Bearer ..." }] }` | **Zero** — agent POSTs JSON-RPC directly to localhost HTTP MCP endpoint. |
| **3 (Universal)** | **Stdio Bridge** (`AcpMcpStdioBridge.ts`) | Fallback (ACP mandates stdio MCP support) | `{ name: "t3-code", command: self.command, args: [..., "acp-mcp-bridge"], env: [{ name: "T3_ACP_MCP_ENDPOINT", ... }, { name: "T3_ACP_MCP_AUTHORIZATION", ... }] }` | **1 child process per session** (spawned by the agent), relaying stdin/stdout NDJSON to localhost HTTP MCP. |

- **Key implementation details in `t3code`'s bridges:**
  - **`mcpOverAcpBridge.ts`:** Caps connections (`MAX_CONNECTIONS = 16`) and message size (`MAX_MESSAGE_BYTES = 8 MiB`); serializes only the initial MCP handshake via per-connection `Semaphore(1)` (`untilNegotiated`), allowing concurrent `tools/call` once negotiated; `stopCalls` races a `Deferred` to abort in-flight HTTP fetches immediately on Stop; `disconnect` has a 5s timeout (`DISCONNECT_TIMEOUT`) so teardown never hangs.
  - **`AcpMcpStdioBridge.ts`:**
    - **Security:** Endpoint & bearer token pass via `env` (`T3_ACP_MCP_ENDPOINT`, `T3_ACP_MCP_AUTHORIZATION`), never CLI arguments (`cli/acpMcpBridge.ts:6`).
    - **Cold-start optimization:** `runAcpMcpCliFastPath` (`AcpMcpStdioBridge.ts:374-398`) runs before loading heavy app modules so the ACP agent's first `initialize` handshake doesn't time out.
    - **Line framing bug avoided (`AcpMcpStdioBridge.ts:354`):** Does NOT use `node:readline`, because `readline` splits on Unicode line separators `U+2028`/`U+2029` that `JSON.stringify` leaves unescaped inside JSON strings; uses `Stream.decodeText()` + `Stream.splitLines` instead.
    - **Deadlock avoidance (`AcpMcpStdioBridge.ts:293-352`):** Serializes only `initialize` and `notifications/initialized` behind `sessionBarrier`; JSON-RPC responses and subsequent calls run concurrently so SSE server-to-client requests never deadlock.
  - **Windows path-with-spaces hazard (`mcpTransport.ts:11-15`):** Agents that launch stdio MCP commands through `cmd.exe` break when the host binary path has spaces (e.g., `"T3 Code (Beta).exe"` or `"Forever AI Companion.exe"`). Using HTTP or MCP-over-ACP completely avoids this Windows footgun!

### 5.2 Compatibility & Latency Analysis for Read-Only WoW Context Tools

If `forever-ai-companion` exposes read-only WoW tools (e.g., `get_character_bank`, `get_known_recipes`, `get_auction_prices`, `get_spellbook`, `get_quest_details`, `search_forever_guide`) over local MCP:

1. **Transport choice for `forever-ai-companion`:**
   - **Antigravity (`agy`):** `AntigravityAdapterV2.ts:298` and `AntigravityAcpSupport.ts:150-151` confirm `agy` (`1.5.22+`) accepts **direct localhost HTTP MCP** (`type: "http"`, `url: "http://127.0.0.1:<port>/mcp"`, `headers: [{ name: "Authorization", value: "Bearer <ephemeral-token>" }]`) even though it omits `mcpCapabilities` in `initialize`! Because our companion already runs a local HTTP server (`companion/src/app/server.js`), adding a `/mcp` JSON-RPC 2.0 Streamable HTTP route gives **zero extra subprocesses, zero Windows SEA cold-start penalty, and zero `cmd.exe` space-in-path bugs**.
   - **Claude ACP (`claude-agent-acp` with `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=1`):** Inspect `initializeResult.agentCapabilities.mcpCapabilities` at runtime:
     - If `mcpCapabilities.acp === true`: serve `mcp/connect`, `mcp/message`, `mcp/disconnect` **directly in-process** inside `acp.js` (zero subprocesses, zero HTTP round-trip—not even localhost TCP!).
     - Else if `mcpCapabilities.http === true`: use the same localhost `/mcp` HTTP endpoint.
     - Else: fall back to a tiny stdio bridge (note: for Windows SEA `.exe`, spawning our own ~90 MB `.exe` as a stdio bridge adds noticeable startup latency unless a fast-path `if (process.argv[2] === '--mcp-bridge')` exits before importing UI/TTS/provider modules, just like `t3code`'s `runAcpMcpCliFastPath`).
2. **Antigravity-specific MCP pitfalls to handle:**
   - **Permission gating (`AntigravityAcpSupport.ts:223-278` vs. `acp.js:196-286`):** Antigravity sends `session/request_permission` even for client-injected MCP servers, with titles `Run mcp_<server>_<tool>?` or `MCP Tool <tool>?` (and `rawInput.ServerName` / `ToolName`). Currently our `acp.js:196` **denies anything matching `/mcp/i`** in `DANGEROUS_NAME_RE`/`DANGEROUS_TITLE_RE`! To enable our WoW MCP tools safely while staying **fail-closed** against the player's own profile MCP servers, we must match *exclusively* our companion's unique server name (e.g., `forever-wow`) AND an exact allowlist of read-only tool names (mirroring `isAntigravityT3McpRequest` in `AntigravityAcpSupport.ts:246-260`).
   - **Frozen toolbox per turn (`AntigravityAdapterV2.ts:300`):** Antigravity freezes its MCP tool definitions at the start of each turn. Keep the WoW MCP tool catalog static (a small fixed set of 5–8 read-only tools) so it never relies on mid-turn `tools/list_changed`.
   - **Profile MCP name collision (`AntigravityAcpSupport.ts:64-65, 126-142`):** If a session MCP server shares a name with one in the user's `~/.gemini/config/mcp_config.json`, `agy` renames the session copy to `<name>_<hash>`. Pick a distinctive server name (`forever_ai_companion_wow`).
3. **Latency & Token-Economy Constraint (Critical for In-Game UX):**
   - Every MCP tool call adds a full LLM inference round-trip (~0.8–2.5s) before text streams back to WoW.
   - **Recommended split (Inline Core + Lazy MCP Cold Data):**
     - **Keep inline (delta-encoded):** `character`, `position`, `target`, `screen` (open vendor/quest/trainer/AH window), `linkedItems`, `recentErrors`, `recentDeaths`, compact quest titles/progress, and equipped gear summary — so ~80% of in-game questions answer in **1 single LLM turn** with zero tool round-trip latency.
     - **Move to read-only local MCP tools:** `bank`, `knownRecipes` (often huge!), `auctionPrices`, `knownFlightPaths`, `spells` / `actionBars`, `stable` / `beastTraining`, full `inventory` item stats, and deep `forever-topics` guide lookup. This keeps the persistent session's context lean (delaying compaction and preserving cache efficiency) while letting Antigravity/Claude fetch deep details on demand.

---

## 6. Newly Surfaced Risks & Fog (For Map `#16`)

1. **`claude-acp` has no Windows prebuilt binary (`v0.117.0`):** Running Claude over ACP on Windows requires Node/npm (`@agentclientprotocol/claude-agent-acp`)—unlike `agy.exe` or native `claude.exe`. Needs an explicit decision on whether our Windows SEA `.exe` (a) bundles `claude-agent-acp` JS inside the SEA / sidecar, (b) requires Node/npm for Claude ACP while keeping `claude.exe -p` as the zero-dependency fallback, or (c) waits for upstream Windows binaries from `agentclientprotocol/claude-agent-acp`.
2. **Claude ACP token overhead vs. `claude -p --system-prompt-file`:** Our existing `claude-code.js` / `providers.js:200-222` explicitly notes that Claude Code's built-in coding-agent system prompt costs **~38k tokens per question** on a Claude subscription unless replaced with `--system-prompt-file`. We have NOT yet verified whether `claude-agent-acp` exposes a way to suppress/replace Claude Code's coding-agent system prompt (or its default coding tools) over ACP—if not, Claude ACP may burn significantly more subscription quota per turn than `claude -p` unless prompt caching offsets it across multi-turn sessions.
3. **Antigravity silent API error quirk:** `agy` reports upstream HTTP/gRPC failures as plain chat text with `stopReason: "end_turn"` (`AntigravityTurnOutcome.ts:357-362`), and maps `QUOTA_EXHAUSTED` to `stopReason: "refusal"` (which our `providers.js:431` currently misreports to the player as a content refusal `err('refused')` instead of `antigravityLimit`!). Worth verifying whether our `antigravity.js` should re-map Antigravity `stopReason: "refusal"` or inspect the session log / error text.
4. **Live probe needed on installed `agy` version:** Verify on this Windows machine what exact `initialize` response (`protocolVersion`, `agentInfo.version`, `agentCapabilities._meta.antigravity.systemPrompt.append`, `mcpCapabilities`, `sessionCapabilities.resume`, `available_commands_update` containing `compact`) the locally installed `agy` emits today.
