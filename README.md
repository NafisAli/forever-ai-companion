> [!IMPORTANT]
> **Personal Fork — Forever AI Companion Next**
>
> This is an unofficial personal fork (`next`) of [**Forever AI Companion**](https://github.com/lucasmenares/forever-ai-companion), originally created and authored by [@lucasmenares](https://github.com/lucasmenares). It is maintained for daily Windows-first, English-first use, may change or break at any time, and comes with no support—you are welcome to try it **at your own risk**.
>
> Most players looking for a supported release or CurseForge install should use the [official upstream project](https://github.com/lucasmenares/forever-ai-companion/releases) instead.

<p align="center">
  <img src="companion/assets/icon-256.png" width="128" alt="Forever AI Companion Next">
</p>

<h1 align="center">Forever AI Companion Next</h1>

<p align="center">
  Your AI assistant inside <b>World of Warcraft: Forever</b>.<br>
  Ask anything without leaving the game—the AI already knows your character, streams live progress, and keeps your Chats intact.
</p>

<p align="center"><sub>Windows-first &amp; English-first fork · Existing <code>es</code>/<code>de</code> translations inherited · Runs side-by-side with upstream</sub></p>

<p align="center"><sub>Unofficial fan project, not affiliated with Blizzard. Use it at your own risk: <a href="#blizzards-rules-and-your-own-risk">read the risks</a>.</sub></p>

<p align="center">
  <img src="docs/in-game-item-links.webp" width="900" alt="The Forever AI Companion window in WoW Forever: the player links the Naga Heartpiercer and asks if their equipped weapon is better; Fizzi answers with clickable item links, compares weapon DPS and stats, and suggests the Shrapnel Blaster quest reward">
  <br>
  <sub>Upstream screenshot shown while updated v2 screenshots are pending: ask Fizzi or Rizzik using your live level, quests, location, bags, gear, and open windows. Shift-click items to link them, and hover or click links in replies.</sub>
</p>

---

## Contents

- [What it is](#what-it-is)
- [Side-by-side fork isolation](#side-by-side-fork-isolation)
- [Getting started (Windows)](#getting-started-windows)
- [Using it in the game](#using-it-in-the-game)
- [Slash commands](#slash-commands)
- [Which AI to choose](#which-ai-to-choose)
- [Companion app dashboard & telemetry](#companion-app-dashboard--telemetry)
- [How it works](#how-it-works)
- [The Forever Almanac & live knowledge](#the-forever-almanac--live-knowledge)
- [Languages & macOS status](#languages--macos-status)
- [Privacy and safety](#privacy-and-safety)
- [Blizzard's rules and your own risk](#blizzards-rules-and-your-own-risk)
- [FAQ and troubleshooting](#faq-and-troubleshooting)
- [Uninstalling](#uninstalling)
- [For developers](#for-developers)

---

## What it is

**Forever AI Companion Next** connects **World of Warcraft: Forever** (`Interface 16001`, client `1.60.1`) to an external AI assistant with **zero `/reload` between messages**. It has two halves:

| Part | Where it lives | What it does |
|---|---|---|
| **The addon** (`ForeverAICompanionNext`) | `Interface\AddOns\ForeverAICompanionNext\` | The minimap button, **Companion Window**, **Compact HUD**, **Companion Bubble**, **Visual Uplink**, and **Metric Font** **Downlink** reader. Source stays under `addon/ForeverAICompanion/` for clean upstream merges. |
| **The companion app** (`ForeverAICompanionNext.exe`) | On your Windows PC | Receives your question via **Voice Uplink** or **Visual Uplink**, manages persistent **ACP Sessions** (or legacy API providers), records local token usage and chat backups, and streams answers back over `.ttf` **Metric Font** **Slots**. |

With every question (incremental **Context Deltas** on follow-up turns), the AI can inspect:

- **Character:** race, class, level, XP / rested XP, talents, specialization, stats, buffs, debuffs, weapon skills, recent deaths, and error messages;
- **Gear, bags & bank:** equipped items with tooltip stats/effects/set bonuses, bag items, ammo, and remembered bank contents;
- **Pet & spells:** pet abilities, rank, autocast, loyalty, training points, **Beast Training** options, stable pets, spellbook, and spells missing from action bars;
- **World & quests:** zone, subzone, coordinates, instance type, known flight paths, active quests with progress/rewards, target details, reputations, dungeon lockouts, group, and currencies;
- **Open windows & remembered data:** merchant, auction house, trainer, Beast Training, flight map, quest offer/turn-in, loot, shift-clicked item links, remembered crafting recipes, and seen auction prices (per realm and faction).

Choose between **Fizzi Sparkwrench** (gnome inventor, Alliance) and **Rizzik Fastfuse** (goblin engineer and dealer, Horde).

---

## Side-by-side fork isolation

`next` is designed to coexist safely alongside an upstream **Forever AI Companion** installation on the same PC and WoW client (see [`docs/adr/0006-fork-edition-isolation.md`](docs/adr/0006-fork-edition-isolation.md)):

| Surface | Upstream | Forever AI Companion Next |
|---|---|---|
| Addon folder & SavedVariables | `ForeverAICompanion` / `ForeverAICompanion_DB` | `ForeverAICompanionNext` / `ForeverAICompanionNext_DB` |
| Install & data folders | `ForeverAICompanion` | `%LOCALAPPDATA%\Programs\ForeverAICompanionNext` & `%APPDATA%\ForeverAICompanionNext` |
| Localhost port range | Upstream default | `47465+` |
| Framing magic | `FAIC` | `FAIN` (other editions' frames are ignored silently) |
| **Voice Uplink** | `ForeverAICompanion` SAPI voice | `ForeverAICompanionNext` SAPI voice (distinct COM CLSID) |
| Upstream auto-updater & legacy cleanup | Enabled | **Disabled** (never overwrites itself with upstream or deletes upstream folders) |

---

## Getting started (Windows)

**Requirements:** Windows 10 or 11, WoW Forever installed, an AI provider or subscription (see [Which AI to choose](#which-ai-to-choose)), and **Node.js `>=25.5`** if building `ForeverAICompanionNext.exe` from source (Node `>=22` is enough to run from source in dev mode).

### Option A: Build and run the Windows SEA executable

```powershell
cd companion
npm ci
npm run build       # produces dist/ForeverAICompanionNext.exe
```

Double-click `companion/dist/ForeverAICompanionNext.exe`. On unsigned builds, Windows SmartScreen may show **Windows protected your PC** → **More info** → **Run anyway**.

### Option B: Run from source (dev mode)

```powershell
cd companion
npm ci
npm run app         # opens the companion dashboard from source
```

### Complete setup in the app

1. **Your game:** the app auto-detects `World of Warcraft\_forever_`, or lets you pick it manually.
2. **The addon:** click **Install the addon** to install `ForeverAICompanionNext` and pre-create the 10,000-slot **Metric Font** **Slot Pool** plus `sentinel.ttf`.
3. **Your AI:** pick a subscription or API provider, sign in or paste your key, and click **Save and test**.
4. **Voice Uplink** (optional, recommended): install the isolated silent `ForeverAICompanionNext` voice (one administrator UAC prompt) so questions travel invisibly with no screen capture needed.
5. **Restart WoW completely** once after installing the addon or Voice Uplink (`/reload` is not enough the first time because WoW only discovers files that existed at launch).

---

## Using it in the game

### Dual Theme Mode & surfaces

- **Theme Mode** (`auto`, `blizzard`, or `daylight`): `auto` automatically matches **DaylightUI** when installed, or native Blizzard UI styling otherwise. Switch via **Tinker…** or `/ai theme` (changing modes prompts for `/reload`).
- **Companion Window:**
  - Growing multi-line composer (`Shift+Enter` for newlines, Up/Down to move across wrapped lines) that shrinks back after Send.
  - Per-**Chat** **Draft** persistence across chat switches and `/reload`.
  - Chat-list rows with **topic icons**, last-reply preview, and age (`now`, `5m`, `2h`, `3d`). Right-click any regular chat row for **Rename**, **Choose icon…** (22 icons in a 6×4 grid popover in both themes), or **Reset to automatic**. The title bar, **Companion Bubble**, and **Compact HUD** always keep your persona's portrait.
  - **Quick-Ask Chips** tailored to open game windows (merchant, auction house, trainer, Beast Training, quest offer/reward, flight map, loot) and your current target.
  - **Context Pills** showing what character or window state travels with your question, **What's new** dialog (once per update, or anytime via **Tinker… → What's new**), and a **version-mismatch notice** if the addon and companion versions drift.
- **Compact HUD:** collapsible docked view showing the latest reply summary, live **Activity Cue**, and composer. Click the reply summary to open the scrollable peek card. Entering combat automatically collapses to a slimmer HUD (composer row hidden, zero redundant health bar) while keeping the reply summary and peek clickable with zero taint.
- **Companion Bubble & whisper echo:** replies that arrive while the window is closed surface as a portrait-and-speech card and optionally echo into WoW chat as a local persona whisper with clickable `[open]` and `[reply]` links (modes: `summary`, `full`, `off`).
- **Rich reply links:** items seen in your data render as real WoW item links (hover, click, shift-click, ctrl-click); copyable macro boxes never create or execute macros automatically.

### Progressive streaming, Thoughts & cancellation

- Live **Activity Cues** show in-character progress (e.g. searching dispatches, checking bags/bank, consulting the **Forever Almanac**).
- Optional **Thought Whispers** stream into a collapsible **Thoughts (n)** drawer **above the reply** and remain collapsed in place above the reply once the answer finishes or is cancelled (controlled by your `thoughts` toggle and retention mode: `all`, `sources`, `minimal`).
- The **Consulted (n)** drawer remains at the bottom of finished replies.
- Click **Stop** mid-turn to cancel immediately—keeping any partial reply with a diegetic cancel footer—without waiting for the companion to finish.

### Field Notes, Ambient Sync & Companion Memory

- **Field Notes** (opt-in in **Options → AddOns → Forever AI Companion Next**): a single pinned per-character **Chat** (with a pinned note icon) that collects proactive tips for level milestones, new zones, dungeons, profession ranks, and unspent talent points. Tips share one **ACP Session**, so you can reply with follow-ups directly inside Field Notes. Pause/resume anytime with `/ai proactive pause|resume` or the Field Notes header button.
- **Ambient Sync** (on by default): quiet, zero-AI background refreshes that keep the companion's cached character context and **Context Sync Token** warm after login, Tier-3 window updates (bank, recipes, auction house, stable, flight map, Beast Training), and periodic state changes—waiting whenever you are busy, in combat, paused, or low on **Downlink** slots.
- **Companion Memory:** durable, cross-**Chat** **Memory Notes** (account-wide or per-character goals, farming plans, preferences) captured during play and editable or removable in the companion dashboard.

### Chat Restore after a SavedVariables wipe

If WoW wipes `ForeverAICompanionNext_DB`, nothing is sent before you act. The first time a character picks an assistant (via the chooser, game options, `/ai assistant`, or `/ai <question>`), the addon checks the companion's local per-character backup (`<dataDir>/transcripts.json`, storing up to 60 **Chats** × 40 messages × 2,000 chars per **Character Key**) and—if earlier chats are available—offers a popup inside the **Companion Window** with **Restore chats** and **Start fresh** (see [`docs/adr/0020-savedvariables-wipe-chat-restore.md`](docs/adr/0020-savedvariables-wipe-chat-restore.md)):

- **Offered per character:** each wiped character gets its own offer once you pick an assistant; brand-new characters and characters that already had an assistant see no popup.
- **Restore chats:** brings back up to 16 recent **Chats** at `full` budget (6 chats / 4 slots at `phase-only`; deferred to the next login at `final-only`), merging older **Field Notes** entries with newer ones and preserving topic icons, while keeping the assistant you just picked and any chats you wrote since the wipe. If a restore stops partway through, whatever arrived stays and **Try again** finishes it without duplicates.
- **Start fresh:** settles the offer for that character without deleting the companion's local copy or changing **Companion Memory**. Closing the popup, `/reload`, or relogging keeps the offer open for the next login.
- **Deleted-chat tombstones & ACP continuity:** respects deleted chats (`forgotten` / `pendingForget`), purges them from `acp-sessions.json`, and keeps each restored chat's `chat.id` so follow-ups resume the existing **ACP Session**.

---

## Slash commands

Every subcommand works under **`/ai`**, **`/ia`**, and **`/azia`**, with Spanish aliases shown in parentheses (matching `addon/ForeverAICompanion/core/Core.lua`):

| Command | What it does |
|---|---|
| `/ai` | Opens or closes the **Companion Window** |
| `/ai <question>` | Asks a question directly in the open **Chat** |
| `/ai new` (`nuevo`) | Starts a new **Chat** |
| `/ai hud` | Toggles between **Companion Window** and **Compact HUD** |
| `/ai theme [auto\|blizzard\|daylight]` (`tema`) | Shows or switches **Theme Mode** |
| `/ai assistant [fizzi\|rizzik]` (`asistente`) | Opens the chooser or switches directly between Fizzi and Rizzik |
| `/ai button [reset]` (`boton`, `botón`) | Shows/hides the minimap button, or resets its position |
| `/ai sound` (`sonido`) | Toggles the notification sound |
| `/ai proactive [on\|off\|pause\|resume]` (`proactivo`) | Shows **Field Notes** status, turns proactive tips on/off, or pauses/resumes for this session |
| `/ai ambient [on\|off\|now]` (`ambiente`) | Shows **Ambient Sync** status, toggles it, or queues a quiet sync now |
| `/ai move-uplink` | Toggles drag/lock mode for the **Visual Uplink** (or defers to DaylightUI unlock mode) |
| `/ai reset-uplink` | Moves the **Visual Uplink** back to its default position |
| `/ai data` (`datos`) | Shows the exact character data sent to the AI |
| `/ai status` (`estado`) | Prints diagnostics (version, slot budget, generation, channel, theme, last send) |
| `/ai inbox` (`buzon`, `buzón`) | Forces an immediate **Downlink** poll |
| `/ai probe [links]` (`probar`, `probar-canales`, `enlaces`) | Runs the invisible channel probe or clickable-link probe |
| `/ai test-voice` (`probar-voz`) | Tests whether WoW sees the silent **Voice Uplink** voice |
| `/ai help` (`ayuda`) | Lists slash commands |

You can also bind or invoke `ForeverAICompanionNext_Toggle()` from the addon compartment.

---

## Which AI to choose

| Option | Auth / Cost | Web search | Runtime Model Catalog |
|---|---|---|---|
| **Claude Code** (recommended) | Claude Pro / Max subscription | Yes | Live runtime discovery + seed fallback |
| **Antigravity CLI (`agy`)** | Google account / Google AI Pro / Ultra | Yes | Live runtime discovery + seed fallback |
| **Codex CLI** | ChatGPT Plus / Pro subscription | Yes | Plan default / configured slug |
| **Gemini API** | Google AI Studio API key | No | Seed + live discovery when key configured |
| **Claude API (Anthropic)** | Anthropic API key | Yes | Configured preset model |
| **OpenAI API (ChatGPT)** | OpenAI API key | No | Configured preset model |
| **Grok (xAI)** | xAI API key | No | Configured preset model |
| **Ollama (local)** | Local HTTP (`localhost:11434/v1`) | No | Configured local model |
| **Test mode (`echo`)** | Free (echoes gathered context; no AI) | — | — |

### ACP-first engine & Runtime Model Catalog

- **ACP providers** (`claude-code`, `antigravity`) run through a shared deep **`AcpEngine`** (`companion/src/acp/engine.js`) with:
  - Persistent per-(**Chat**, provider) **ACP Sessions** stored in `acp-sessions.json` and resumed across restarts;
  - **Turn Tool Policy** enforced at the companion's local **WoW MCP** server (plus `session/request_permission` where agents emit it);
  - **Context Deltas** + **Context Sync Token** (8-hex Adler-32 digest) so unchanged sections aren't resent;
  - Automatic dual-band **Auto-Compaction** with an in-world **Handoff Summary** (no manual `/compact` needed).
- **Runtime Model Catalog** (`companion/src/models/`, [`docs/adr/0018-runtime-model-catalog.md`](docs/adr/0018-runtime-model-catalog.md)): discovers available models live for **Claude Code**, **Antigravity**, and **Gemini API** (using `x-goog-api-key` header only, never in URLs), collapses secondary/older entries, and repairs retired choices automatically with a one-time in-game **Model Notice** when proven gone by a live list.

> **Note on Antigravity:** Connects to Google's unmodified `agy` CLI over its supported [Agent Client Protocol (ACP)](https://antigravity.google/docs/cli/acp) interface (`agy acp --stdio`) with an isolated temp `cwd` and profile stored under `<dataDir>/agy-profile`, honoring the **Turn Tool Policy** and rejecting local file, shell, and browser access.

---

## Companion app dashboard & telemetry

- **Token Usage Ledger** (`companion/src/usage/`, [`docs/adr/0019-local-token-usage-ledger.md`](docs/adr/0019-local-token-usage-ledger.md)): 100% local, prose-free append-only JSONL files under `<dataDir>/usage/YYYY-MM.jsonl` recording every real AI call (manual turns, proactive **Field Notes** tips, **Auto-Compaction** summaries, **Test AI**, and failed/cancelled attempts; `echo` and **Ambient Sync** excluded). Expand the **Token usage** row in the Dashboard for KPI cards, Provider+Model breakdown, inline SVG trend bars, `Today` / `7d` / `30d` / `All time` and `All turns` / `Manual` / `Tips` / `Compaction` filters (**Test AI** calls count under `All turns`), **Open folder**, and **Clear history**.
- **Companion Memory manager:** view, edit, or delete account-wide and per-character **Memory Notes**.
- **Your own notes:** click **Open folder** under **Your own notes** to drop `.md` or `.txt` files that layer server-specific notes onto the **Forever Almanac**.

---

## How it works

WoW addons **cannot access the internet or write files**. `next` bridges both directions with **zero `/reload`** using two isolated transports:

```mermaid
sequenceDiagram
    participant P as Player
    participant A as Addon (ForeverAICompanionNext)
    participant U as Voice Uplink / Visual Uplink
    participant C as Companion App (FAIN)
    participant AI as ACP / Legacy AI
    P->>A: Types question (or Ambient Sync / Tip)
    A->>A: Gathers Context Delta + Context Sync Token
    A->>U: Sends FAIN frame (Voice Uplink, or multi-Beat Visual Uplink)
    U->>C: voice-inbox.js or native WGC/PrintWindow capture helper
    C-->>A: Writes CONTROL(ack) Metric Font .ttf into next Slot
    C->>AI: Runs turn (persistent ACP Session + WoW MCP + Almanac)
    AI-->>C: Streams tool cues, thoughts & answer
    C-->>A: Streams CONTROL(progress) & REPLY Metric Font .ttf Slots
    A->>P: Updates Thoughts, reply, HUD, Bubble & whisper echo
```

### Uplink

1. The addon encodes the request JSON with `FAIN` framing, length, and checksum—skipping unchanged character sections via the **Context Sync Token**.
2. **Voice Uplink** (recommended): hands the payload to the isolated `ForeverAICompanionNext` Windows SAPI 5 speech engine (`companion/tts/ForeverAICompanionTts.cs`), which writes chunks into `%APPDATA%\ForeverAICompanionNext\tts-inbox\` without producing audio.
3. **Visual Uplink** (automatic fallback, or when Voice Uplink is off): renders the **Persona**'s **Uplink Style** around a central **Capstone**. The **Rune Halo**, two counter-rotating rings of Titan-forged runes, is Bram's style and the fallback when another one isn't available (`addon/ForeverAICompanion/transport/RuneHalo.lua`, [`docs/adr/0015-titan-twin-halo-visual-uplink.md`](docs/adr/0015-titan-twin-halo-visual-uplink.md)). Whole-pixel **Visual Uplink size** (`Auto`, `Small`, `Normal`, `Large`) is tunable in **Tinker… → Visual Uplink Size**, and multi-**Beat** bursts recover dropped frames via selective retransmit ([`docs/adr/0017-multi-beat-selective-retransmit-and-recovery.md`](docs/adr/0017-multi-beat-selective-retransmit-and-recovery.md)). On Windows, the companion extracts a static native capture helper (`ForeverAICompanionCapture.exe`, WGC/PrintWindow) that reads it even behind other windows. (Legacy top-edge Pixel Strips remain decodable for compatibility.)

### Downlink

- Installing the addon pre-creates a **10,000-slot nested Metric Font Slot Pool** (`slots\0\0001.ttf` … `slots\9\1000.ttf`) plus a static `sentinel.ttf` inside `Interface\AddOns\ForeverAICompanionNext\slots\` ([`docs/adr/0001-ttf-metric-font-downlink.md`](docs/adr/0001-ttf-metric-font-downlink.md), [`docs/adr/0014-nested-slot-pool-scaling-and-synchronous-codec.md`](docs/adr/0014-nested-slot-pool-scaling-and-synchronous-codec.md)).
- Each `.ttf` encodes binary `FAIN` frame bytes (optional LZW compression + Adler-32 checksum) in glyph advance widths (`U+E010..U+F7FF`), measured cleanly inside WoW's Lua 5.1 sandbox by `DownlinkCodec.lua`—working identically when audio is muted, under Error 13, or in combat.
- **Control Frames** (`status`, `ack`, `progress`, `cancelled`, `failed`, `retransmit`, `resync`, `resync_retry`, `restore`) share the same sequential stream as **Reply Chunks**.
- Exhausting all 10,000 slots in one marathon session triggers automatic **overflow generation** rollover (`slots\g<k>\`, ready after a single `/reload`). Between WoW sessions, `resetPool` truncates only the recorded written slots (plus a contiguous orphan check, or sweeps all primary buckets if `state.json` has no recorded writes).

---

## The Forever Almanac & live knowledge

The companion bundles the **Forever Almanac** ([`docs/adr/0013-forever-almanac-and-live-search-knowledge.md`](docs/adr/0013-forever-almanac-and-live-search-knowledge.md)):

- Base guide: [`companion/knowledge-builtin/wow-forever.md`](companion/knowledge-builtin/wow-forever.md) (header tracks `date`, `gameVersion`, and `build`).
- Detailed topic index: [`companion/knowledge-builtin/wow-forever-topics.md`](companion/knowledge-builtin/wow-forever-topics.md) (pre-matched within budget and searchable via WoW MCP).
- Player server notes: `.md`/`.txt` files added via **Your own notes → Open folder** in the Dashboard.
- Both built-in files auto-refresh from the freshest of the fork `next` and upstream `main` guides when newer, and are fenced off as reference data beneath live game state and verified web search.

---

## Languages & macOS status

- **English-first on `next`:** new fork-only UI strings, What's New entries, and companion microcopy are written in English (with runtime fallback to `en`). Existing `es` and `de` translations inherited from upstream remain intact and validated in `npm test`.
- **macOS (inherited / untested on `next`):** upstream macOS modules live under `companion/src/platform/macos/` and `companion/scripts/build-mac.js`, but `next` is developed, built, and verified exclusively on **Windows**.

---

## Privacy and safety

- **Local-first, zero project servers:** your questions, context, transcripts, and usage stats go only to the AI provider you configure.
- **Encrypted API keys:** stored in `%APPDATA%\ForeverAICompanionNext\config.json` encrypted with **Windows DPAPI** for your Windows account (plaintext keys are auto-encrypted on startup).
- **Local Chat backups & prose-free usage ledger:**
  - `%APPDATA%\ForeverAICompanionNext\transcripts.json` (git-ignored in dev mode as `companion/transcripts.json`) stores bounded recent chats locally solely for **Chat Restore**—never sent externally.
  - `%APPDATA%\ForeverAICompanionNext\usage\YYYY-MM.jsonl` (git-ignored in dev mode as `companion/usage/`) stores strictly prose-free telemetry (tokens, timings, model/provider, tool counts—no prompts, replies, memory text, or secrets).
- **Isolated Voice Uplink:** the machine-wide SAPI engine DLL lives under `%ProgramFiles%\ForeverAICompanionNext`, ignores any speech without this edition's framing, and never logs unrelated text.
- **Sandboxed ACP & Codex:** `claude-code`, `antigravity`, and `codex` run in an empty temp folder with **Turn Tool Policy** rejecting local file/shell/browser access; Windows Codex detection verifies OpenAI's Authenticode signature.
- **Local-only dashboard:** binds to `127.0.0.1` (`47465+`) with custom-header CSRF protection.
- **Channel probe:** `/ai probe` only watches game files while running (and briefly after for logout writes).
- **Game integrity:** does not read/modify WoW memory, patch game files, or automate gameplay.

---

## Blizzard's rules and your own risk

> **Forever AI Companion Next is an unofficial fan project. It is not made, endorsed, or approved by Blizzard Entertainment. You use it at your own risk, provided as is, with no warranty of any kind.**

### Blizzard's UI Add-On Development Policy

| Rule | This project |
|---|---|
| Free | Yes — free, no paywalls |
| Public, readable code | Yes — unobfuscated Lua and JavaScript in this repo |
| No harm to realms or other players | Yes — sends nothing to realms/players in normal use (optional `/ai probe` whispers yourself once) |
| No ads or donation requests in-game | Yes — none |
| Blizzard may disable any API | Applies — see risks below |

### Terms of Use & practical risks

1. **Zero automation:** you type every question and read text replies; the addon never presses keys, clicks, moves your character, or modifies macros for you.
2. **No memory reading or game-file patching:** writes occur strictly inside `Interface\AddOns\ForeverAICompanionNext\slots\`.
3. **Combat use:** asking and reading remain available in combat (with a slimmer Compact HUD and an in-character combat-hold cue) but perform zero gameplay actions. Asking mid-fight is the closest area to Blizzard's combat-addon stance—keep your eyes on the game.
4. **Unusual IPC:** exporting via silent SAPI TTS or capturing the **Visual Uplink** on-screen and returning data via dynamically generated `.ttf` **Metric Fonts** uses normal OS/addon primitives not designed for chat companions. Blizzard can break either path in a patch or enforce ToS broadly at its discretion.
5. **AI accuracy & provider terms:** answers can be stale or wrong; double-check before spending gold or time. Subscriptions and API keys remain governed by your provider's terms.

---

## FAQ and troubleshooting

**No answer arrives.**
- Check the status line under the chat title (green = ready; red explains why).
- Confirm `ForeverAICompanionNext` is running (tray icon next to the clock) and try `/ai inbox` or `/ai status`.
- After installing the addon or Voice Uplink for the first time, fully restart WoW.
- If using **Visual Uplink**, keep WoW in windowed or fullscreen-windowed mode and ensure the **Visual Uplink** isn't covered by another addon frame or off-screen (`/ai move-uplink` or `/ai reset-uplink`).

**The minimap button disappeared.**
Use `/ai button` to show it or `/ai button reset` to restore its starting spot.

**I wiped my WoW SavedVariables—can I get my chats back?**
Yes: once you pick an assistant on a character while the companion app is running with `<dataDir>/transcripts.json`, the addon checks for earlier chats and shows a popup in the **Companion Window** to **Restore chats** or **Start fresh**. Your chosen assistant stays, chats written since the wipe are kept, and each character gets its own offer.

**Do I need to restart WoW after filling 10,000 Downlink slots?**
No—the **Slot Pool** rolls over to an overflow generation (`slots\g<k>\`). Just type `/reload` when prompted.

**Does it run on Mac?**
`next` is Windows-first and only tested on Windows. Inherited macOS support remains untouched under `companion/src/platform/macos/`.

---

## Uninstalling

Open the companion dashboard → **Other actions** → **Uninstall**. It removes `ForeverAICompanionNext`, its **Slot Pool**, the isolated `ForeverAICompanionNext` Voice Uplink (if installed), settings, shortcuts, and the installed program—leaving any side-by-side upstream installation untouched.

---

## For developers

### Structure

```text
addon/ForeverAICompanion/       Addon source (Lua 5.1, Interface 16001; installed as ForeverAICompanionNext)
  ForeverAICompanion.toc
  assets/glow.tga
  core/                         Core, Chats (topic icons + restore), Collect, AmbientSync, Proactive,
                                Personas, CharKey, Json, Locale, WhatsNew, ZoneLevels
  transport/                    DownlinkCodec, Live (10k Metric Font pool), Uplink, RuneHalo, Voice, Probe
  ui/                           Window, Bubble, Button, Options, RichText, Theme (Blizzard & DaylightUI)
companion/
  src/
    identity.js config.js secrets.js guide.js prompt.js i18n.js context-cache.js
    assets.js detect.js install.js migrate.js tray.js updater.js claude-code.js
    acp/                        engine, turn, rpc, denials, claude, antigravity, antigravity-login
    app/                        main, controller, server, system, ui.html
    context/                    almanac, cache, charkey, compactor, memory, proactive, prompt,
                                summary, topic, transcripts, wow-mcp
    downlink/                   beacon, codec, frame, pool, progress, state
    models/                     catalog, repair, sources/{antigravity,claude-code,defaults,gemini,index,session-discovery}
    platform/macos/             Inherited upstream macOS modules (untested on next)
    providers/                  index dispatcher + legacy/{anthropic,codex,openai}
    uplink/                     watcher, voice-inbox, tts-voice, screen-reader, rune-halo, retransmit, grid, image, probe
    usage/                      Local Token Usage Ledger (invocation, schema, store, index)
  capture/                      Native Windows WGC/PrintWindow helper (ForeverAICompanionCapture.cpp, rune_locator.h)
  tts/                          Silent SAPI 5 voice engine (ForeverAICompanionTts.cs)
  tray/                         System tray icon helper (Tray.cs)
  knowledge-builtin/            wow-forever.md & wow-forever-topics.md
  scripts/                      build.js, bundle.js, build-capture.mjs, capture-selftest.mjs,
                                smoke-windows.mjs, smoke-support.mjs, make-icon.ps1, build-mac.js, curseforge.mjs
  test/                         Unit & integration tests (Node test runner + fengari Lua sandbox)
docs/
  FORK-WORKFLOW.md              next/main fork workflow & upstream PR extraction
  adr/                          Architecture Decision Records (0001–0003, 0005–0020)
  agents/                       Issue tracker, triage labels & domain rules
  research/                     Dated research snapshots
GLOSSARY.md                     Canonical domain vocabulary
```

### Build, test & smoke verification

```powershell
cd companion
npm ci
npm test                 # runs all JS tests, fengari Lua tests, syntax checks & i18n checks
npm run app              # launches the companion app from source
npm run build            # builds dist/ForeverAICompanionNext.exe (requires Node >=25.5 on Windows)
npm run build:capture    # rebuilds the native Windows capture helper only

# Smoke test against a sandboxed temp folder (never touches live WoW):
# Add --no-voice when running non-elevated; exits 2 safely if Next voice is already installed locally.
node scripts/smoke-windows.mjs --no-voice dist/ForeverAICompanionNext.exe smoke-out
node scripts/smoke-windows.mjs --pixel-strip-only dist/ForeverAICompanionCapture.exe
```

Useful dev/test environment variables (`FAIC_*`): `FAIC_DATA_DIR`, `FAIC_INSTALL_DIR`, `FAIC_WOW_DIR`, `FAIC_PROVIDER`, `FAIC_LANG`, `FAIC_NO_SHORTCUTS`, `FAIC_NO_NOTIFICATIONS`, `FAIC_NO_MAC_VOICE`, `FAIC_SHELL`, `FAIC_UPDATE_API`.

### Key documentation

- [`GLOSSARY.md`](GLOSSARY.md) — shared terminology across addon, companion, and ADRs.
- [`docs/adr/`](docs/adr/) — Architecture Decision Records (`0001`–`0003`, `0005`–`0020`).
- [`docs/FORK-WORKFLOW.md`](docs/FORK-WORKFLOW.md) — how `next`, `main`, upstream merges, and `upstream-pr` extraction work.
- Upstream project & credits: [lucasmenares/forever-ai-companion](https://github.com/lucasmenares/forever-ai-companion) (thanks to [@lucasmenares](https://github.com/lucasmenares), [@Zemnexx](https://github.com/Zemnexx) for security hardening, and [@lammertw](https://github.com/lammertw) for Grok support).
