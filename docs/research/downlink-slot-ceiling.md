# Research: Breaking or Expanding the 2,000-Slot Downlink Ceiling

**Ticket:** [#18](https://github.com/NafisAli/forever-ai-companion/issues/18) (`wayfinder:research`)  
**Target client:** World of Warcraft Classic / Forever `1.60.1` (TOC `16001`, builds `71139` / `71309`, Windows-first `next` fork)  
**Primary sources audited:**
- ADRs: [`docs/adr/0001-ttf-metric-font-downlink.md`](../../docs/adr/0001-ttf-metric-font-downlink.md), [`0002-pure-ttf-downlink-signaling.md`](../../docs/adr/0002-pure-ttf-downlink-signaling.md), [`0003-downlink-slot-pool-and-isolation.md`](../../docs/adr/0003-downlink-slot-pool-and-isolation.md), [`0005-windows-uplink-transport-strategy.md`](../../docs/adr/0005-windows-uplink-transport-strategy.md), [`0006-fork-edition-isolation.md`](../../docs/adr/0006-fork-edition-isolation.md)
- Production code: [`addon/ForeverAICompanion/DownlinkCodec.lua`](../../addon/ForeverAICompanion/DownlinkCodec.lua), [`addon/ForeverAICompanion/Live.lua`](../../addon/ForeverAICompanion/Live.lua), [`addon/ForeverAICompanion/Core.lua`](../../addon/ForeverAICompanion/Core.lua), [`companion/src/downlink.js`](../../companion/src/downlink.js), [`companion/src/downlink-frame.js`](../../companion/src/downlink-frame.js), [`companion/src/install.js`](../../companion/src/install.js), [`companion/src/config.js`](../../companion/src/config.js), [`companion/src/beacon.js`](../../companion/src/beacon.js), [`companion/src/watcher.js`](../../companion/src/watcher.js), [`companion/src/state.js`](../../companion/src/state.js), [`companion/scripts/curseforge.mjs`](../../companion/scripts/curseforge.mjs)
- Empirical WoW Forever `1.60.1` probe lab artifacts: [`probe-lab/addon/TransportProbe.lua`](../../probe-lab/addon/TransportProbe.lua), [`probe-lab/results-run1/`](../../probe-lab/results-run1/), [`probe-lab/results-run2/`](../../probe-lab/results-run2/), [`probe-lab/results/`](../../probe-lab/results/) (Run 3), and [`probe-lab/ttf-poll-probe/`](../../probe-lab/ttf-poll-probe/) (Run 4)
- Local Windows NTFS microbenchmarks (this machine, Node.js `v26.10.0`, 2,000–20,000 0-byte `.ttf` files, flat vs. `100×100` nested)

---

## Executive Summary

1. **No viable alternative zero-reload, zero-DLL Downlink channel exists in WoW Forever `1.60.1`.** Every other file/media/API surface in the Lua 5.1 sandbox is either empirically ruled out by `probe-lab/` (`.tga` textures fail `0 → valid` live load; `.wav`/audio positive-caches, breaks on mute/Error 13, and carries 1 bit/file; `LoadAddOn` cannot reload without `/reload` and pollutes `AddOns/`), lacks any live disk-read or clipboard-read API (`Config.wtf`, `SavedVariables`, `C_Clipboard` = `nil`), or requires kernel drivers / synthetic input injection that violate Blizzard anti-cheat/ToS (`C_GamePad.GetDeviceRawState`, `SendInput`). **Metric Fonts** remain the sole high-bandwidth, combat-safe, mute-safe, zero-reload Downlink channel.
2. **We do NOT need to break out of the Slot Pool to ship rich progressive updates—and `next` can cheaply scale the Slot Pool to `10,000` Slots.** Today's `POOL_SIZE = 2000` is bounded primarily by **upstream CurseForge `.zip` packaging ergonomics** (`companion/scripts/curseforge.mjs`), not by WoW or Windows NTFS limits. On Windows `next` (which installs directly via `companion/src/install.js` with no CurseForge zip), 0-byte `.ttf` stubs are MFT-resident (0 data clusters allocated, ~1 KB MFT metadata each), cold-creating `10,000` stubs takes **2.21 s** flat (**1.82 s** nested `100×100`), and optimizing `resetPool()` from `O(N)` `statSync` calls (**616 ms** at 10k / **1,567 ms** at 20k) to `readdirSync` + cursor-bounded truncation drops reset time to **~39 ms** independent of pool size.
3. **Coalesced `1.5–2.0 s` progressive updates fit comfortably even inside `2,000` Slots for typical play, and gain 5× marathon headroom at `10,000` Slots:**
   - **Phase-only updates (`4–5` Slots/turn):** `109–349` Slots in a 4h session (15–60 Q) and `205–445` Slots in a 12h session — only **11–22%** of `2,000` Slots (**2.2–4.5%** of `10,000`).
   - **Coalesced `1.5–2.0 s` thinking + partial replies (`6–10` Slots/turn):** `139–649` Slots in 4h and `235–745` Slots in 12h (15–60 Q) — **15–37%** of `2,000` (**3.0–7.5%** of `10,000`; **985–1,642 turns** max in 12h at 10k).
   - **Fine-grained `0.5 s` streaming (`17–32` Slots/turn):** **Exhausts `2,000` Slots** in a 12h / 60 Q session (`1,165–2,065` Slots, **103.3%**), and bloats positive-cached `.ttf` native RAM; even at `10,000` Slots it is unnecessary compared to `1.5–2.0 s` coalescing.
   - **Surprising `FontString` insight:** Because `Live.lua` already polls at `0.5 s` during `AWAITING_REPLY`, coalesced `1.5–2.0 s` updates only increase session `FontString`s by **+11% to +22%** (`4,324 → 4,804–5,284` in 12h / 60 Q), and two minor fixes (`fs:Hide(); fs:ClearAllPoints()` in `DownlinkCodec.lua` + 1-empty burst exit on `CONTROL` frames) push that overhead near zero.
4. **Unexpected primary-source finding from Run 2 (`created_after.ttf`):** In [`probe-lab/results-run2/SavedVariables-latest.lua`](../../probe-lab/results-run2/SavedVariables-latest.lua) (single `Wow.exe` PID `29004`, never restarted), `created_after.ttf` threw `"file not found"` before `/reload` **but loaded cleanly (`identity = "A"`) after `/reload`**. While reused filenames (`pos_cache_1.ttf`) stay permanently positive-cached across `/reload`, **brand-new filenames created mid-session appear to enter WoW's manifest on `/reload`**. If confirmed in a live probe, this contradicts ADR-0003's assumption that exhaustion *strictly* requires restarting WoW—a `/reload`-triggered overflow generation folder (`slots/g2/`) could serve as a zero-restart emergency escape hatch!
5. **Recommended path:** Keep **Metric Font** **Downlink** (ADR-0001/0002 stand), adopt **coalesced `1.5–2.0 s` progressive updates** with adaptive budget throttling, run **Probe P1** (WoW startup & `/reload` scan time at `10,000` / `20,000` stubs) and **Probe P2** (`Wow.exe` native RAM at `500 / 2,000` loaded `.ttf`s + font-cache LRU check), and if clean, extend ADR-0003 for `next` to **`POOL_SIZE = 10,000`** with `O(used)` `resetPool()`.

---

## 1. Scaling the Metric Font Slot Pool

### 1.1 What Actually Bounds `POOL_SIZE = 2000` Today?

A complete audit of the repository shows `POOL_SIZE = 2000` is **not** a WoW engine ceiling. It was selected in [`docs/adr/0003-downlink-slot-pool-and-isolation.md`](../../docs/adr/0003-downlink-slot-pool-and-isolation.md) to balance multi-day idle uptime (`~166 h` at `≤ 12` keepalives/hr) against **upstream CurseForge `.zip` distribution ergonomics**:

| Coupling point | Location | Current behavior / bound | Scaling impact |
|---|---|---|---|
| **CurseForge `.zip` packaging** | [`companion/scripts/curseforge.mjs:8-10, 30-55, 92-98`](../../companion/scripts/curseforge.mjs#L92-L98) | Packs every 0-byte stub into `ForeverAICompanion-<ver>.zip` via PowerShell `CreateEntryFromFile` loop; asserts `files >= 2000` and `slots/2000.ttf`. | **Upstream-only constraint.** `next` does NOT ship via CurseForge ([`AGENTS.md`](../../AGENTS.md), [`docs/adr/0006-fork-edition-isolation.md`](../../docs/adr/0006-fork-edition-isolation.md)). At 20k entries, a `.zip` adds ~2 MB of central-directory headers and slow unzip/review times. |
| **Companion pool constant & readiness check** | [`companion/src/downlink.js:23, 90-97`](../../companion/src/downlink.js#L90-L97) | `export const POOL_SIZE = 2000`. `isPoolReady()` stats `sentinel.ttf` and checks `existsSync(downlinkSlot(poolSize))`. | **`O(1)` (`2` syscalls)** regardless of `POOL_SIZE`. Already parameterized via `{ poolSize = POOL_SIZE }` in `downlink.js` and `install.js:36, 105, 138`. |
| **Companion `ensurePool()` & `resetPool()` loops** | [`companion/src/downlink.js:101-156`](../../companion/src/downlink.js#L101-L156) | Synchronously loops `i = 1..poolSize` calling `fs.existsSync(file)` (`ensurePool`) or `fs.statSync(file)` (`resetPool`) on the main Node event loop (called from `beacon.js:81` on WoW exit). | **Real bottleneck above ~5,000 Slots unless optimized!** Blocks Node's event loop for `616 ms` at 10k, `1,567 ms` at 20k, and `~4 s` at 50k (measured below). Easily fixed to **~39 ms** via `readdirSync` + cursor-bounded truncate! |
| **Slot filename formatting** | [`companion/src/config.js:252`](../../companion/src/config.js#L252), [`addon/ForeverAICompanion/Live.lua:22-23`](../../addon/ForeverAICompanion/Live.lua#L22-L23) | JS `pad(i, 4)` and Lua `slots\\%04d.ttf`. | Technically compatible above `9,999` (both produce `"10000.ttf"`), though `%05d` or `slots/00/0001.ttf` keeps lexicographic sorting and Explorer responsiveness clean. |
| **Addon `Live.lua` guard & `DownlinkCodec.lua`** | [`addon/ForeverAICompanion/Live.lua:22, 175, 302, 323, 355, 408, 446`](../../addon/ForeverAICompanion/Live.lua#L22), [`DownlinkCodec.lua`](../../addon/ForeverAICompanion/DownlinkCodec.lua) | `Live.POOL_SIZE = 2000` is only a numeric upper-bound check and `/ai status` display; `DownlinkCodec.lua` is completely pool-size agnostic. | Zero architectural coupling. `Live.lua` could even adopt a `poolSize` field from `CONTROL(status)` or match a shared constant. |
| **Companion cursor persistence** | [`companion/src/state.js:37-39, 63-64`](../../companion/src/state.js#L37-L39) | `nextSlot` stored as plain positive JSON integer (`positiveInt`). | No upper bound. |
| **Smoke test assertions** | [`companion/scripts/smoke-windows.mjs:452-454, 515`](../../companion/scripts/smoke-windows.mjs#L452-L454) | Hardcoded `slots/2000.ttf` check and `padStart(4, '0')`. | Trivial constant update. |

### 1.2 Quantitative Scaling Analysis on Windows `next` (2k / 5k / 10k / 20k / 50k Slots)

Empirical NTFS timings measured directly on this Windows machine (Node.js `v26.10.0`, live Windows Defender active, `.scratch/` temporary directory deleted after run), with `100` written 4 KB `.ttf` files truncated during `resetPool`:

| Pool Size (`N`) | Layout | NTFS Data Clusters (idle) | NTFS MFT Metadata (`~1 KB/file`) | Cold Create (`ensurePool`) | Current `resetPool()` (`statSync` all `N` + trunc 100) | Optimized `resetPool()` (`readdirSync` + trunc 100) | Uninstall (`rmSync`) | Explorer Usability | WoW Startup / `/reload` Scan |
|---:|---|---:|---:|---:|---:|---:|---:|---|---|
| **2,000** *(current)* | flat | 0 B | ~2 MB | **0.40 s** | **164 ms** | **36.7 ms** (`0.5 ms` readdir) | 0.27 s | Instant | Verified OK in production |
| **5,000** | flat | 0 B | ~5 MB | **0.99 s** | **341 ms** | **37.9 ms** (`1.1 ms` readdir) | 0.64 s | Fast | Untested (likely < 20 ms delta) |
| **10,000** | flat | 0 B | ~10 MB | **2.21 s** | **616 ms** | **38.7 ms** (`2.1 ms` readdir) | 1.25 s | Slight lag if opened | **Untested — Probe P1** |
| **10,000** | nested `100×100` | 0 B | ~10.1 MB | **1.82 s** | **573 ms** | ~40 ms (`100` subdirs) | 1.22 s | Instant | **Untested — Probe P1** |
| **20,000** | flat | 0 B | ~20 MB | **3.73 s** | **1,567 ms** | **43.3 ms** (`4.9 ms` readdir) | 2.76 s | Noticeable lag if opened | **Untested — Probe P1** |
| **50,000** *(linear extrap.)* | flat / `50×1000` | 0 B | ~50 MB | **~9.5–11 s** | **~3.9–4.5 s** | **~52 ms** (`~13 ms` readdir) | ~6.9 s | Poor if flat; OK if nested | **Untested — high risk of noticeable startup/`/reload` scan cost** |

**Key Windows NTFS & WoW observations:**
- **Zero data-cluster footprint for unused stubs:** On NTFS, 0-byte files store a resident 0-length `$DATA` attribute inside their 1 KB MFT record, allocating **0 data clusters**. Only *actually written* Slots occupy data clusters during a session (e.g., 500 written Slots × ~15 KB average ≈ ~7.5 MB, all reclaimed to 0 bytes by `truncateSync(file, 0)` on WoW exit).
- **Written `.ttf` size formula** (from [`companion/src/downlink-frame.js:80-414`](../../companion/src/downlink-frame.js#L80-L414)): `~1,000 B` fixed TrueType tables + `44 B` per wire byte (`36 B` `BOX_GLYPH_64` + `4 B` `loca` + `4 B` `hmtx`):
  - `CONTROL(ack)` (~66 B frame) → **`~3.9 KB`**
  - `CONTROL(progress)` (~171 B frame) → **`~8.5 KB`**
  - Typical `REPLY` (~821 B LZW frame) → **`~37 KB`**
  - Max single-slot `REPLY` (`SOFT_WIRE_CAP = 6,000` B wire → `6,021` B frame) → **`~266 KB`**
- **Flat vs. nested subdirectories (`slots/00/0001.ttf`..`09/1000.ttf` or `100×100`):**
  - NTFS uses a B-tree directory index, so flat `10,000` and `20,000` scale linearly in Node.js (`0.19–0.22 ms/file` cold create; `2.1–4.9 ms` `readdirSync`).
  - Nested `100×100` was **18% faster** on cold create (`1.82 s` vs. `2.21 s`) and prevents Windows Explorer from choking if a player inspects `slots/`.
  - A **`10×1000`** (`slots/0/0001.ttf..9/1000.ttf`) or **`20×1000`** layout gives the best of both worlds: only 10–20 subdirectories for WoW's recursive startup walk (negligible directory-open overhead), ≤ 1,000 files per folder (instant in Windows Explorer and friendly to exFAT if a player runs WoW off an external drive), and trivial mapping `dir = floor((slot-1)/1000), idx = ((slot-1)%1000)+1`.
- **Optimizing `resetPool()` / `ensurePool()` is mandatory before scaling past `5,000`:**
  - Today, [`downlink.js:129-140`](../../companion/src/downlink.js#L129-L140) calls `fs.statSync()` `POOL_SIZE` times synchronously inside `beacon.js`. At `20,000` Slots that stalls the companion HTTP UI server for **1.57 s** on every WoW exit.
  - Replacing the existence check with `new Set(fs.readdirSync(dir))` (`2.1 ms` at 10k, `4.9 ms` at 20k) and truncating `1..Math.min(poolSize, prev.nextSlot + 16)` (plus an optional async background sweep for crash recovery if `state.json` lagged behind disk) keeps `resetPool()` at **~39–43 ms** even at `20,000` Slots.

### 1.3 Can Single-Frame Capacity or `FontString` Tricks Expand the Ceiling?

- **Increasing bytes per Slot (CJK range / 10-bit packing) does NOT solve progressive-update Slot burn:**
  - Run 3 ([`probe-lab/results/SavedVariables-latest.lua`](../../probe-lab/results/SavedVariables-latest.lua), `payload16kA`) already proved a single `.ttf` can decode **16,106 bytes** (`crcMatch = true`, `68.7 ms` CPU / `166 ms` wall) by extending into CJK `U+4E00..U+8DFF` (up to `27,120` wire bytes combined with PUA `U+E010..U+F7FF`), and `tenBitTest` passed `64/64` at 1440p (rejected in ADR-0001 for 768p/CoreText safety).
  - However, **each time-separated progressive update still consumes 1 distinct Slot**, because once WoW loads a `.ttf` path it positive-caches that file for process lifetime. Raising bytes/Slot only reduces multi-chunk splits on huge final replies—which are already rare because `SOFT_WIRE_CAP = 6,000` LZW wire bytes holds `~12–18 KB` of English UTF-8 JSON in 1 Slot.
- **`FontString` memory & layout hygiene (free win in `DownlinkCodec.lua`):**
  - Expanding `POOL_SIZE` from `2,000` to `10,000` creates **zero** extra `FontString`s by itself—`FontString` count is strictly a function of **poll ticks**, not `POOL_SIZE`.
  - In [`addon/ForeverAICompanion/DownlinkCodec.lua:302-320`](../../addon/ForeverAICompanion/DownlinkCodec.lua#L302-L320), every failed (empty-slot) `TryLoadFont()` call creates a `FontString` on `self.host`, anchors it via `SetPoint`, and leaves it `:Show()`n forever (`self.host` is hidden only via `SetAlpha(0)`). Calling `fs:Hide(); fs:ClearAllPoints()` immediately on `TryLoadFont` failure (and after `ReadSlotAsync` finishes decoding) removes dead `FontString`s from WoW's active layout/region traversal at zero risk. (Note: native C++ `CSimpleFontString` structs still cannot be destroyed by Lua GC until `/reload`.)
  - **Run 4 proof on `FontString` reuse:** Reusing one `FontString` to poll the *same* 0-byte path failed **100% (0/13)** in Run 4—both without reset (`same`, 0/4) and even after resetting to `STANDARD_TEXT_FONT` (`reset`, 0/9)—because negative caching of 0-byte `.ttf` stubs is per-`FontString` instance, whereas fresh `FontString`s passed **100% (12/12)** with zero per-path cooldown ([`probe-lab/ttf-poll-probe/analyze.mjs`](../../probe-lab/ttf-poll-probe/analyze.mjs) output).

---

## 2. Alternative Zero-Reload Downlink Mechanisms in WoW Forever `1.60.1`

This section audits every candidate file, media, and OS/Lua channel in WoW Forever `1.60.1`, strictly separating **empirically verified facts** from **untested hypotheses**.

### 2.1 Verified Facts (Tested in `probe-lab/` or Confirmed by WoW `1.60.1` API Dumps)

| Mechanism | Status in WoW Forever `1.60.1` | Primary Evidence | Why It Cannot Replace / Bypass the Slot Pool |
|---|---|---|---|
| **Pre-created `.ttf` Metric Fonts (`SetFont`)** | **VERIFIED WORKING** (current production) | `probe-lab/` Runs 2, 3, 4; ADR-0001/0002/0003 | High bandwidth (`6,128` B/slot PUA; `16 KB+` proven w/ CJK), combat-safe, mute-safe, Error-13-safe, zero per-path negative cooldown with fresh `FontString`. **Bounded only by process-lifetime positive caching per path** (Run 2 `pos_cache_1.ttf`: stayed identity `A` across overwrite to `B`, font-size changes `64→68→70→76→78`, fresh `FontString`s, and `/reload`; NTFS `atime == mtime` confirmed WoW never re-opened the file). |
| **Mid-session newly created `.ttf` WITHOUT `/reload`** | **VERIFIED BLOCKED** | Run 2 ([`results-run2/SavedVariables-latest.lua:164, 1625, 2134`](../../probe-lab/results-run2/SavedVariables-latest.lua#L2127-L2184)) | `created_after.ttf` created in Phase 2 threw `"Invalid font asset (...): file not found"` both immediately and 600 ms after creation. WoW refuses paths absent from its AddOns manifest. |
| **Mid-session newly created `.ttf` AFTER `/reload` (same `Wow.exe` PID)** | **OBSERVED WORKING ONCE (Run 2!)** | Run 2 ([`results-run2/host-events.jsonl:2-30`](../../probe-lab/results-run2/host-events.jsonl), [`results-run2/SavedVariables-latest.lua:665-740, 1067-1124`](../../probe-lab/results-run2/SavedVariables-latest.lua#L665-L740)) | Same `Wow.exe` PID `29004` (never restarted): after `/reload`, `created_after.ttf` stopped throwing `"file not found"` (`fontsImmediate` returned `false` async kick) and loaded cleanly 600 ms later (`identity = "A"`, `sig8 = {0..7}`). **Does NOT enable zero-reload**, *but* suggests `/reload` rescans the manifest for *new* filenames (needs Probe P3 to verify for bulk new-generation folders). |
| **`.tga` / `.blp` textures (`Texture:SetTexture`)** | **VERIFIED RULED OUT** | Run 2 ([`results-run2/SavedVariables-latest.lua:362-381, 2186-2205`](../../probe-lab/results-run2/SavedVariables-latest.lua#L2186-L2205)); ADR-0001 | `t_empty.tga` (`0 B → 37×53` valid TGA) returned `1×1` fallback placeholder (never live-loaded); `t_valid.tga` (`19×29 → 41×67`) remained positive-cached at `19×29`. Even if reloadable, Lua cannot read pixel RGB values (only `GetWidth`/`GetHeight`, ~24 bits/file). |
| **`.wav` / `.ogg` / `.mp3` audio (`PlaySoundFile`, `C_Sound.IsPlaying`)** | **VERIFIED RULED OUT** | Runs 1, 2, 3 ([`results/SavedVariables-latest.lua`](../../probe-lab/results/SavedVariables-latest.lua)); ADR-0002 | Positive-cached for process lifetime (`mut_1_to_0.wav` truncated to `0 B` still returned `playing50ms = true`); cannot cycle `0→1→0→1`; false positive on 0-byte `mut_0_to_1.wav` in Run 3 Phase 1; completely fails when muted (`Sound_EnableAllSound=0`, `willPlay=false`) or under audio Error 13 (Run 2); at most 1 bit/file (`49,024×` less dense than `.ttf`). `.ogg`/`.mp3` share the same FMOD loader/cache and mute/Error-13 failure modes. |
| **`LoadAddOn` / `C_AddOns.LoadAddOn` (LoD Lua)** | **VERIFIED RULED OUT FOR ZERO-RELOAD** | Runs 2–3 (`ProbeSlotJ`, `ProbeSlotC`); ADR-0001/0003 | One-shot per addon folder (`ALREADY_LOADED` on second call; no `UnloadAddOn()` API). Requires a top-level `AddOns/` folder + `.toc` + `.lua` per slot; scaling to thousands of folders would ruin the AddOns list UI and TOC load time. (`/reload` does re-read `.lua` files from disk, unlike `.ttf` positive cache, but requires `/reload`.) |
| **NTFS junctions / symlinks / hardlinks** | **VERIFIED NO CACHE BYPASS** | Runs 2–3 (`j_mut_0_to_1.ttf`, `j_valid.ttf`); ADR-0003 | WoW caches loaded `.ttf`s by virtual path string, not OS inode; retargeting a junction behind an already-loaded path never triggers a second `CreateFileW`. (Junctions *do* work for pre-created uncached stubs, as Run 3 verified, but offer no slot-recycling advantage.) |
| **`C_VoiceChat.GetOutputDevices()`** | **VERIFIED ABSENT (`nil`)** | Run 3 API dump ([`results/SavedVariables-latest.lua`](../../probe-lab/results/SavedVariables-latest.lua), `env.apis`) | Function is `nil` in WoW Forever `1.60.1`. |
| **`C_Clipboard` / `CopyToClipboard`** | **VERIFIED UNUSABLE FOR DOWNLINK** | Run 1 API dump ([`results-run1/SavedVariables-latest.lua:613, 621`](../../probe-lab/results-run1/SavedVariables-latest.lua#L613-L621)); ADR-0005 | `C_Clipboard` is `nil`; `CopyToClipboard` is write-only (and triggers `ADDON_ACTION_FORBIDDEN` for third-party addons). No `GetClipboard()` API exists in WoW Lua. |
| **CVars / `Config.wtf` / `SavedVariables` / `ConsoleExec`** | **ARCHITECTURALLY RULED OUT** | WoW Lua 5.1 sandbox & [`Probe.lua`](../../addon/ForeverAICompanion/Probe.lua) | WoW loads `Config.wtf`, `config-cache.wtf`, `macros-cache.txt`, and `SavedVariables/*.lua` only at startup / login / `/reload` and overwrites them on logout. No Lua API re-reads them from disk mid-session; `io` / `loadfile` / `dofile` are stripped from the sandbox. |
| **`C_GamePad.GetDeviceRawState` / synthetic input (`SendInput`)** | **RULED OUT BY SECURITY / TOS** | Run 1 API dump ([`results-run1/SavedVariables-latest.lua:612`](../../probe-lab/results-run1/SavedVariables-latest.lua#L612)) | Function exists in `1.60.1`, but streaming data into it requires installing an elevated kernel virtual HID/gamepad driver (e.g., ViGEmBus) and synthesizing fake inputs into `Wow.exe`—violates zero-driver/zero-injection invariants and raises severe Blizzard Warden/ToS anti-cheat risk. |
| **`RestartGx()` / `/console gxRestart`** | **UNVIABLE FOR LIVE UX** | WoW Client Graphics API | Restarts the entire graphics device (1–3 s black screen freeze, unacceptable mid-combat) and typically recreates GPU glyph atlases without flushing parsed TrueType file handles. |
| **External transparent OS overlay** | **OUT OF SCOPE (NOT A DOWNLINK)** | Architectural constraint | Does not deliver data into the addon (`Chats.lua`, `SavedVariables`, clickable `|Hitem:` links, in-game chat history) and breaks fullscreen/focus ergonomics. |

### 2.2 Untested Hypotheses Requiring Live `Wow.exe` Probe Verification

The following mechanisms are **not yet empirically falsified** in `probe-lab/` and are separated cleanly from verified facts:

1. **Font-cache LRU eviction ceiling (Low–Medium probability, High impact if true):**
   - Run 2 proved `pos_cache_1.ttf` remained cached across `/reload`, but only ~6 distinct `.ttf` files were loaded during that session.
   - *Hypothesis:* If WoW's internal `CGxFont` / FreeType face cache has a finite LRU cap (e.g., 64, 128, or 256 faces), loading `K+1` distinct `.ttf` files could evict Slot 1 and allow ring-buffer recycling.
   - *Prior expectation:* Unlikely (WoW typically caches addon fonts in an unbounded path-keyed map for process lifetime), **but** testing 500–2,000 loaded `.ttf`s simultaneously measures native RAM growth (which we need to know anyway!). → **Probe P2**.
2. **Path-string alias cache-key mismatch (Very low probability, Huge impact if true):**
   - *Hypothesis:* If WoW's font cache keys on raw path string while its VFS resolves non-canonical variants (e.g. `slots\0001.ttf`, `slots/0001.ttf`, `slots\.\0001.ttf`, `SLOTS\0001.TTF`, `slots\\0001.ttf`) to the same on-disk file, one stub could be read multiple times.
   - *Prior expectation:* Almost certainly false—Blizzard's `BlizzFile` VFS canonicalizes slashes and case before both manifest lookup and cache lookup. Still a trivial 5-minute falsification test. → **Probe P4**.
3. **Bulk `/reload`-based new-generation Slot Pool recovery (High probability based on Run 2, Medium impact):**
   - *Hypothesis:* Because Run 2 proved a single newly created `created_after.ttf` loaded cleanly after `/reload` (same `Wow.exe` PID `29004`), creating a fresh generation subfolder `slots/g2/0001..N.ttf` right before `/reload` could let an exhausted player recover with a quick `/reload` instead of quitting and relaunching WoW.
   - *Limitation:* Still requires `/reload` (not zero-reload), so it is an emergency exhaustion fallback rather than a streaming mechanism. → **Probe P3**.
4. **`CreateFont` (`Font` object) negative-cache behavior & cross-path `FontString` reuse (Low–Medium impact):**
   - Run 4 only tested reusing a `FontString` against the *same* 0-byte `.ttf` path. It is untested whether (a) a `Font` object (`CreateFont`) shares per-instance negative caching, or (b) a `FontString` that failed on `0001.ttf` can load `0002.ttf` (low practical payoff, since most polls wait on the same next slot). → **Probe P4**.
5. **`C_VoiceChat.GetTtsVoices()` dynamic registry re-enumeration (Very low probability):**
   - Present in `1.60.1`, but SAPI voice enumeration is cached by WoW at startup (which is why newly registered **Voice Uplink** requires restarting WoW). Even if re-queried dynamically, mutating Windows registry voice tokens per chunk would be fragile and require UAC for `HKLM`. Not worth prioritizing.

---

## 3. Slot Budget & Coalescing Math

### 3.1 Exact Formulas & Assumptions (from `Live.lua` and `beacon.js`)

- **Usable Slots:** `POOL_SIZE - 1` (final Slot `POOL_SIZE` is reserved for the fail-closed `CONTROL(status, state: "restart")` notice per [`companion/src/downlink.js:188-210`](../../companion/src/downlink.js#L188-L210)).
- **Startup + idle keepalive Slots:**
  - Startup: `1` Slot (`CONTROL(status, state: "ready")`) + `1` `Sentinel Font` (static, 0 Slots, `1` `FontString`) + startup burst drain (`3` `FontString`s).
  - Idle keepalive ([`companion/src/beacon.js:12`](../../companion/src/beacon.js#L12)): `1` Slot every `5 min` (`12` Slots/hr), reset on every frame write (`onFrameWritten()`). Tables below use the **conservative worst-case `12 × hours + 1`** (`49` Slots in 4h; `145` Slots in 12h; `289` Slots in 24h), which holds even when questions arrive in tight bursts separated by hours of idle play.
- **Per-turn `FontString` model** (from [`addon/ForeverAICompanion/Live.lua:26-32, 337-376`](../../addon/ForeverAICompanion/Live.lua#L26-L32)):
  - Average turn: `0.5 s` Uplink→ACK latency (`AWAITING_ACK` @ `0.25 s` → `2` polls + `2` empty burst tail = **`4` FS**) + `15 s` AI inference/generation (`AWAITING_REPLY` @ `0.5 s` → `30` polls + `2` empty burst tail = **`32` FS**) = **`36` FS/turn baseline** (a `30 s` reasoning/search turn takes `66` FS baseline).
  - **Crucial interaction with progressive updates:** Because `AWAITING_REPLY` is *already* polling every `0.5 s`, each emitted progressive frame converts an already-scheduled empty poll into a filled read (`0` extra steady polls) and triggers `BURST_DRAIN` (`0 ms` + `0.1 s` = **`+2` extra `FontString`s per isolated progressive frame**).
  - **Window-open idle polling (`WINDOW_OPEN_IDLE` @ `3.0 s`):** `1,200` FS/hr while the `/ai` window is open, **`0` FS/hr** while closed (`BACKGROUND_IDLE`). Tables assume a realistic **15% window-open duty cycle** (`180` FS/hr → `720` FS in 4h, `2,160` FS in 12h). If left open 100% of the time, add `+4,080` FS (4h) or `+12,240` FS (12h) to every row equally.

### 3.2 Update Profiles Modeled

1. **Baseline (`2` Slots/turn):** `CONTROL(ack)` + single-chunk `REPLY` (`+0` extra Slots/turn).
2. **Phase-only progressive updates (`4–5` Slots/turn; `+2–3` extra):** `CONTROL(ack)` (can fold `context_loaded` into `ack` to stay at `3–4`!) + `thinking` / `web_search` / `writing` milestone frames + final `REPLY`.
3. **Coalesced `1.5–2.0 s` thinking + partial reply updates (`6–10` Slots/turn; `+4–8` extra):** Milestones plus coalesced thinking snippets / partial reply previews every `1.5–2.0 s` (with optional backoff `1.5 s → 2 s → 3 s` on long 30 s reasoning turns to cap around `8–10` Slots/turn).
4. **Fine-grained `0.5 s` streaming (`17–32` Slots/turn; `+15–30` extra):** Near-token-rate updates every `0.5 s` over an `8–15 s` generation window (30 s turns would burn up to `62` Slots/turn!).

### 3.3 Session Burn Matrix (4-Hour & 12-Hour Play Sessions, plus Stress Cases)

| Session (Worst-Case Keepalives) | Update Profile | Total Slots Used | `FontString`s (15% window open, 15 s avg turn) | % of `2,000` Pool (1,999 usable) | % of `10,000` Pool (9,999 usable) | % of `20,000` Pool (19,999 usable) |
|---|---|---:|---:|---:|---:|---:|
| **4h / 15 Q** (`49` idle+start) | Baseline (`2`/turn) | `79` | `1,264` | 4.0% | 0.8% | 0.4% |
| | Phase-only (`4–5`/turn) | `109–124` | `1,324–1,354` | 6.2% | 1.2% | 0.6% |
| | **Coalesced `1.5–2 s` (`6–10`/turn)** | **`139–199`** | **`1,384–1,504`** | **10.0%** | **2.0%** | **1.0%** |
| | Fine `0.5 s` (`17–32`/turn) | `304–529` | `1,714–2,164` | 26.5% | 5.3% | 2.6% |
| **4h / 30 Q** (`49` idle+start) | Baseline (`2`/turn) | `109` | `1,804` | 5.5% | 1.1% | 0.5% |
| | Phase-only (`4–5`/turn) | `169–199` | `1,924–1,984` | 10.0% | 2.0% | 1.0% |
| | **Coalesced `1.5–2 s` (`6–10`/turn)** | **`229–349`** | **`2,044–2,284`** | **17.5%** | **3.5%** | **1.7%** |
| | Fine `0.5 s` (`17–32`/turn) | `559–1,009` | `2,704–3,604` | 50.5% | 10.1% | 5.0% |
| **4h / 60 Q** (`49` idle+start) | Baseline (`2`/turn) | `169` | `2,884` | 8.5% | 1.7% | 0.8% |
| | Phase-only (`4–5`/turn) | `289–349` | `3,124–3,244` | 17.5% | 3.5% | 1.7% |
| | **Coalesced `1.5–2 s` (`6–10`/turn)** | **`409–649`** | **`3,364–3,844`** | **32.5%** | **6.5%** | **3.2%** |
| | Fine `0.5 s` (`17–32`/turn) | `1,069–1,969` | `4,684–6,484` | **98.5% (RISK)** | 19.7% | 9.8% |
| **12h / 15 Q** (`145` idle+start) | Baseline (`2`/turn) | `175` | `2,704` | 8.8% | 1.8% | 0.9% |
| | Phase-only (`4–5`/turn) | `205–220` | `2,764–2,794` | 11.0% | 2.2% | 1.1% |
| | **Coalesced `1.5–2 s` (`6–10`/turn)** | **`235–295`** | **`2,824–2,944`** | **14.8%** | **3.0%** | **1.5%** |
| | Fine `0.5 s` (`17–32`/turn) | `400–625` | `3,154–3,604` | 31.3% | 6.3% | 3.1% |
| **12h / 30 Q** (`145` idle+start) | Baseline (`2`/turn) | `205` | `3,244` | 10.3% | 2.1% | 1.0% |
| | Phase-only (`4–5`/turn) | `265–295` | `3,364–3,424` | 14.8% | 3.0% | 1.5% |
| | **Coalesced `1.5–2 s` (`6–10`/turn)** | **`325–445`** | **`3,484–3,724`** | **22.3%** | **4.5%** | **2.2%** |
| | Fine `0.5 s` (`17–32`/turn) | `655–1,105` | `4,144–5,044` | 55.3% | 11.1% | 5.5% |
| **12h / 60 Q** (`145` idle+start) | Baseline (`2`/turn) | `265` | `4,324` | 13.3% | 2.7% | 1.3% |
| | Phase-only (`4–5`/turn) | `385–445` | `4,564–4,684` | 22.3% | 4.5% | 2.2% |
| | **Coalesced `1.5–2 s` (`6–10`/turn)** | **`505–745`** | **`4,804–5,284`** | **37.3%** | **7.5%** | **3.7%** |
| | Fine `0.5 s` (`17–32`/turn) | `1,165–2,065` | `6,124–7,924` | **103.3% (EXHAUSTED)** | 20.7% | 10.3% |
| **12h / 120 Q** *(heavy)* | Baseline (`2`/turn) | `385` | `6,484` | 19.3% | 3.9% | 1.9% |
| | Phase-only (`4–5`/turn) | `625–745` | `6,964–7,204` | 37.3% | 7.5% | 3.7% |
| | **Coalesced `1.5–2 s` (`6–10`/turn)** | **`865–1,345`** | **`7,444–8,404`** | **67.3%** | **13.5%** | **6.7%** |
| | Fine `0.5 s` (`17–32`/turn) | `2,185–3,985` | `10,084–13,684` | **199.3% (EXHAUSTED)** | 39.9% | 19.9% |
| **24h / 120 Q** *(multi-day)* | Coalesced `1.5–2 s` (`6–10`/turn) | `1,009–1,489` | `9,604–10,564` | **74.5%** | **14.9%** | **7.4%** |
| | Fine `0.5 s` (`17–32`/turn) | `2,329–4,129` | `12,244–15,844` | **206.6% (EXHAUSTED)** | 41.3% | 20.6% |

### 3.4 Maximum Turns Before Exhaustion (12-Hour Session, 145 Worst-Case Keepalive/Startup Slots)

| `POOL_SIZE` (Usable After Keepalives) | Baseline (`2`/turn) | Phase-Only (`4–5`/turn) | Coalesced `1.5–2 s` (`6–10`/turn) | Fine `0.5 s` (`17–32`/turn) |
|---|---:|---:|---:|---:|
| **`2,000`** (`1,854` avail) | `927` turns | `370–463` turns | `185–309` turns | `57–109` turns |
| **`5,000`** (`4,854` avail) | `2,427` turns | `970–1,213` turns | `485–809` turns | `151–285` turns |
| **`10,000`** (`9,854` avail) | `4,927` turns | `1,970–2,463` turns | **`985–1,642` turns** | `307–579` turns |
| **`20,000`** (`19,854` avail) | `9,927` turns | `3,970–4,963` turns | `1,985–3,309` turns | `620–1,167` turns |

### 3.5 Additional Budget Optimizations (Zero Architectural Risk)

1. **Fold `context_loaded` into `CONTROL(ack)`:** Saves `1` Slot/turn for free (e.g., `ack` carries `{ kind: "ack", id, contextSections: [...], cached: [...] }`).
2. **Adaptive budget-aware coalescing in `downlink.js` / `watcher.js`:** Track `remaining = poolSize - state.nextSlot`:
   - `remaining > 30%`: full coalesced `1.5–2.0 s` updates (thinking + web search + partial reply).
   - `10% < remaining <= 30%`: automatically step down to phase-only milestones (`+2` Slots/turn).
   - `remaining <= 10%`: final-reply-only (`2` Slots/turn, `ack` + `REPLY`).
   This guarantees progressive updates **can never cause premature exhaustion**, even on multi-day AFK clients.
3. **Skip `BURST_DRAIN` 2nd empty poll on isolated `CONTROL` frames:** In [`Live.lua:343, 365-372`](../../addon/ForeverAICompanion/Live.lua#L343), every `CONTROL(progress)` triggers `EnterBurstDrain(true)` → `2` empty follow-up `FontString`s. Exiting burst drain after `1` empty poll when the last frame had `fin == true` (or `type == TYPE_CONTROL`) halves progressive-update `FontString` overhead while keeping `0 ms` + `0.1 s` fast-draining intact for multi-chunk `REPLY` (`fin == false`).
4. **Idle window-open backoff (optional):** If `WINDOW_OPEN_IDLE` backs off from `3.0 s` to `10.0 s` after 60 s of no user/frame activity, a player who leaves `/ai` open all day drops from `1,200` FS/hr to `360` FS/hr—a larger `FontString` win than any streaming throttle.

---

## 4. ADR Impact & Live-`Wow.exe` Probe Shortlist

### 4.1 Impact on Existing ADRs

- **ADR-0001 (`0001-ttf-metric-font-downlink.md`): No change required.** Metric Fonts remain the only viable zero-reload, zero-DLL Downlink channel. `DownlinkCodec.lua:283` already safely ignores unknown `CONTROL` kinds, so progressive updates can ride on `TYPE_CONTROL` (`kind = "progress"`) or streaming `REPLY` chunks (`fin = false`) with zero wire-format changes.
- **ADR-0002 (`0002-pure-ttf-downlink-signaling.md`): Keep intact; add minor consequence addendum when progressive updates ship.** Its core signaling design (fresh-`FontString`, 5-state poller, unified stream, 5-min activity-reset keepalive) directly enables low-overhead progressive updates. Only the consequence budgeting `"2 slots/turn"` needs updating to reflect coalesced progressive updates (`6–10` Slots/turn, adaptive backoff).
- **ADR-0003 (`0003-downlink-slot-pool-and-isolation.md`): Extend for `next` (via fork addendum or ADR-0007) after Probe P1/P2:**
  - Keep single-folder `slots/`, single-stack cutover, non-destructive Lua updates, fail-closed reserve final Slot, and between-session truncation.
  - **Change 1 (`next` only):** Raise `POOL_SIZE` from `2,000` → **`10,000`** (flat or `10×1000` nested pending Probe P1), keeping `2,000` when extracting upstream PRs for CurseForge zip ergonomics.
  - **Change 2:** Optimize `ensurePool()` and `resetPool()` in `companion/src/downlink.js` to `readdirSync` + cursor-bounded truncation (`~39 ms` vs. `616 ms`).
  - **Change 3 (pending Probe P3):** Qualify ADR-0003's claim that exhaustion *strictly* requires restarting WoW if Probe P3 confirms `/reload` can discover a fresh mid-session `slots/g2/` folder.

### 4.2 Concrete Live-`Wow.exe` Probe Shortlist (`wayfinder:task` Candidates)

| Priority | Probe ID & Name | What It Verifies | Pass Criteria / Decision Unlocked |
|---|---|---|---|
| **P1 (High — gates `10,000` pool)** | **Startup & `/reload` Manifest Scan at 10k / 20k Stubs** | Measure `Wow.exe` `1.60.1` cold launch wall time, `/reload` wall time, and Slot `#10000` / `#20000` loadability across `2,000` baseline, `10,000` flat, `10,000` (`10×1000` nested), and `20,000` (`20×1000` nested). | Cold launch & `/reload` delta `< 250 ms` and final slot decodes cleanly → unlocks raising `POOL_SIZE` to `10,000` (or `20,000`) on `next`. |
| **P2 (Medium — validates marathon RAM)** | **Native `Wow.exe` RAM & Font-Cache LRU Probe** | Load `500` and `2,000` distinct compact `.ttf`s (`~8.5 KB` each) + create `10,000` hidden vs. shown `FontString`s. Record `Wow.exe` Private Working Set (`Get-Process Wow`) and Lua `collectgarbage("count")`. Also overwrite Slot 1 after loading `500` / `2,000` other `.ttf`s and re-read it to test for LRU cache eviction. | Confirms native RAM stays acceptable (e.g., `< 150 MB` at 2,000 loaded `.ttf`s), validates `fs:Hide(); fs:ClearAllPoints()` benefit, and definitively settles whether WoW's font cache ever LRU-evicts. |
| **P3 (Low–Medium — emergency recovery)** | **Post-`/reload` New-Generation Folder Discovery** | Follow up on Run 2's `created_after.ttf` finding: while `Wow.exe` runs, create `slots/g2/0001..0100.ttf` (0-byte stubs), run `/reload`, write a valid Metric Font to `slots/g2/0001.ttf`, and verify decode without restarting `Wow.exe`. | If `100%` reliable, unlocks an optional `/reload`-only emergency overflow generation (replacing full WoW restart on rare exhaustion). |
| **P4 (Low / 5-min falsification)** | **Path-Normalization Cache Alias & `CreateFont` Probe** | After loading `slots\0001.ttf` (identity `A`) and overwriting with `B`, try `slots/0001.ttf`, `SLOTS\0001.TTF`, `slots\.\0001.ttf`, `slots\\0001.ttf`. Also test `CreateFont()` negative-cache behavior on a 0-byte stub. | Expected to fail (confirming canonicalized path cache), permanently closing the path-alias question in 5 minutes. |
