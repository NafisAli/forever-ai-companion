# Context Sync wire contract (Track 9, #44)

This contract binds the addon (`core/Core.lua`, `core/Proactive.lua`) and the companion (`context/cache.js`, `uplink/watcher.js`, `context/prompt.js`, `acp/engine.js`) for:

- Context Sync Tokens
- Ambient Sync
- Structured proactive requests

ADR-0016 explains why; this file pins the exact shapes. `vectors.json` holds the token test vectors. Both sides must reproduce them.

## 1. Context Sync Token (`req.sync`) and `req.gone`

Every v2 turn carries both fields: manual, proactive (`req.proactive`) and Ambient Sync (`op = "sync"`). They replace the `same: { section: hash }` map.

### Addon side

- **`A`** = the character's `acked` map (`ns.Core:CharData().acked`, section → section hash).
  - A section hash is the number `Json.Hash(sectionJson)`: Adler-32, `b*65536 + a`, as today.
- **`S`** = the sections collected for this turn, with their hashes.
- **Skipped** = `{ k ∈ S : A[k] == hash_k and not ALWAYS_SEND[k] }`. Skipped sections are not sent. That is today's `same` set.
- **`gone`** = every key of `A` that this request **neither skips nor sends with a hash**, sorted. It is omitted when empty. That is wider than "not collected any more": it also holds a section that was collected but sent **trimmed**. The addon drops a trimmed section's hash (the copy on the wire is not what it hashed), so the companion must not treat it as acked. Each `gone` key leaves `A` on ack.
- **`sync`** = token over the skipped set:
  - Canonical string: for each skipped section, sorted by name in byte-wise ASCII order, concatenate `name .. "=" .. hash .. ";"`.
    - `hash` is the decimal integer, with no exponent and no `.0`.
    - Lua 5.1: `string.format("%d", h)` is unsafe for values ≥ 2^31 on Windows. Use `string.format("%.0f", h)`.
    - JS: `String(h)`.
  - `sync` = Adler-32 of the canonical string's bytes, as 8 lowercase hex digits.
    - Format it as `string.format("%04x%04x", b, a)`, with `b` and `a` the two Adler halves (each < 65521).
    - Never `%08x` on the full 32-bit value, which is unsafe in WoW's Lua 5.1.
  - The empty skipped set gives `"00000001"`.
- **On ack:** when `CONTROL(ack)` or a `REPLY` for the request arrives, merge the sent hashes into `A` (as today) **and delete the `gone` keys from `A`**.
- **`req.same` is no longer sent.** The companion keeps accepting `same` from older addons through the legacy path, unchanged.

### Companion side (`context/cache.js`)

- **Per-character store:** `cache[charKey][section] = { hash, value, seenAt, synced }`.
  - An entry with no `synced` field counts as `synced: true` (upgrade path).
  - `synced` is sync bookkeeping only. `value`/`seenAt` stay readable by WoW MCP, `readContextSection`, whatever `synced` says.
- **Resolving a request that has `sync`:**
  1. Store every section sent **with a hash** in `req.hashes` as `{ hash, value, seenAt, synced: true }`.
  2. For each name in `req.gone`, set `synced = false`. A `gone` name that is also in `req.context` (trimmed) is used for this turn as it came, but its stored value stays the one the addon acked earlier: it has no hash to store.
  3. **Candidates** = store entries with `synced == true` whose names are neither in `req.context` (sent this turn) nor in `gone`.
  4. Compute the token over the candidates, using their stored hashes and the canonical rule above.
  5. **Match:** copy the candidates' values into `req.context`. The request is complete.
  6. **Mismatch:**
     - Set `synced = false` on **every** entry of that character. Values are kept for MCP.
     - Emit the resync control for the request kind (§2). **No LLM call is made** for that request.
- **Requests without `sync`:** a request with `same`, or with neither field, uses the legacy `resolveContext` behaviour unchanged.

## 2. Mismatch controls

Resolve sync **before** acking or queuing a turn. A mismatched request is not acked, not queued, and not marked processed. A resend with the same `id` must not be deduplicated.

| Request kind | Control emitted on mismatch | Addon reaction |
|---|---|---|
| Manual ask (no `op`, no `proactive`) | `{ kind: "resync_retry", id, resync: <unix s> }` | Clear `acked` unconditionally: unlike `applyResync` it neither consults nor records `resyncSeen`, because this resend must carry the full context whatever the control's clock says. Then resend the **same entry, same `id`**, once, with full context and `resyncRetry: true`. Transparent: no error, no extra status text. |
| Proactive tip (`req.proactive`) | `{ kind: "resync", resync: <unix s>, id, skipped: true }` | Clear `acked`. The tip is dropped from Field Notes silently and requeued **without** burning its retry (§4). |
| Ambient Sync (`op = "sync"`) | `{ kind: "resync", resync: <unix s>, id }` | Clear `acked`. The scheduler marks the state dirty, so the next Ambient Sync sends full context. |

**Loop guard:**
- **Addon:** at most one `resync_retry` resend per entry. A second `resync_retry` for an entry that was already resent is ignored, and the entry keeps waiting or times out normally.
- **Companion:**
  - A request carrying `resyncRetry: true` never triggers another `resync_retry`. On a mismatch it still sets `synced = false`, then answers with the context **the request itself carried** (nothing is filled in) and logs a warning.
  - It sends at most one `resync_retry` per request `id` (it remembers the last 256), because the Voice copy and the Rune Halo copy of one ask can both arrive. The second copy is dropped: not acked, not queued.

## 3. Ambient Sync (`op = "sync"`)

### Request

```json
{ "v": 2, "id": "…", "op": "sync", "charKey": "…", "legacyCharKey": "…?", "downlink": { … },
  "lang": "en", "sync": "xxxxxxxx", "gone": ["…"], "context": { …changed sections… }, "hashes": { … } }
```

There is no `question`, no `chat` and no `history`.

### Companion

- **Short-circuit:** `resolveContext` + `saveCache` + `CONTROL(ack)` only:
  - **Zero LLM calls.**
  - No Field Notes entry, no Companion Bubble, no ACP session touched.
  - Mark the request processed.
- **Ack:** `{ kind: "ack", id, op: "sync" }`. The Downlink adds `tier` automatically, as for every `ack`/`status`.
- **Parsing:** `parseRequest` accepts an `op: "sync"` request without `question` (and a tip with an empty one). `enqueue` resolves it and short-circuits to the ack before any turn bookkeeping, so it never needs `chat`, `assistant` or `prefs`.
- **One Slot:** exactly one Downlink Slot is spent.

### Addon

- **Bookkeeping:** keep a small RAM record `{ id, sent = hashes, gone }` per in-flight sync. On its ack, apply it to `acked` like a chat entry would.
- **No UI:** a sync never creates a chat entry or UI.

## 4. Structured proactive request (`req.proactive`)

```json
"proactive": { "kind": "level|dungeon|talents|zone|profession", "key": "…",
               "level": 18, "zone": "Westfall", "instance": "The Deadmines",
               "skill": "Tailoring", "rank": 150, "isNew": false, "points": 3 }
```

- **Fields:**
  - `kind` and `key` are always present, with the same values as today.
  - `level` is the player's level, on every kind.
  - `zone` is only on `zone`.
  - `instance` is only on `dungeon`.
  - `skill` and `rank` are only on `profession`.
  - `isNew` is only on `profession`, and only when the profession was just learned.
  - `points` (unspent talent points) is only on `talents`.
  - Omit absent fields.
- **`question`:** a proactive request sends `question: ""`. The `PROACTIVE_Q_*` prose is no longer put on the wire. The Locale keys stay, for es/de upstream parity.
- **Companion prompt:** the companion synthesizes the internal question in English, from `kind` plus the fields, in `context/prompt.js`. It also synthesizes the Forever Almanac `selectTopics` query from the same fields.
  - The reply language follows `req.lang`, as for every turn.
  - `parseRequest` must accept an empty `question` when `proactive` is present.
- **Validation:** unknown `kind` values are dropped, as today (`PROACTIVE_KINDS`).
- **Addon presentation:** the addon still renders the diegetic Field Notes milestone header and the Companion Bubble title locally (ADR-0012).

### Retry budget

- `seen[key]` is committed only on `CONTROL(ack)` or `REPLY` for the tip's `id`.
- On `CONTROL(failed)` or a timeout, retry **once** after 15 s, then drop it silently.
  - A tip's timeout is Core's own 150 s pending timeout (90 s of inactivity once the companion acked an ACP turn). Proactive keeps a **240 s** fallback for a tip it never hears a result about at all.
  - `CONTROL(failed)` comes from the retransmit machinery and names the burst: `burstId` when a Beat header was read, otherwise only `failedAt`. The addon matches a tip or sync by `burstId`, by `id` if one is present, or by the `failedAt` window.
- A `resync ... skipped: true` or a mid-cast abort/requeue does **not** burn that retry.

## 5. Budget tier

`CONTROL(status)` and `CONTROL(ack)` already carry `tier ∈ { "full", "phase-only", "final-only" }`. `Live:BudgetTier()` already prefers the companion's `tier` and otherwise derives one locally: `"final-only"` once `remaining ≤ 10%` of `POOL_SIZE`, which means the Downlink Cursor is at 90% or more.

Ambient Sync pauses while `Live:BudgetTier() == "final-only"` or `Live:AppState()` is an APP_DOWN state. No wire change.

## 6. Field Notes ACP Session

- **One session per chat:** Field Notes keep one persistent ACP Session per `(fieldNotesChatId, provider)`. The chat id is the Field Notes chat's `req.chat.id`.
- **Automated proactive turns** (`req.proactive` present) run in that session with:
  - **No streaming** (ADR-0009): only the final REPLY. No `progress` beyond what ADR-0009 allows for automated turns.
  - **Read-only Companion Memory** (ADR-0011): memory write calls are refused, by the per-turn permission and by `tools/call`. `tools/list` still names them: clients list once per session and keep that list, and a Field Notes session starts on a tip, so a tip-only list would hide the write tools from every manual follow-up (#46, M2-29).
  - **No web search** (ADR-0013).
- **Manual follow-ups** typed into the Field Notes chat (no `proactive`) are normal turns in the **same** session: streaming, Memory writes and web search behave as in any other chat.
- **The session survives a switch between automated and manual turns.** Switching between an automated tip and a manual follow-up must not recreate the session. Today the anchored system prefix and the session's web-search setting are derived from `req.proactive`, so either one can recreate the session at the switch. Keep the prefix and session parameters identical for both kinds of turn in a Field Notes chat. Enforce the automated-turn guardrails **per turn** instead: the proactive instructions go in the turn's own prompt, web search and memory writes are refused by the per-turn tool permission, and streaming is suppressed per turn.
- **Tip instructions live in the turn:** the proactive instructions (`PROACTIVE_TURN` in `context/prompt.js`) are part of the tip turn's own prompt. They are not in the anchored system prefix, so the prefix is identical for tips and manual follow-ups. (A provider without a session, which gets no `req.context`, still builds its prefix from `req.proactive`; a tip always carries context.)
- **Manual preemption:** a manual ask immediately preempts queued and in-flight proactive turns on the companion. A queued proactive turn is dropped, and an in-flight one is cancelled. Either way the companion answers it with `REPLY { id, ok: false, text: "", skipped: true }`, so the addon removes the pending Field Notes entry silently. It is never answered after the manual ask. Its `seen[key]` was already committed by the ack (§4), so it is not retried.
- **Deduplication:** a proactive tip re-sent through the Rune Halo after the 8 s `VOICE_TIMEOUT` reuses the same `req.id`. The companion dedups it through the existing `req.id` processing.

## 7. Addon module seams

Track 9 splits the addon work between `core/Core.lua` (wire, transport, controls), `core/Proactive.lua` (tips) and a new `core/AmbientSync.lua` (the Ambient Sync scheduler). They meet only at the functions below. Every cross-module call is guarded: `if ns.X and ns.X.Fn then … end`.

### `ns.Core` provides

- **`Core:Ask(question, extra, chatId, again, opts)` for a tip** (`opts.silent = true`):
  - `extra.proactive` is the structured table from §4, and `question` may be `""`.
  - It goes through the Voice Uplink when that is available. Otherwise it goes as a **background** Rune Halo cast: `Uplink:Dispatch({ id, background = true, voice = true, build = …, onOutcome = …, onLost = … })`.
  - The 8 s `VOICE_TIMEOUT` fallback applies to tips too: the same `id`, re-sent as a background cast. While nothing may be drawn (the quiet check below), that resend waits for the next quiet poll, keeping its id. It is not aborted and requeued under a new id, which could get the tip answered twice if the voice copy lands late. The tip's own timeouts still apply while it waits.
  - Returns the id, or nil.
- **`Core:Sync(reason)`** sends an Ambient Sync request (§3), with the same transport policy as a tip. Returns `id` or `nil, why`.
- **`Core:CheckDirty(names, cb)`** collects the named sections, or every section except `ALWAYS_SEND` when `names` is nil, within the per-frame budget. It then calls `cb(dirty, ackedEmpty, aborted)` once:
  - `dirty` is the array of names whose hash differs from `acked` or is missing from it.
  - `ackedEmpty` is true when the character's `acked` is empty.
  - `aborted` is true (otherwise nil) when the check ended early because an ask started and took the collector. `dirty` is then `{}` and says nothing about what changed: the caller sends nothing and looks again later.
  - **Busy:** while a turn is being prepared or another check is running it returns `false, "busy"` and **never calls back**. The caller must not wait for a callback after a false return: it tries again later (AmbientSync after 15 s).
- **`Uplink.lastUplinkAt`:** the `GetTime()` of the last request of any kind actually sent (manual, tip or sync).
- **`Core:Sync` refusals:** it returns nil (and `"busy"`) while a manual turn is being prepared or drawn, or while another tip or sync is unacked or still cast in the background; and `nil, "quiet"` when the uplink's quiet check says nothing may be drawn now (combat, Alt+Z, a loading screen, Move Mode: it can turn so while the dirty check collects). The caller backs off and retries (a `"quiet"` refusal is not a failure of the app, so AmbientSync does not escalate its backoff for it). The same check gates every background cast right before it first draws (a tip or sync that is not quiet then ends as `"aborted"`), and holds back the 8 s voice-timeout resend of a tip until it is quiet. Core gives an Ambient Sync **45 s** (`SYNC_TIMEOUT`) to be acked; AmbientSync keeps a **180 s** fallback for a sync it never hears a result about at all.
- **`Core:CharacterReady()`:** true once `Core:OnCharacterKey` has run (the character's saved data is migrated to its key). The Character Key can be known a moment before that, so AmbientSync does nothing before it.
- **Result callbacks.** Each fires at most once per request id, and never from inside the `Core:Ask` / `Core:Sync` call that created it (the caller only has the id once that call returns):
  - `ns.Proactive:OnTipResult(id, key, result)`, where `result` is one of:
    - `"acked"`: `CONTROL(ack)` or a `REPLY`. This commits `seen[key]`.
    - `"failed"`: `CONTROL(failed)`, a timeout, or a send that could not be prepared. This uses the one retry after 15 s.
    - `"skipped"`: `CONTROL(resync, skipped: true)`. Requeue without burning the retry.
    - `"aborted"`: the background cast was aborted or preempted before the companion had it. Requeue without burning the retry.
  - `ns.AmbientSync:OnSyncResult(id, result)`, where `result` is `"acked"`, `"failed"`, `"resync"` or `"aborted"`.
- **Silent failure hygiene:** a tip or sync never writes an error into Field Notes, never shows an error Companion Bubble and never sets an error status line. `HasPending()` does not count a tip or sync whose cast was aborted.
- **Controls and commands:**
  - `transport/Live.lua` routes `CONTROL(resync_retry)` to `Core:ApplyControl`.
  - The slash parser routes `/ai proactive [on|off|pause|resume]` to `ns.Proactive:Command(rest)` and `/ai ambient [on|off|now]` to `ns.AmbientSync:Command(rest)`.

### `ns.Proactive` provides

- **`Proactive:Quiet()`:** true when a tip or a sync may start now. These are the full gates from AC3, plus `Proactive:VisualQuiet()`.
- **`Proactive:VisualQuiet()`:** true when nothing forbids drawing on screen right now. It is false on any of:
  - Alt+Z, `InCinematic()`, `MovieFrame:IsShown()`, `UnitIsAFK("player")`
  - Rune Halo Move Mode
  - combat or loading
- **Retransmit gating:** Proactive wires `ns.Uplink:SetQuietCheck(function() return not Proactive:VisualQuiet() end)`. That function returns true when a background burst should give up rather than replay.
- **`Proactive:Paused()`:** the session-only pause, which AmbientSync respects too.
- **`Proactive:OnTipResult(id, key, result)`:** see above.
- **Mid-cast aborts.** Proactive owns the abort triggers and calls `ns.Uplink:AbortBackground(reason)`. The triggers are:
  - `PLAYER_REGEN_DISABLED`, `PLAYER_LEAVING_WORLD`
  - UIParent hidden (Alt+Z)
  - Move Mode on

  A manual ask already preempts through `Core:Ask` → `Uplink:PreemptBackground()`.

### `ns.AmbientSync` provides (new file `core/AmbientSync.lua`)

- **Settings:** `ns.db.ambientSync = { enabled = true }`, created with that default when missing, by `Proactive:EnsureSettings` (on `ADDON_LOADED`) and again by `AmbientSync:Init`. `Proactive:Init` (on `PLAYER_LOGIN`) starts `AmbientSync:Init`.
- **Scheduling** (§3, AC4): the scheduler gates on `Proactive:Quiet()`, `Proactive:Paused()`, `Live:AppState()` and `Live:BudgetTier()`.
- **`AmbientSync:OnSyncResult(id, result)`** and **`AmbientSync:Command(arg)`**.

## 8. Companion module seams

- **`companion/src/context/proactive.js`** exports:
  - `proactiveQuestion(proactive)`: the synthesized English question, or `""` for an unknown kind.
  - `withProactiveQuestion(req)`: fills `req.question` when `req.proactive` is present and the question is blank.
- **`uplink/watcher.js`** calls `withProactiveQuestion(req)` before the turn is built. Everything downstream then sees an ordinary question: logs, `selectTopics`, the compactor and the prompt.
- **`context/prompt.js`** may refine the Almanac topic query for tips beyond the synthesized question.
