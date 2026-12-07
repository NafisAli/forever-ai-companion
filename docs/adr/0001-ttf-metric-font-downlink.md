# Use .TTF Metric Fonts with Self-Contained JSON Frames for Downlink

We replaced `LoadAddOn`-based Lua mailbox slots (`ForeverAICompanion_S01..S50`) with dynamically generated TrueType **Metric Fonts** carrying self-contained **Downlink Frames** (17-byte binary header + optional LZW-compressed UTF-8 JSON payload + pre-decompression Adler-32 trailer). Each glyph encodes 8 bits (`advanceWidth = 256 + byte × 64` FUnits, max `16,576`, `64×64` `glyf` contour, `unitsPerEm = 2048`) strictly inside Unicode PUA `U+E010..U+F7FF` (`6,128` wire bytes max per slot), measured as `"<glyph>A"` pairs at `size = 128` on an off-screen `WorldFrame` (`SetIgnoreParentScale(true)`). This works in combat, while muted, and under audio errors without `/reload` or hundreds of LoD addon folders.

## Considered Options

- **Legacy `LoadAddOn` Lua slots (`S01..S50`):** Bounded to ~50 turns before requiring `/reload`, pollutes the AddOns directory with dozens of sub-addons, and previously re-wrote a 30-answer rolling history on every turn.
- **`.tga` texture pixel channel:** Empirically ruled out in WoW Forever `1.60.1` (`probe-lab/` Runs 1–3) because textures do not live-reload from `0 → valid` after client launch.
- **Empty `glyf` contours with `hmtx` advances:** Triggered tofu fallback glyphs in WoW's font renderer; a minimal `64×64` outline contour per glyph prevents fallback while keeping `.ttf` files compact.
- **10-bit / 11-bit high-advance packing (`step = 16..60` FUnits):** At `size = 128`, WoW quantizes advances to integer physical pixels (`120 × step / 2048` px at 768p). `step = 16` risks bit errors on 768p/1080p displays, `11-bit @ step = 32` overflows `uint16` `65,535`, and `10-bit @ step = 60` crosses signed `int16` (`32,767`), adding unverified macOS CoreText risk for only ~1–2 ms saved per typical LZW-compressed reply.
- **Byte-fragmented compressed blobs across slots / binary TLV payloads / `loadstring`:** Byte fragmentation prevents future incremental token streaming; per-type binary structs add cross-language schema friction; `loadstring` introduces an unnecessary code-execution surface compared to a ~120-line pure-Lua `Json.Decode`.

## Consequences

- **Precision & cross-platform margin:** `step = 64` FUnits delivers `3.75` physical pixels per step even at 768p (`±0.13` step quantization error) while keeping every `advanceWidth <= 16,576` (safely inside signed `int16` for macOS CoreText compatibility).
- **Symmetric codec & streaming readiness:** Companion (`companion/src/codec.js`, `downlink-frame.js`) and addon (`Json.lua`, `DownlinkCodec.lua`) share LZW (`9..16`-bit, `65,536` cap), Adler-32, and UTF-8 JSON. Per-slot self-contained frames (`type`, `flags[COMPRESSED, FIN]`, `messageId`, `seq`) support both oversized replies today and incremental streaming UI later with zero wire changes.
- **Process-lifetime positive caching:** Once WoW successfully loads a `.ttf` path, it caches that font for the process lifetime; corrupt loaded slots must fail closed and advance rather than retrying in place.
