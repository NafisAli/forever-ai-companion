# Rune Halo wire contract (Track 8, #43)

This contract binds the addon renderer (`transport/Uplink.lua`), the capture helper (`ForeverAICompanionCapture.cpp`) and the companion decoder (`src/uplink/rune-halo.js`, `grid.js`, `retransmit.js`, `watcher.js`). ADR-0015 and ADR-0017 explain why. This file pins the exact numbers, which come from the live-verified prototype (`origin/prototype/visual-uplink@1ba22bb`, #20). The one deliberate change from the prototype is that the Beat header is 6 bytes wide.

`vectors.json` and `*.tga.gz` in this folder are the golden vectors. All of them were rendered by the prototype's own Lua renderer under fengari, using the `selftest-lua.mjs` harness: 1920×1080 at UI scale 0.711, `BACKGROUND` glow, `BORDER` outlines and `OVERLAY` cells, composited over bright snow (212,220,228). Each capture was cropped to the halo plus a 40 px margin. All of them decode through the prototype JS decoder and the production `parseFrame`.

To regenerate them, byte-identically, run from the repo root:

```
git worktree add .scratch/wt-visual-uplink origin/prototype/visual-uplink
node companion/test/fixtures/rune-halo/generator/make-gen.mjs
node companion/test/fixtures/rune-halo/generator/gen.mjs companion/test/fixtures/rune-halo
```

The first command emits `generator/gen.mjs`. Don't commit it.

`vectors.json` holds, for each case:

- `text`: the request JSON.
- `singleFrameHex`.
- Each Beat's `phase`, `seed`, `frameHex` (the bytes painted for that Beat), `header` (multi-Beat only), `tga` file, `origin` (the Capstone's top-left pixel inside the crop) and `size`.
- `cells`: every painted cell as `x,y,v` relative to the Capstone origin, with `v` = swatch index, `W` or `D`. This is omitted for `turn1`.

## 1. Framing

1. The request JSON becomes one **single frame** through `Uplink.Frame(payload)`. That frame is FAIN v2 (LZW) when that is smaller, else FAIN v1, exactly as today.
2. **One Beat** applies when `capacityBytes(beat 0) >= #single`. The Beat's frame is then the single frame itself, with **no** Beat header. Cancels and most tips take this path.
3. **A multi-Beat burst** is used otherwise. The single frame is cut into chunks, and chunk `j` holds `capacityBytes(j) - 12 - 6` bytes. Beat `j` carries the forced-v1 FAIN frame of:
   ```
   0x1E | tag | burstId hi | burstId lo | index j (u8, 0-based) | count (u8) | chunk_j
   ```
   - `tag` is `0x62` (`'b'`) for any burst the addon casts in the **background** (**Field Notes**, **Ambient Sync**, the quiet `hello`) and `0x42` (`'B'`) for every other one. All Beats of a burst carry the same tag, and a retransmitted Beat keeps its own. Any other tag is a malformed header: the companion ignores it and never reads it as a request.
   - `BEAT_HEADER = 6`. The FAIN v1 overhead is 12 bytes: `FAIN`, the version byte, a 3-byte length and a 4-byte Adler-32.
   - `count <= 255`.
   - To reassemble, concatenate the chunks in index order. The result is byte-identical to the single frame, whose own Adler-32 guards the whole message.
   - A payload whose first byte is `0x1E` is always a Beat, because JSON can't start with `0x1E`.
4. **`burstId`** is a u16 in `1..65535`.
   - Seed it randomly once per login or `/reload` (`math.random(1, 65535)`).
   - Every Uplink cast takes the next value, wrapping from 65535 to 1. Only multi-Beat casts put it on the wire.
   - A retransmit or blind replay reuses the burst's own `burstId`, `req.id` and Beat frames. Nothing is re-encoded.
5. The golden vectors use `burstId = 0xA5C3`.

## 2. Geometry (cells; one cell = `cellPx` physical pixels)

- **Layout `h`:** `N=16`, `step=10` (Twin Halo), `R=44`, `cx=5`, `cy=4`, `keystone="capstone"`, `glyphSet="titan"` (set index 1).
- **Per-Beat motion:** Beat `j` uses `phase = (2 + 3j) % 64` and `seed = (11 + 7j) % 64`. Beat 0 is phase 2, seed 11. A retransmitted Beat keeps its own `j`.
- **Rings:**
  - `nIn = max(4, floor(2N/5)) = 6` inner glyphs at `rIn = max(16, floor(R*53/100)) = 23`. They rotate the opposite way: `phIn = (64 - phase % 64) % 64`.
  - `nOut = 10` outer glyphs at `R = 44`.
  - Angle table: `COS64[a] = round(1024*cos(2πa/64))`, and `SIN64` likewise.
  - Slot `i`'s glyph is `(seed + 5i) % 12`.
  - Glyph top-left is `cx + round(r*COS64[a]/1024) - 7`, `cy + round(r*SIN64[a]/1024) - 7`. The inner slots come first, then the outer ones.
  - The exact rounding is `floor(x/1024 + 0.5)`. Port `Glyphs.Slots` (step 10 branch) / `runeSlots` verbatim.
- **Glyphs:** the 12 Titan-forged `14×14` bitmaps (`RUNE_G = 14`), copied verbatim from the prototype's `Glyphs.lua` `TITAN_RAW` / `uplink-proto.js` `TITAN_GLYPHS`. Stroke cells are read in raster order.
- **Claimed set:**
  - The Capstone reserves cells `c ∈ [-1, 11]`, `r ∈ [-1, 8]`.
  - A glyph cell that is already claimed is dropped. For this layout that never happens, as the next point shows.
- **Proven invariant (test this):** across all 64 phases × 64 seeds:
  - 0 clipped stroke cells.
  - Stroke cells of different glyphs sit at Chebyshev distance `>= 3`, so 1-cell outlines never overlap.
  - Stroke cells sit at Chebyshev distance `>= 6` from the Capstone block `[0,10]×[0,7]`.
- **Bounds:** at phase 2 / seed 11, cells `x ∈ [-45, 55)` and `y ∈ [-47, 55)`, giving about 200×204 px at `cellPx = 2`.
- **`cellPx`:** 2 by default, 3 when the physical screen height is `>= 2160` (4K).
  - Origins and sizes are integer physical pixels. Convert to UI units with `1 / UIParent:GetEffectiveScale()` on the physical-pixel grid (prototype `Renderer:DrawBeat`).
- **Capacity:** 2 bits per cell (4 colours), about 354–366 bytes per Beat. With 6+12 bytes of overhead, a chunk holds about 336–348 bytes.

### Capstone (11×8, origin = top-left of the ruler's first white cell)

| Cells | Content |
|---|---|
| Row 0, `c = 0..10` | Ruler: `W` on even `c`, `D` on odd `c` |
| `(0,1)` | `D` |
| `(0,2)` | `W` |
| Row 1, `c = 1..8` | Calibration swatches `(c-1) % 4` → `0,1,2,3,0,1,2,3` |
| `(9,1) = 2`, `(10,1) = 3`, `(10,2) = 1` | **Capstone signature**: the decoder identifies the keystone mode from these |
| `CAPSTONE_HDR`, 26 cells (below) | Header, 26 base-4 digits |

`CAPSTONE_HDR` coordinates:

```
(1,2) (9,2) (0,3) (1,3) (5,3) (9,3) (10,3) (0,4) (1,4) (4,4) (5,4) (6,4) (9,4) (10,4)
(0,5) (1,5) (5,5) (9,5) (10,5) (1,6) (2,6) (8,6) (9,6) (2,7) (5,7) (8,7)
```

The 26 header digits, in order:

| Field | Digits | Encoding |
|---|---|---|
| `bitsCode` | 1 | 1 = 2 bits |
| `glyphSet` | 1 | 1 = titan |
| `N` | 2 | 0 means 16 |
| `step` | 2 | |
| `phase` | 3 | |
| `seed` | 3 | |
| `R` | 4 | |
| `cx + 512` | 5 | |
| `cy + 512` | 5 | |

All digits are MSB-first base 4.

Cell colours:
- `W` = the palette's brightest swatch.
- `D` = `RUNE_DARK` `(8, 9, 11)`.
- Digits and swatches use palette swatch `v`.

The decoder quantizes each cell to the nearest of the 4 calibration swatches read at `(1..4, 1)`.

### Symbol packing

- Frame bits are read MSB-first, 2 bits per stroke cell, glyph by glyph in slot order, then in each glyph's raster order.
- Cells past the end of the frame get **filler** symbols. The decoder ignores them, and their values are **not** part of the contract.
  - The prototype uses an LCG: `rnd = (rnd*1103515245 + 12345) % 2^31`, symbol `floor(rnd/65536) % 4`, seeded with `fillSeed = j + 3`.
  - WoW's Lua 5.1 does that multiplication in doubles, while fengari uses exact integers, so the two differ.
  - The goldens were made under fengari. Tests compare key cells and the data-bearing stroke cells (the first `ceil(8 * #frame / 2)` stroke cells in slot order) and may skip filler cells.

### Palettes (exact RGB)

Each **Persona** has its own 8-colour palette (ADR-0023), listed in `src/uplink/rune-halo.js` and `transport/RuneHalo.lua`. The active persona picks it, and a missing or unknown one falls back to `cyan`. The 4c format on this page uses slots `0..3` only.

The golden vectors were painted with two older palettes, kept in `golden-palettes.json` for the tests:

| Palette | Swatches 0..3 | Glow |
|---|---|---|
| `fizzi4` | `(20,191,204)` `(64,215,255)` `(128,207,255)` `(217,234,255)` | `(95,214,245)` |
| `rizzik4` | `(204,36,20)` `(255,105,64)` `(255,176,128)` `(255,238,217)` | `(255,96,52)` |

## 3. Rendering: the Opaque Core Gate

- **Frame:**
  - Its own frame parented to `UIParent`, so Alt+Z hides it.
  - `TOOLTIP` strata, `FrameLevel >= 9000`, `EnableMouse(false)`.
  - Default centre at normalized `(0.50, 0.24)` from the top-left.
- **Layers, bottom to top:**
  - `BACKGROUND`: feathered `glow.tga` (64×64 Gaussian) and the dual counter-rotating motes.
  - `BORDER`: dark engraved 3×3-cell outlines under every read cell.
  - `OVERLAY`: read cells, at **alpha 1.0** on exact integer physical pixels, but **only during `hold`**.
  - During `pre`, `gap` and `post` no read cell is visible. Ornaments may animate.
- **Envelope (seconds):**

  | `pre` | `hold` | `gap` | `post` |
  |---|---|---|---|
  | 0.14 | 0.20, and at least 4 rendered frames | 0.05 | 0.20 |

  - A burst is `pre`, then `(hold, gap)` × count without the final gap, then `post`.
  - That is about 0.54 s for 1 Beat, 0.79 s for 2, and 0.25 s more per extra Beat.

## 4. Capture helper (Windows, `ForeverAICompanionCapture.cpp`)

- **Viewport:** full viewport via WGC, falling back to `PrintWindow`, as today.
- **Locator:**
  - Check the cached ROI first: 80×80 px, starting 24 px left of and above the last Capstone origin. That reaches the Capstone's last signature cell at every size, up to 4 px per cell.
  - Then a `stride = 2` full-viewport scan.
  - Swatch distinctness test: `dist >= white/6` (relaxed `GrayRgb`, so coloured swatches pass).
  - A ruler counts only with the Capstone signature `(9,1) = 2`, `(10,1) = 3`, `(10,2) = 1`. Anything else is skipped and the scan goes on. The JS `locate` follows the same rule.
- **Legacy Obsidian top-edge strip:** must still be detected and emitted exactly as today (top 160 px crop).
- **Crop:** for a Capstone at `(ox, oy)` with cell `s`, emit `x ∈ [ox - 90s, ox + 100s)` and `y ∈ [oy - 80s, oy + 88s)`, clamped to the frame. That is 380×336 px at `s = 2` and 760×672 px at `s = 4`. It holds the largest **Uplink Style**: `160 × 140` cells centred on the Capstone, `x ∈ [-75, 85)` and `y ∈ [-66, 74)`.
- **Stdout:** unchanged `READY` / `FRAME` stdout framing.
- **`StripTracker`:**
  - Signature: FNV-1a 32-bit over the header digits that identify a Beat, each quantized to the nearest calibration swatch `(1..4, 1)` as 0..3 and hashed as one byte, combined with `hasMarker`. The digit at `(9,2)` decides which cells:
    - `3` (the new **Uplink Style** header): only the nine row-2 cells `(1..9, 2)`, left to right. What the style draws around rows 0..2 doesn't count.
    - Anything else (the **Rune Halo** header above has `1` there): the 26 `CAPSTONE_HDR` cells, in header order.
  - The header carries `phase` and `seed`, so the signature changes on every Beat.
  - Unpainted cells inside the 11×8 block show the socket or glow and are **not** hashed, because they can animate.
  - When the marker is present and the signature differs from the last emitted one, it's a new strip: `seq++`, `tries = 0`.
  - Existing rules stay: at most 3 tries per `seq`, at least 40 ms between retries, and marker loss resets visibility.

## 5. Selective retransmit (ADR-0017)

### CONTROL frames (companion → addon, over the Downlink)

```json
{ "kind": "retransmit", "burstId": 42435, "round": 1, "missing": [1, 3] }
{ "kind": "failed", "burstId": 42435, "errCode": "unreadable", "failedAt": 1766160000, "message": "…" }
```

- `round` is 1 or 2.
- `missing` holds 0-based indices, ascending and unique.
- `failed` omits `burstId` when the companion never decoded a Beat header (legacy or 1-Beat unreadable). The addon then falls back to `failedAt` matching.

### Companion: `src/uplink/retransmit.js`

A pure state machine. Its clock and timers are injected.

- **Single active burst:**
  - A Beat with a different `burstId`, or any complete single frame (including Cancel), **silently discards** the active partial burst. Nothing is emitted for the discarded one.
- **Deadlines:** re-armed on every Beat that arrives.
  - The *expected* sequence is `0..count-1` on round 0, and the round's `missing` list on rounds 1 and 2.
  - When the last expected entry arrives and the burst is incomplete, **fire immediately** (0 ms).
  - Otherwise arm `max(750, remaining × 250 + 500)` ms. `remaining` is the number of expected entries after the received index.
- **After the companion sends round `r`:** arm `max(750, missing.length × 250 + 500) + 1000` ms. The +1000 ms covers the Downlink delivery to the addon plus `pre`, and is an internal choice.
  - If it expires with round < 2, send round `r + 1` with the current missing set.
  - If it expires after round 2, discard the burst and emit `failed` with its `burstId`.
- **Background bursts** (tag `0x62`) get the same rounds and the same `failed`, but the companion app reports no problem to the player, only a log line. The addon stops them partway on purpose, for example when combat starts, and can't say so: missing Beats are normal there and no question was lost. The same goes for a background burst that completes but is corrupt.
- **Cap:** 2 rounds per burst.
- **Unreadable deferral:**
  - A `GridUnreadableError` with `attempt >= 3` and **no active multi-Beat burst** schedules `failed` (no `burstId`) after **750 ms**.
  - Any valid Beat or complete frame arriving before then cancels it.
  - While a multi-Beat burst is active, unreadable frames are ignored, because the deadlines cover them.
- **Duplicates:** a burst that completes with an already processed or queued `req.id`, such as a blind replay, goes through the existing `req.id` dedup. It never starts a second turn.

### Addon: `Uplink.lua`, `Live.lua`, `Core.lua`

- **Retention:**
  - RAM-only retention of the **active** burst's encoded Beat frames.
  - Released on `ack`, terminal `failed`, Stop/Cancel, `/reload` or a superseding cast.
- **`retransmit` for the active `burstId`** with `round` greater than the last applied round:
  - Replays only the `missing` indices.
  - Uses the same envelope and the same per-Beat `phase` and `seed`.
  - Anything else is ignored.
- **`busy_sending` lock:**
  - A manual cast holds it until `ack`, Stop/Cancel or fail-fast.
  - A manual ask always preempts a held **background** burst: abort its playback and drop its retention.
- **Blind replay (manual bursts only):**
  - Applies when there is no `ack`, `retransmit` or `failed` within **3.0 s** after playback ends.
  - It also requires `Live:AppState() == "ready"`, a visible UI and Move Mode off.
  - Then: **one** full replay with the same `burstId`, `req.id` and frames.
  - **4.0 s** after that replay ends, fail fast with the ADR-0012 `unreadable` cue. Keep the `timedOut` late-`REPLY` healing.
- **Manual-retransmit abort:** if Alt+Z or Move Mode activates during a manual retransmit, abort with `unreadable`.
- **Polling:** `Live:OnSent()` schedules the first `AWAITING_ACK` poll at **0.10 s**, then every **0.25 s**.
- **`BURST_DRAIN` coalescing:**
  - Within one drain sweep, keep only the highest `round` of `retransmit` for the active `burstId`.
  - Drop it if an `ack`, `failed` or `REPLY` for that burst or its `req.id` drained in the same sweep.
- **`Core:ApplyControl("failed")`:**
  - When `burstId` is present, match only the entry with that `burstId`. No match means ignore it.
  - Otherwise use the legacy `failedAt` window.
- **Hooks for Track 9 (#44):**
  - `Uplink:IsBusy()`
  - `Uplink:ActiveBurst()` → `{ burstId, id, background }`
  - `Uplink:AbortBackground(reason)`, which fires the cast's `onAbort(reason)` and ends a background send still being prepared
  - `Uplink:CanSend(background)`, whether a send may start now
  - A pluggable quiet check, `Uplink:SetQuietCheck(fn)`. When it returns true, a background burst aborts on `retransmit` instead of replaying.

## 6. Mover and SavedVariables

- **DaylightUI loaded:**
  - `DaylightUI.API.For(ADDON).RegisterMover(frame, "uplink", "Companion Uplink Runes", defaults)`, plus `DaylightUI.API.On("UnlockChanged", …)`.
  - On unlock, show a hold preview. The preview (here and in the Blizzard fallback) is **not** a readable halo: its three Capstone signature cells `(9,1)`, `(10,1)`, `(10,2)` are painted `D`, so the capture helper and the decoder never take it for a Beat.
  - On lock, reset the mover scale to 1.0 (`SetMoverScale`) to protect integer snapping.
  - Never call `RegisterPlugin`.
- **Blizzard fallback:**
  - Reached from **Tinker… → Move Uplink Runes**, `/ai move-uplink` (toggle) and `/ai reset-uplink`.
  - A standalone drag handle stores normalized `moverX`, `moverY` (0..1, centre of the halo) in `ForeverAICompanion_DB`.
  - A fengari-tested migration drops non-numeric or out-of-range values, so the default (0.50, 0.24) applies.
