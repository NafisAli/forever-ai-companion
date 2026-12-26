# Forever AI Companion

Addon-and-companion bridge connecting World of Warcraft Classic/Forever to an external AI companion without `/reload`.

## Language

**Uplink**:
The communication direction from the WoW addon to the companion app.
_Avoid_: Outbound, game-to-app

**Voice Uplink**:
An invisible **Uplink** path that passes requests through the operating system's speech-synthesis voice interface without producing audible speech.
_Avoid_: Silent voice, TTS channel, speech bridge

**Visual Uplink**:
An **Uplink** path that renders encoded request cells inside the game window for the companion app to capture from the rendered frame.
_Avoid_: Pixel Strip, on-screen line, QR strip, screen reader grid

**Uplink Style**:
The **Visual Uplink** shape, ornament and matching **Capstone** that belong to one **Persona**.
_Avoid_: Halo Style, uplink skin, uplink theme

**Rune Halo**:
The **Uplink Style** made of two counter-rotating rings of Titan-forged runes. It is Bram's style, and the fallback when another one isn't available.
_Avoid_: Rune constellation, pixel grid, arcane circle, rune ring

**Visual Uplink size**:
The whole-pixel size of one **Visual Uplink** cell, shown as Small, Normal or Large. Unset means Auto. It applies to every **Uplink Style**.
_Avoid_: Rune Halo size, uplink scale

**Capstone**:
The central keystone of every **Uplink Style**, carrying its locator ruler, colour swatches and layout header inside a silhouette that matches the style.
_Avoid_: Sync bar, keystone header, marker slab, clasp

**Beat**:
One opaque capture slice of a **Visual Uplink** transmission carrying either a complete short request or one numbered slice of a multi-slice burst.
_Avoid_: Burst frame, pulse, tick, slice frame

**Opaque Core Gate**:
The rendering invariant separating opaque, integer-pixel-snapped read cells from strictly underlying glow, outline, and motion ornaments so animations never corrupt **Visual Uplink** decoding.
_Avoid_: Safe-glow rule, hold gate, layer split

**Downlink**:
The communication direction from the companion app to the WoW addon.
_Avoid_: Inbound, app-to-game

**Metric Font**:
A dynamically generated `.ttf` file whose glyph advance widths encode binary **Downlink** data for measurement by the WoW addon.
_Avoid_: Data font, payload TTF, font slot

**Downlink Frame**:
A single self-contained, integrity-checked binary message envelope carried inside one **Metric Font**.
_Avoid_: Packet, blob, inbox file

**Reply Chunk**:
One **Downlink Frame** carrying a sequential slice of an AI response, either standalone (`FIN`) or part of a multi-frame stream.
_Avoid_: Fragment, part, segment

**Control Frame**:
A non-reply **Downlink Frame** carrying companion status, request receipt acknowledgment, turn progress, turn cancellation, missing-**Beat** retransmit request, read-failure notice, or cache resynchronization over the same sequential **Downlink** stream as **Reply Chunks**.
_Avoid_: Status packet, heartbeat file, doorbell, signal

**Turn Progress Frame**:
A **Control Frame** emitted during an active **Chat** turn carrying coalesced in-world activity cues, optional thought whispers, and partial reply previews before the authoritative final **Reply Chunk** arrives.
_Avoid_: Progress packet, stream chunk, thinking frame, status tick

**Downlink Cursor**:
The pool-generation and next-slot position shared between the WoW addon and companion app to stay synchronized on the next unread **Downlink** **Slot** across `/reload`, character switches, and **Slot Pool** resets.
_Avoid_: Signal counter, nextSig, mailbox index

**Sentinel Font**:
A permanent static **Metric Font** installed alongside the **Slot Pool** and probed once on login to verify that WoW launched after the files existed on disk.
_Avoid_: Marker file, status wav, ok.wav, st.wav

**Slot**:
One numbered **Metric Font** file pre-created as an empty stub before WoW launches and written once with a single **Downlink Frame** during a game session.
_Avoid_: Mailbox, inbox folder, signal file

**Slot Pool**:
The fixed set of pre-created **Slots** plus the static **Sentinel Font** inside the addon's runtime folder, reset between WoW sessions under a new generation number or rolled over into a fresh overflow generation on `/reload` if exhausted.
_Avoid_: Inbox pool, mailbox array, sig folder

**Chat**:
An account-wide conversation thread stored by the WoW addon and identified by a stable ID across `/reload`, character switches, and game sessions.
_Avoid_: Thread, conversation, session

**Draft**:
The player's unsent question kept on a **Chat**, restored in the composer when that chat is open again or after `/reload`, and cleared only once the question is accepted for sending.
_Avoid_: Pending question, unsent message

**ACP Session**:
A persistent agent-side conversation bound 1:1 to a (**Chat**, provider) pair, resumed across companion restarts and process recycles and quarantined if corrupted.
_Avoid_: Native thread, agent thread, session key

**Turn Tool Policy**:
The set of tools one **ACP Session** turn may call: public web lookup and the companion's WoW MCP tools, narrowed on proactive **Field Notes** tips (no web, no **Companion Memory** writes) and empty for the **Handoff Summary** calls of **Auto-Compaction**. A turn without a policy may call nothing. Every provider has it checked where a tool call lands at the WoW MCP server; providers that send `session/request_permission` have it checked there too.
_Avoid_: Permission policy, tool permissions

**Context Delta**:
The compact set of character-state changes sent on a follow-up turn inside an **ACP Session** relative to the last committed turn, omitting unchanged sections.
_Avoid_: State diff, incremental payload, context patch

**Context Sync Token**:
An 8-hex digest over the unchanged character-state sections a request leaves out because the companion app already acked them, sent with `gone` (the acked sections it neither skips nor resends). The companion recomputes it from its own cache: a match fills the skipped sections in, a mismatch asks the addon to resend instead of answering from stale data.
_Avoid_: Same map, cache hash, sync key, state checksum

**Ambient Sync**:
A background, zero-AI **Uplink** refresh (on by default, one **Downlink Slot** for its ack) that keeps the companion app's cached character state and **Context Sync Token** warm after login, ephemeral window updates, or periodic state changes without creating a **Field Notes** entry or **Companion Bubble**. It goes by the **Voice Uplink** or as a background **Visual Uplink** cast, and waits while the player is busy, **Field Notes** are paused or the **Downlink** budget is spent.
_Avoid_: Background ping, pre-warm cast, silent heartbeat, cache push

**Auto-Compaction**:
The invisible retirement and replacement of a long-running **ACP Session** once context occupancy crosses threshold, preserving **Chat** continuity without user-triggered commands or visible resets.
_Avoid_: Manual compact, session trim, history pruning

**Handoff Summary**:
A concise, in-world continuity digest carried from a retiring **ACP Session** into its replacement during **Auto-Compaction** so the **Chat** keeps its goals, decisions, and open threads.
_Avoid_: Compaction prompt, rollover blob, memory dump

**Persona**:
An Azeroth-native character identity selected per character that supplies the companion's voice, portrait, accent colors, in-world device, **Effort Look**, **Uplink Style**, and **Visual Uplink** palette.
_Avoid_: Assistant profile, character preset, skin

**Companion Window**:
The full in-game window where the player converses with their chosen **Persona** across **Chats**.
_Avoid_: Main frame, chat window, panel

**Compact HUD**:
The collapsed, docked state of the **Companion Window** that shows only the latest line, the current **Activity Cue**, and a composer, fading when idle.
_Avoid_: Mini mode, overlay, widget, dock

**Companion Bubble**:
A portrait-and-speech card that surfaces a new reply or proactive tip while the **Companion Window** is closed.
_Avoid_: Chat bubble, toast, notification card, popup

**HUD Peek**:
A scrollable floating panel toggled from the **Compact HUD** reply line to read the full latest answer without expanding the **Companion Window**.
_Avoid_: Peek panel, HUD popup, reply preview

**Icon Grid Popover**:
A floating picker opened from a **Chat** row to choose or reset that **Chat**'s manual topic icon.
_Avoid_: Icon picker, topic icon popup, icon modal

**Activity Cue**:
The short in-character line describing what the companion is doing during a turn, such as reading the player's bags or searching the web.
_Avoid_: Status text, spinner, thinking text, phase label

**Thought Whisper**:
A brief, scrubbed fragment of the model's live reasoning shown beneath the **Activity Cue** while a turn runs, when the player has whispers enabled. Each new whisper replaces the last; the **Thought Trail** keeps them.
_Avoid_: Chain of thought, reasoning log, thinking transcript

**Thought Trail**:
The last few scrubbed **Thought Whispers** (at most 8) collected during a turn and shown in its collapsed Thoughts drawer above the reply (during streaming and once finished); kept in the `all` retention mode, and never collected when whispers are off.
_Avoid_: Reasoning log, thinking transcript, thought history

**Consulted Drawer**:
The collapsible footer on a finished reply listing which character context, lookups, and searches informed it.
_Avoid_: Sources panel, debug info, activity log

**Context Pill**:
A small icon badge naming one piece of character or open-window context that was read for, or will travel with, a question.
_Avoid_: Tag, chip, context indicator

**Quick-Ask Chip**:
A one-click suggested question offered for the player's current situation, such as an open merchant or a dangerous target.
_Avoid_: Suggestion button, prompt chip, shortcut

**Field Notes**:
The single pinned per-character **Chat** that collects proactive tips as dated entries (opt-in). Tips go out silently over whichever **Uplink** is configured, and the chat keeps one **ACP Session**, so the player can type a follow-up like in any other chat. On the Claude subscription and Antigravity, automatic tips can use their own model and **Effort** chosen in the companion app (starting as "Same as chat"), while typed follow-ups keep the chat's model and in-game **Effort**.
_Avoid_: Proactive chat, tips inbox, notifications

**Character Key**:
The name per-character data is stored under in the addon and the companion: `First-Surname` on WoW Forever, which has no realms, and `Name-Realm` on a real-realm client.
_Avoid_: Character id, char name, realm key

**Theme Mode**:
The player's choice of visual language for all companion surfaces: `auto`, `blizzard`, or `daylight`.
_Avoid_: Skin, style preset, look

**Companion Memory**:
Durable, cross-**Chat** notes remembered by the companion about the player's goals, farming plans, and playstyle preferences, scoped globally to the account or to a specific character and always subordinate to live game context.
_Avoid_: Long-term memory, user profile, memory bank, persistent prompt

**Memory Note**:
A single bounded, categorized item stored inside **Companion Memory** that can be captured during play, retired when obsolete, or managed in the companion app.
_Avoid_: Memory entry, fact card, journal item, preference row

**Forever Almanac**:
The companion's local World of Warcraft: Forever reference bundle—combining the compact base guide, indexed topic entries, and player-supplied server notes—consulted locally and ranked beneath live game state and verified web search.
_Avoid_: Local wiki, builtin guide, topics file, static knowledge base

**Effort**:
How much an AI model thinks before it answers, chosen per **Chat** from the levels that model offers.
_Avoid_: thinking level, reasoning level

**Effort Look**:
The picture style of the in-game effort button and panel that belongs to one **Persona**.
_Avoid_: skin, theme

**Model Catalog**:
The companion's single source of truth for which models each catalog-backed preset (Claude subscription, Antigravity, Gemini API) offers, along with each subscription model's **Effort** levels (provider-ordered ids, names, and optional descriptions, distinguishing unknown from none) and optional default. Subscription presets learn the list at app startup, right after sign-in if never fetched, and via **Refresh the list** (with the player's own Antigravity profile button-only); once a list exists, turns and timers never change stored levels or defaults, though a turn can still prove a model retired. The Gemini API preset refreshes on its 24-hour TTL. It is a **live list** once discovered or observed and a **seed list** (the adapter's bundled last-known list) before that. Only a live list can prove a model retired. A turn never triggers a discovery.
_Avoid_: Model table, model list, hardcoded models

**Model Source**:
The per-provider adapter that tells the **Model Catalog** how that provider reports its models, **Effort** levels, and defaults: how to normalize the agent's `configOptions` or API response, an optional active discovery, its refresh policy (startup vs. 24-hour TTL), the seed list, the default choice, and a naming rule for unlisted ids. One file in `companion/src/models/sources/` plus one registry line adds a provider.
_Avoid_: Model adapter, model provider, model plugin

**Model Notice**:
The one-time line in the companion app saying a stored chat model or **Field Notes** tip model was retired and what replaced it (another model, or "Same as chat" for tips). It appears only when the live **Model Catalog** proved the old id gone, and stays until the player clicks "Got it".
_Avoid_: Model warning, model banner

**Token Usage Ledger**:
The companion's 100% local, prose-free append-only JSONL record of every real AI invocation—manual **Chat** turns, proactive **Field Notes** tips, **Auto-Compaction** **Handoff Summary** calls, **Test AI**, and failed or cancelled attempts—stored in monthly files under `<env.dataDir>/usage/` and summarized in the companion Dashboard.
_Avoid_: Telemetry log, token stats file, usage history db

**DB Token**:
The random identifier the addon gives its saved data when that data is first created, so a **Chat Restore** only goes into the saved data that asked for it.
_Avoid_: Wipe ID, database UUID, save token

**Chat Restore**:
Recovery of one character's recent **Chats**, **Field Notes**, topic icons, and per-chat **Effort** from the companion's local copy after WoW loses the addon's saved data. It is offered once the player has chosen an assistant on that character, happens only if they accept, and never brings back chats they deleted.
_Avoid_: Chat sync, history sync, cloud backup, session import
