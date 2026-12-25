# Restore Chats After a SavedVariables Wipe via Per-Character Transcript Store and Multi-Control-Frame Bundles

> **Changed on 2026-12-25 ([#98](https://github.com/NafisAli/forever-ai-companion/issues/98)): Chat Restore is offered, not automatic.** This section replaces everything below about when a restore starts, wipe detection with `dbFresh`, and bringing back the old assistant. The store, the deleted-chat tombstones and the `CONTROL(restore)` packing still apply.

## Offer after the player picks an assistant (2026-12-25)

- **Nothing happens before the player acts.** The first time a character gets an assistant, by any route, the addon sends one small `hello`. The companion answers with the number of earlier **Chats** it can bring back, that it has none, or that it can't restore now. Only the first answer leads to a popup, with **Restore chats** and **Start fresh**.
- **The first pick is the trigger, not wipe detection.** A wipe clears each character's assistant, so this covers every wiped character. The old account-wide `dbFresh` flag was cleared by the first character's restore, so the others never got their chats back.
- **The addon owns the state, per Character Key.** A check stays open across logins until the companion has nothing, every chat has arrived, or the player picks **Start fresh**. Closing the popup settles nothing.
- **Start fresh deletes nothing.** The companion keeps its copy, and offers it again only after another wipe.
- **The assistant the player picked stays.** The old one is no longer restored.

Options we turned down:

- **Restore automatically at login:** the addon can't tell a wipe from a new install, so every new player would see an unexplained **Rune Halo** before touching the addon, and nobody could say no.
- **Show the popup without asking the companion first:** new players would be offered chats that don't exist.
- **Let Ambient Sync or questions start it:** **Ambient Sync** can be off and sends far more data. One path is easier to test.

## Original decision

On `next`, the companion keeps a bounded, local per-character transcript store (`<env.dataDir>/transcripts.json`, git-ignored in dev mode, `NODE_TEST_CONTEXT`-guarded) and restores recent **Chats** automatically whenever the WoW client wipes `ForeverAICompanionNext_DB`.

- **DB Token and wipe detection:** On `ADDON_LOADED`, if `ns.db.dbToken` is missing the addon generates a random **DB Token** and sets `ns.db.dbFresh = (#ns.db.chats == 0)`. Existing players upgrading with chats receive `dbFresh = false` and are never treated as wiped. `dbToken`, `dbFresh` (while true), and pending deleted-chat IDs (`forget`) piggyback on `Core:Ask`, **Ambient Sync** (`op = "sync"`), and a one-shot quiet `op = "hello"` sent ~4 s after `CharacterReady` when `dbFresh` is true and **Ambient Sync** is off. The companion triggers **Chat Restore** only when `dbFresh === true`, `dbToken` has not already been restored for that **Character Key**, and non-forgotten stored chats exist for `charKey` (or `legacyCharKey`). New characters (0 stored chats) and upgrades (`dbFresh === false`) restore nothing.
- **Explicit deleted-chat tombstones:** `Chats:Delete(id)` appends `id` to `ns.db.forgotten` (capped at 200) and `ns.db.pendingForget`. Flushed `forget` IDs clear on `ack`, `REPLY`, or `CONTROL(restore)`. The companion records tombstones in `transcripts.json` and calls `resetSession(chatId)` on the ACP engine so deliberately deleted chats are neither restored nor kept in `acp-sessions.json`.
- **Bounded per-character store (`companion/src/context/transcripts.js`):** Atomic writes (`writeAtomic`) under `<env.dataDir>/transcripts.json`. Per `CharKey`: up to 60 **Chats** × 40 messages × 2,000 chars per text field, plus up to 200 forgotten IDs and the last `assistant` persona (`fizzi` / `rizzik`). Preserves exact `chat.id` (including `fn:<charKey>` for **Field Notes**), `title`, `fieldNotes`, `pinned`, `proactive`, `icon`, `iconAuto`, `iconManual`, `effort`, `created`, `updated`, and message history (`id`, `question`, `answer`, `summary`, `status`, `t`, `proactive`, `milestone`). A chat's stored `effort` holds the non-default **Effort** carried by its last manual question (`req.chat.effort`), is cleared when a manual question carries none (at default), and is left untouched by proactive **Field Notes** tips; `CONTROL(restore)` brings it back alongside the chat.
- **Budget-safe Downlink delivery (`CONTROL(restore)`):** Uses an application-level sequence of independent single-frame `CONTROL` messages (`kind: "restore"`, `part`, `total`, `dbToken`, `assistant`, `chats`) requiring **zero** binary wire-protocol changes in `frame.js` or `DownlinkCodec.NewReassembler`. Frames are greedily packed under `SOFT_WIRE_CAP = 6,000` / `MAX_RAW_LEN = 24,000` and gated by ADR-0014 `getBudgetTier()`:
  - `"full"` (`> 30%` slots left): up to 16 most-recent **Chats** (always prioritizing **Field Notes** + active chats).
  - `"phase-only"` (`10–30%` slots left): up to 6 **Chats** capped at 4 **Slots**.
  - `"final-only"` (`<= 10%` slots left): defer restore without marking `dbToken` restored so a later session/overflow rollover can recover cleanly.
- **Seamless ACP re-binding & UX hygiene:** On `CONTROL(restore)`, the addon verifies `ctrl.dbToken == ns.db.dbToken`, imports chats without overwriting existing IDs or `forgotten` IDs, restores `ctrl.assistant` if no persona has been chosen yet (preserving `anchoredPrefixHash` so follow-up turns immediately `session/resume` the existing **ACP Session**), clears `dbFresh`, stamps `prefs.seenVersion = ns.ADDON_VERSION` when nil (so `AutoShowWhatsNew()` does not falsely pop after a wipe), drops an untouched empty default chat once real chats arrive, and prints **one** ADR-0012 diegetic Fizzi/Rizzik restore notice when `part == total` (zero technical jargon).

## Considered Options

- **Reconstruct transcripts solely from `acp-sessions.json` / agent session logs:** ACP session internals are opaque, provider-specific, unavailable for legacy API providers, and pruned on compaction/quarantine; a lightweight companion-side transcript store works identically across ACP and legacy providers while preserving titles, **Field Notes**, `#57` topic icons, and deleted-chat tombstones.
- **Transport-level multi-frame `CONTROL` / new Frame Type 3:** Couples restore to `frame.js`'s 16-chunk limit and aborts the entire restore on a single poisoned **Slot**; independent `CONTROL(restore)` frames require zero binary codec changes, drain in a single `BURST_DRAIN` sweep, and isolate any single bad **Slot**.
- **Inferring wipes purely from missing `chatId`s without `dbToken`/`dbFresh`:** Cannot distinguish a genuine wipe from a fresh alt character or an upgrade where the player deleted all chats; `dbToken` + `dbFresh` + `forgotten` tombstones distinguish all four cases cleanly.

## Consequences

- Wiping `ForeverAICompanionNext_DB` recovers recent conversations, **Field Notes**, `#57` topic icons, and per-chat **Effort** when accepted, and follow-ups continue inside the existing **ACP Session**.
- Existing players keep `dbFresh = false` on upgrade and experience zero spurious restores or popups.
- `companion/transcripts.json` holds conversation text locally on the player's machine (never transmitted externally) and is git-ignored in dev mode alongside `memory.json` and `usage/`.
