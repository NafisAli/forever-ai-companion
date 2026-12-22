# Record AI Token Usage Locally in a Versioned Append-Only Token Usage Ledger

The companion records every real AI invocation in a 100% local, prose-free **Token Usage Ledger** (`companion/src/usage/`) stored as monthly append-only JSONL files under `<env.dataDir>/usage/YYYY-MM.jsonl`, and surfaces aggregated totals, provider/model breakdowns, and daily trends in an expandable Dashboard panel in the companion window. The ledger is the single source of truth for historical token, cache, context-window, and prompt-structure telemetry, replacing ad-hoc parsing of the rotating text log (`forever-ai-companion.log`).

- **100% local and prose-free invariant:** Ledger files never leave the player's device. No record ever contains user questions, AI replies, secrets, **Companion Memory** note text, or raw tool arguments/results. Opaque `turnId` / `chatId` / `sessionId` identifiers, local **Character Key** (`charKey`), section names, and **Forever Almanac** topic titles are kept locally so gameplay turns and regressions (such as #50) can be sliced by character, **Chat**, and prompt composition.
- **Storage, rotation, and crash safety:** Records append one UTF-8 JSON line per AI invocation to `<env.dataDir>/usage/YYYY-MM.jsonl` (UTC month filenames for monotonic ordering). Writes are fire-and-forget and fail-open: disk or serialization errors never abort or delay a live turn. Readers tolerate malformed or truncated tail lines by skipping them and counting skipped lines in read diagnostics rather than failing aggregation. In dev mode, `companion/usage/` is git-ignored; under `node --test` (`NODE_TEST_CONTEXT`), the default writer refuses to touch the real `env.dataDir` (tests inject a temporary directory).
- **Retention and user controls:** Logging is always on (no disable toggle), and monthly files are kept indefinitely (~1–5 MB/year at typical play rates). The Dashboard panel provides **Open folder** (opens `<env.dataDir>/usage/`) and **Clear history** (with confirmation). Uninstalling the companion removes `env.dataDir` and its ledger as usual.
- **Event scope and one-record-per-invocation granularity:** Every real AI call emits one record, correlated by `turnId` and `chatId`:
  - Manual **Chat** questions (`kind: "manual"`).
  - Proactive **Field Notes** tips (`kind: "proactive"`).
  - **Auto-Compaction** **Handoff Summary** and `/compact` rescue calls — both inline hard-band/overflow and async background soft-band (`kind: "compaction"`).
  - Companion window **Test AI** calls (`kind: "test"`).
  - Failed, cancelled, timed-out, and context-overflow-retried attempts (`outcome`: `"ok"` | `"error"` | `"cancelled"` | `"timeout"` | `"overflow_retry"`), preserving any partial `usage` or `contextUsage` reported before termination.
  - **Excluded:** zero-AI operations (`echo` provider, **Ambient Sync**, channel probes, and promptless **Model Catalog** discovery).
- **Schema evolution contract (`schemaVersion: 1`):**
  - Additive-only within `schemaVersion: 1`: fields are never renamed or semantically repurposed. New features add optional properties or keys under `extras`.
  - Every reader passes lines through a pure `normalizeUsageRecord(raw)` adapter: unknown fields are ignored, missing optional fields normalize to `null`, and future `schemaVersion: 2+` records project onto the same normalized shape so multi-year archives aggregate seamlessly.
  - **Canonical token accounting with `rawUsage` escape hatch:** `usage` always uses the companion's inclusive-input convention (`input` includes `cached` and `cacheWrite`, matching `tokenUsage()`) alongside nullable `cacheWrite`, `thought`, and `total`. `contextUsage` records `{ used, size, cost }` separately from cumulative turn `usage` so multi-round-trip turns never conflate billed input sum with context-window occupancy. Every provider (ACP, Anthropic API, OpenAI-compatible API, Codex CLI, and legacy Claude CLI) also preserves its unmodified `rawUsage` payload so future normalizer fixes or provider accounting changes can reinterpret historical records without data loss.
- **No hardcoded USD pricing tables:** Subscription transports (`antigravity`, `claude-code`, `codex`) draw from plan quotas rather than per-token bills, and API pricing tables go stale rapidly. The ledger records tokens, cache hit rate, context occupancy, latency, and any verbatim provider-reported `cost` object supplied by ACP `usage_update`.
- **v1 record envelope (`schemaVersion: 1`):**
  ```json
  {
    "schemaVersion": 1,
    "id": "u_019...",
    "ts": "2026-12-21T09:15:00.123Z",
    "kind": "manual",
    "outcome": "ok",
    "attempt": 1,
    "turnId": "req_123",
    "chatId": "chat_1",
    "sessionId": "acp_sess_abc",
    "charKey": "Thrall-Forever",
    "versions": {
      "appVersion": "2.1.0",
      "edition": "next",
      "gitSha": "44f3f38",
      "addonVersion": "2.1.0",
      "nodeVersion": "v26.10.0"
    },
    "provider": {
      "id": "antigravity",
      "preset": "antigravity",
      "requestedModel": "gemini-4-hydrogen",
      "resolvedModel": "gemini-4-hydrogen",
      "effort": "low",
      "protocolGen": "v1",
      "webSearchEnabled": true
    },
    "usage": {
      "input": 19787,
      "cached": 18020,
      "cacheWrite": null,
      "output": 214,
      "thought": null,
      "total": 20001
    },
    "contextUsage": {
      "used": 19787,
      "size": 1000000,
      "cost": null
    },
    "rawUsage": {},
    "timing": {
      "durationMs": 4820
    },
    "replyChars": 612,
    "errCode": null,
    "proactiveKind": null,
    "session": {
      "isNew": false,
      "reused": true,
      "resumed": false,
      "turnIndex": 2,
      "compactionSource": null
    },
    "context": {
      "mode": "delta",
      "sentSections": ["character", "position"],
      "changedSections": ["position"],
      "anchoredPrefixChars": 21400,
      "userPayloadChars": 321,
      "almanacTopics": { "titles": [], "chars": 0, "suppressed": false },
      "memoryIncluded": false,
      "historyTurns": 0
    },
    "tools": {
      "totalCalls": 1,
      "byName": { "get_storage": 1 },
      "webSearchCalls": 0,
      "denialCount": 0
    },
    "extras": {}
  }
  ```
- **Instrumentation seams:** A single deep module under `companion/src/usage/` owns recording, normalization, file I/O, and cached monthly rollups.
  - Providers (`acp/engine.js`, `acp/turn.js`, `providers/legacy/anthropic.js`, `providers/legacy/openai.js`, `providers/legacy/codex.js`, `acp/claude.js`) return structured usage metadata (`rawUsage`, `contextUsage`, `telemetry` for session/context/tools) without knowing about storage.
  - Call sites (`turns/dispatcher.js` for gameplay turns, `acp/turn.js` for overflow retries, `context/compactor.js` for inline and background **Auto-Compaction** calls, and `app/controller.js` for **Test AI**) report each finished attempt through one call, `ledger.recordInvocation(context, { result | error, outcome?, replyChars? })`. The ledger alone builds the v1 envelope, classifies the outcome, looks up the configured model, and skips `echo`. A reply length or session flag nobody reported is `null`, never `0` or `false`.
  - A failed attempt's partial usage travels as `usageTelemetry` on the error that first knew it. An ACP adapter that rethrows an engine error under a friendlier message passes the original as `cause`; the ledger walks that chain.
  - A cancelled gameplay turn ends for the player and the queue at once, but its record waits until the provider call settles, so usage reported after the cancel is kept. The wait is bounded by `timeoutMs`, counted from the cancel: providers that ignore a cancel run to completion and still spend tokens. After that, or when the dispatcher stops, the record is written without usage. Its `durationMs` ends at the cancel unless the provider reported its own duration; ACP turns do, measured until the agent confirmed the cancel. A crash while waiting loses the record.
- **Fast aggregation and Companion UI:**
  - The aggregator caches per-month summaries in memory keyed by file `mtimeMs` and `size`, reparsing only files that changed (in practice, only the current month).
  - All records store UTC `ts`, while UI range filters (`Today`, `7d`, `30d`, `All time`) and daily/monthly trend bars bucket by the device's local timezone so "Today" matches the player's actual play day.
  - The Dashboard adds an expandable **Token usage** row matching **Companion Memory** (`GET /api/usage`, `POST /api/usage-open`, `POST /api/usage-clear`): a collapsed one-line summary (today's turns, tokens, cache %), timeframe switcher (`Today` / `7d` / `30d` / `All time`), turn-kind filter (`All` / `Manual` / `Tips` / `Compaction`), KPI cards (turns + errors/cancels, input & cache %, output, avg tokens/turn, avg/peak context occupancy, avg latency), a **Provider + Model** breakdown table, lightweight inline SVG trend bars (zero external dependencies), and **Open folder** / **Clear history** actions.

## Considered Options

- **SQLite (`node:sqlite`) instead of monthly JSONL:** offers ad-hoc SQL queries and scales to millions of rows, but requires explicit schema migrations as fields evolve, adds binary-file opacity for quick inspection, and depends on newer experimental Node APIs inside Windows SEA builds. Monthly JSONL needs zero migrations, survives process crashes cleanly, is tiny (~1–5 MB/year), and can be queried directly with `jq`, Python, or DuckDB.
- **One rolled-up record per player turn instead of one record per AI invocation:** hides individual **Auto-Compaction** and overflow-retry calls and makes preserving verbatim `rawUsage` and `contextUsage` ambiguous. Correlated per-invocation records keep exact provider telemetry for every call and treat inline and async background compaction uniformly.
- **Hardcoded local USD pricing tables:** quickly drifts as providers add, rename, or reprice models, and misleads subscription players whose limit is quota-based. Pure token/cache/context metrics plus verbatim provider-reported `cost` stay accurate indefinitely.
- **Strict anonymization (hashing `charKey` and omitting **Forever Almanac** topic titles):** makes raw files pasteable into public issues without review, but sacrifices local debugging power (such as identifying which topic or character drove a token spike). Keeping records strictly local and prose-free gives full diagnostic value without storing sensitive conversation content.
- **Auto-pruning after 12 months or adding a disable toggle:** risks discarding long-horizon trend data before the player wants to compare across releases, and adds configuration complexity for a few megabytes of purely local metadata. Indefinite retention with an explicit **Clear history** button keeps the model simple and reversible.
- **Ledger-only first without Companion UI:** delays day-to-day visibility into token spend and cache efficiency. Shipping the Dashboard panel alongside the ledger validates the query/rollup seam immediately and surfaces anomalies during normal play.

## Consequences

- Future addon and companion changes can add diagnostic fields under `context`, `tools`, or `extras` without breaking historical files or requiring migrations.
- Regressions in prompt bloat, **Forever Almanac** pre-matching, **Context Delta** resets, cache-hit drops, or **Auto-Compaction** frequency become measurable across real gameplay sessions and app versions.
- Legacy providers (`anthropic`, `openai`, `codex`, fallback `claude -p`) gain `rawUsage` pass-through alongside normalized `usage`, keeping provider parity in the ledger without altering their wire behavior.
- Out of scope for v1: in-game WoW addon usage dashboards (the addon keeps its existing per-answer `tokens` footer), remote/cloud sync, and estimated USD cost calculators.
