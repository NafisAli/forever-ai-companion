# Visual Uplink wire contract (Track 8, #43; Uplink Styles, #143)

This contract binds the addon renderer (`transport/Uplink.lua`), the capture helper (`ForeverAICompanionCapture.cpp`) and the companion decoder (`src/uplink/rune-halo.js`, `grid.js`, `retransmit.js`, `watcher.js`). ADR-0015, ADR-0017 and ADR-0023 explain why. This file pins the exact numbers.

A **Beat** is drawn in one **Uplink Style**. The **Rune Halo** (`titan_halo`) is the first one. Every style shares the framing (§1), the Capstone belt, the header and the symbol packing (§2). What belongs to the Rune Halo alone is in §2.4. The addon used to draw the Rune Halo with another header (§2.5): the companion still reads those frames, but nothing draws them any more.

There are two sets of golden vectors in this folder:

- **`style-vectors.json`** and `titan_halo-*.tga.gz`: the current format, at both colour depths. The addon's own Lua rendered them under fengari, using the test harness: 1920×1080 over bright snow (212,220,228), cropped to the style's bounds plus a 20 px margin. `node companion/test/fixtures/rune-halo/generator/gen-styles.mjs` writes them. They show what an installed addon draws, so don't regenerate them to get a test to pass: when the meaning of a style's cells changes, give it a new `rev` and add cases.
- **`vectors.json`** and the other `*.tga.gz`: the old format, described next. Decoding them must keep working. Their glyph positions and 4c symbols are also what the Rune Halo is still checked against.

The old vectors were rendered by the live-verified prototype's own Lua renderer (`origin/prototype/visual-uplink@1ba22bb`, #20), with the Beat header widened to 6 bytes, under fengari, using the `selftest-lua.mjs` harness: 1920×1080 at UI scale 0.711, `BACKGROUND` glow, `BORDER` outlines and `OVERLAY` cells, composited over bright snow (212,220,228). Each capture was cropped to the halo plus a 40 px margin. All of them decode through the prototype JS decoder and the production `parseFrame`.

To regenerate them, byte-identically, run from the repo root:

```
git worktree add .scratch/wt-visual-uplink origin/prototype/visual-uplink
node companion/test/fixtures/rune-halo/generator/make-gen.mjs
node companion/test/fixtures/rune-halo/generator/gen.mjs companion/test/fixtures/rune-halo
```

`make-gen.mjs` emits `generator/gen.mjs`. Don't commit it.

Both JSON files hold, for each case:

- `text`: the request JSON. `style-vectors.json` adds `style`, `rev`, `depth`, `palette` and `cellPx`.
- `singleFrameHex`.
- Each Beat's `phase`, `seed`, `frameHex` (the bytes painted for that Beat), `header` (old multi-Beat cases only), `tga` file, `origin` (the Capstone's top-left pixel inside the crop) and `size`.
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
   - A cast has one style and one colour depth, fixed before it is cut into Beats. A resent Beat is the same picture again, whatever the player changed since. `capacityBytes` depends on both.
   - To reassemble, concatenate the chunks in index order. The result is byte-identical to the single frame, whose own Adler-32 guards the whole message.
   - A payload whose first byte is `0x1E` is always a Beat, because JSON can't start with `0x1E`.
4. **`burstId`** is a u16 in `1..65535`.
   - Seed it randomly once per login or `/reload` (`math.random(1, 65535)`).
   - Every Uplink cast takes the next value, wrapping from 65535 to 1. Only multi-Beat casts put it on the wire.
   - A retransmit or blind replay reuses the burst's own `burstId`, `req.id` and Beat frames. Nothing is re-encoded.
5. The golden vectors use `burstId = 0xA5C3`.

## 2. What a Beat looks like (cells; one cell = `cellPx` physical pixels)

Cell `(0, 0)` is the first white cell of the ruler, the Capstone's origin.

### 2.1 Capstone

**The belt**, rows 0 to 2, is the same in every style:

| Cells | Content |
|---|---|
| Row 0, `c = 0..10` | Ruler: `W` on even `c`, `D` on odd `c` |
| `(0,1)` | `D` |
| `(0,2)` | `W` |
| Row 1, `c = 1..8` | Calibration swatches `(c-1) % depth` → `0,1,2,3,0,1,2,3` at 4c, `0..7` at 8c |
| `(9,1) = 2`, `(10,1) = 3`, `(10,2) = 1` | **Capstone signature**: the decoder identifies the keystone mode from these |
| Row 2, `c = 1..9` | Header digits `d0 d2 d3 d4 d6 d7 d8 d9 d1`: everything that tells one Beat from the next |

**The silhouette** is the style's own, above the belt (rows `< 0`) and below it (rows `> 2`), within columns `0..10`. Exactly 17 of its cells carry the other digits, `d5 d10 d11 d12 … d25`, top to bottom and left to right. The rest have a fixed swatch. `(0,-1)` always stays dark, because the readers use it to find the ruler's end.

Cell colours: `W` = the palette's brightest swatch (always one of `0..3`), `D` = `RUNE_DARK` `(8, 9, 11)`, and digits and fixed cells use swatch `v`. Apart from the row of swatches itself, the Capstone uses swatches `0..3` only, at 8c too. The reader compares its cells with the swatches at `(1..4, 1)`.

### 2.2 Header

26 base-4 digits, MSB first:

| Digits | Field | Value |
|---|---|---|
| `d0` | Colour depth | 1 = 4c, 2 = 8c |
| `d1` | Marker | 3 = this header. The old header (§2.5) has 1 here |
| `d2..d4` | `wireId` | 0..63, permanent: never reuse or renumber one |
| `d5` | `rev` | 0..3. A style gets a new one when the meaning of its cells changes |
| `d6..d8` | `phase` | `j % 64`: it counts Beats |
| `d9..d11` | `seed` | `(11 + 7j) % 64` |
| `d12..d15` | `paramA` | For the style. 0 when unused |
| `d16..d19` | `paramB` | For the style. 0 when unused |
| `d20..d25` | Reserved | Written as 0, ignored by the reader |

- `wireId`, `rev`, `phase`, `seed`, `paramA` and `paramB` are all a reader needs to find every data cell.
- An unknown `wireId`, `rev` or depth raises `RuneHaloReadError`. It is never guessed.
- A resent Beat keeps its own `j`, and so its `phase` and `seed`.

| `wireId` | Style | `rev` |
|---|---|---|
| 0 | `titan_halo` | 0 |
| 1 | `gnomish_conduits` | 0 |
| 2 | `royal_hand` | 0 |
| 3 | `moonglaive_star` | 0 |
| 4 | `skywall_shards` | 0 |
| 5 | `crossed_war_axes` | 0 |
| 6 | `eldritch_mandala` | 0 |
| 7 | `azeroth` | 0 |

### 2.3 Data cells

- A style turns `(phase, seed)` into an ordered list of data cells. The addon (`RuneHalo:RegisterStyle`) and the companion (`UPLINK_STYLES`) must produce the same list.
- Every style but the Rune Halo holds a few **fixed poses** (#144) and ignores `seed`. `phase % poses` picks the pose, unless the style brings a `pose` function of its own. The order of the cells is: first those that every pose has, then the pose's own, each from top to bottom and left to right. Neither side computes them: `companion/scripts/style-assets.mjs` bakes them from one shape, `companion/scripts/uplink/<id>.mjs`, into `transport/styles/<id>.lua` and `src/uplink/styles/<id>.js`.
- Frame bits are read MSB-first in that order, 2 bits per cell at 4c and 3 at 8c. `capacityBytes = floor(cells × bits / 8)`. At 8c, the last symbol of a frame is padded with zero bits when the frame ends inside it.
- Each cell is read as the nearest of the calibration swatches: the 4 at `(1..4, 1)`, or the 8 at `(1..8, 1)`.
- Cells past the end of the frame get **filler** symbols. The decoder ignores them, and their values are **not** part of the contract: the addon's LCG multiplies in doubles in WoW and in integers under fengari.
- **Every style, for every phase and seed (tested):**
  - At least 1,280 data cells, none used twice.
  - None closer than 2 cells to a Capstone cell.
  - Cells of separate glyphs at least 3 cells apart, so 1-cell outlines never touch.
  - All within the style's `bounds`, which hold every Beat together and lie within `x ∈ [-75, 85)`, `y ∈ [-66, 74)`. The addon keeps the whole box on screen, so the Capstone doesn't move between the Beats of a cast.
- **`cellPx`:** 2 by default, 3 when the physical screen height is `>= 2160` (4K), or 2, 3 or 4 as the player chooses.
  - Origins and sizes are integer physical pixels. Convert to UI units with `1 / UIParent:GetEffectiveScale()` on the physical-pixel grid.

### 2.4 `titan_halo`, the Rune Halo

- **Capstone:** the Compass Rose. `#` is a header digit, a number is a fixed swatch:
  ```
  .....#.....   row -5
  .....#.....
  ....###....
  ...##.##...
  ..##.#.##..   row -1
  (belt)
  ..##.#.11..   row 3
  ...22.22...
  ....222....
  .....2.....
  .....2.....   row 7
  ```
- **Turn:** the rings turn three steps per Beat, `turn = (2 + 3 × phase) % 64`.
- **Rings**, around cell `(5, 4)`:
  - 6 inner glyphs at radius 23. They rotate the opposite way: `(64 - turn) % 64`.
  - 10 outer glyphs at radius 44.
  - Angle table: `COS64[a] = round(1024*cos(2πa/64))`, and `SIN64` likewise.
  - Slot `i`'s glyph is `(seed + 5i) % 12`.
  - Glyph top-left is `5 + round(r*COS64[a]/1024) - 7`, `4 + round(r*SIN64[a]/1024) - 7`. The inner slots come first, then the outer ones.
  - The exact rounding is `floor(x/1024 + 0.5)`.
- **Glyphs:** the 12 Titan-forged `14×14` bitmaps (`RUNE_G = 14`), copied verbatim from the prototype's `Glyphs.lua` `TITAN_RAW` / `uplink-proto.js` `TITAN_GLYPHS`. Stroke cells are read in raster order.
- **Bounds:** `x ∈ [-46, 56)`, `y ∈ [-47, 55)`, so 204×204 px at `cellPx = 2`.
- **Capacity:** about 354–366 bytes per Beat at 4c and 531–549 at 8c, of which 18 are overhead in a multi-Beat burst.

### 2.5 The old Rune Halo header (read only)

Frames drawn before #143 use 4c, the same glyph positions (their `phase` is `turn`) and an 11×8 Capstone: rows 0 and 1, `(0,2)` and `(10,2)` as in §2.1, and 26 header cells inside the block.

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

All digits are MSB-first base 4. `(9,2)` holds `glyphSet`, which is how readers tell the two headers apart.

### 2.6 Palettes (exact RGB)

Each **Persona** has its own 8-colour palette (ADR-0023), listed in `src/uplink/rune-halo.js` and `transport/RuneHalo.lua`. The active persona picks it, and a missing or unknown one falls back to `cyan`. 4c uses slots `0..3` only.

The old golden vectors were painted with two older palettes, kept in `golden-palettes.json` for the tests:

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
  - `BACKGROUND`: glows and other ornaments, such as the Rune Halo's rings and its two wheels of motes.
  - `BORDER`: a dark 1-cell outline around every read cell, and the ghosts of `pre`, `gap` and `post`. The addon draws the rectangle behind the belt itself, without a picture, because the readers need it dark.
  - `OVERLAY`: read cells, at **alpha 1.0** on exact integer physical pixels, but **only during `hold`**.
  - During `pre`, `gap` and `post` no read cell is visible. Ornaments may animate.
- **Which style:** the **Persona**'s `uplinkStyle`, taken together with its palette and the colour depth when a cast is prepared. The cast keeps all three to its last resent Beat, and its place on screen too, unless the player moves or resizes it. A missing or unknown style is `titan_halo`.
- **A style that isn't ready yet** (just switched to, or resized) is built and laid out before `pre`, in frames of at most about 600 drawing calls. The cast then starts up to about half a second later.
- **Missing pictures:** after an update and only a `/reload`, WoW doesn't know new picture files and would draw them as coloured boxes. The addon leaves those out. The cells don't depend on any picture. A style whose Lua file isn't loaded yet falls back to `titan_halo`.
- **Envelope (seconds):**

  | `pre` | `hold` | `gap` | `post` |
  |---|---|---|---|
  | 0.22 | 0.26, and at least 4 rendered frames | 0.10 | 0.28 |

  - A burst is `pre`, then `(hold, gap)` × count without the final gap, then `post`.
  - That is about 0.76 s for 1 Beat, 1.12 s for 2, and 0.36 s more per extra Beat.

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
    - Anything else (the old header above has `1` there): the 26 `CAPSTONE_HDR` cells, in header order.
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
  - Otherwise arm `max(750, remaining × 360 + 500)` ms. `remaining` is the number of expected entries after the received index.
- **After the companion sends round `r`:** arm `max(750, missing.length × 360 + 500) + 1000` ms. The +1000 ms covers the Downlink delivery to the addon plus `pre`, and is an internal choice.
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
  - Uses the same envelope and the very same Beats: style, colour depth, `phase` and `seed`.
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
  - `DaylightUI.API.For(ADDON).RegisterMover(frame, "uplink", "Companion Visual Uplink", defaults)`, plus `DaylightUI.API.On("UnlockChanged", …)`.
  - On unlock, show a hold preview. The preview (here and in the Blizzard fallback) is **not** a readable halo: its three Capstone signature cells `(9,1)`, `(10,1)`, `(10,2)` are painted `D`, so the capture helper and the decoder never take it for a Beat.
  - On lock, reset the mover scale to 1.0 (`SetMoverScale`) to protect integer snapping.
  - Never call `RegisterPlugin`.
- **Blizzard fallback:**
  - Reached from **Tinker… → Move Visual Uplink**, `/ai move-uplink` (toggle) and `/ai reset-uplink`.
  - A standalone drag handle stores normalized `moverX`, `moverY` (0..1, centre of the halo) in `ForeverAICompanion_DB`.
  - A fengari-tested migration drops non-numeric or out-of-range values, so the default (0.50, 0.24) applies.
