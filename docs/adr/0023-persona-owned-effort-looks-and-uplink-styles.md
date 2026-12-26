# Give Every Persona Its Own Effort Look, Uplink Style and Palette

On `next`, each of the eight built-in **Personas** owns one **Effort Look**, one **Uplink Style** (with a matching **Capstone**) and one **Visual Uplink** palette. Switching **Persona** switches all three at once, and the player can't choose them separately. This is a roleplay-first choice: the companion should be recognisable by how it casts and thinks, not only by its portrait and voice.

- **Registries:** `Personas.lua` and `personas.js` name `effortLook`, `uplinkStyle` and `palette` by text ID, kept equal by a parity test. The IDs aren't tied to a **Persona**, so custom **Personas** (#81) can reuse any of them. Each look and style is one removable file. An unavailable look falls back to the plain level bar and list. An unavailable style falls back to `titan_halo`, and an unavailable palette to `cyan`, so a question can always be sent.
- **Level pips:** the pips on a look's button use that look's own calm colours, or the shared gold where it has none. Past the default they turn orange to red by their own level, for everyone.
- **Style identity on the wire:** each **Uplink Style** has a permanent `wireId` (`0..63`; `0` is `titan_halo`, `1..7` are the other built-ins) and a revision (`0..3`). Never reuse or renumber a `wireId`. The **Capstone** header (marked by `d1 = 3`) carries colour depth, `wireId`, revision, `phase` and `seed`, so the companion decodes any style without a setting. Unknown values raise an error and are never guessed. Old **Rune Halo** frames and Obsidian strips still decode.
- **Capstone belt:** rows `0..2` are the same in every style: the ruler, the colour swatches and signature, and nine digits that identify the **Beat**. The capture helper reads only this belt and needs no knowledge of styles. Around it, each style draws its own silhouette, which also carries the remaining 17 header digits.
- **Beat stepping:** `phase` counts **Beats** (`j % 64`). A style that wants bigger steps derives them itself, as `titan_halo` does with `(2 + 3 * phase) % 64`. A shared step of 3 would leave a six-pose style showing only two poses.
- **Colour depth:** both `4c` and `8c` are supported. `8c` is the default and carries half as much again per **Beat**. The final choice is made in the live pass.
- **Palettes:** each palette has eight colours. Slots `0..3` are used for `4c`, the header and the **Capstone** swatches; all eight are used for `8c`. Contrast limits are tested. A palette stays within a hue span of about 40°, so **Personas** can be told apart by colour. **Torga's `beadwork` (219.6°) is the one accepted exception:** the green and sage options looked too much like other **Personas**. It passes every contrast limit.
- **Pace:** `220 / 260 (at least 4 frames) / 100 / 280 ms`.
- **Size and drawing:** a style may use up to `160 × 140` cells centred on the **Capstone**, with at least 1,280 data cells. Cells are laid out before the cast, outlines are single pictures, one `Show()`/`Hide()` enforces the **Opaque Core Gate**, and colour changes are spread over the `pre` and `gap` frames. An outline sheet has one texel per cell; the generator picks its size, a power of two each way (up to `512 × 512` for the built-in styles). A style of fixed poses keeps one set of cell textures per pose, apart from the cells every pose shares. That costs textures (about 4,000 to 8,700 per style) but nothing moves during a cast.

## Considered Options

- **Let the player choose the look and style (#65, ADR-0022's `Effort look`):** more freedom, but it breaks the link between a **Persona** and how it appears, and adds two more settings.
- **A shared set of palettes (ADR-0021):** less work, but Rizzik and Korgath had the same colours, and so did Bram and Torga.
- **The same `11 × 8` arch Capstone for every style:** no capture change, but it puts the same square block in the middle of every shape.
- **Teach the capture helper each style's Capstone:** more freedom for the artist, but every new style would then need a new native helper.
- **Borrow another Persona's look when one is missing:** fills the gap, but shows the wrong character.
- **Hold Torga to the hue rule:** a passing palette existed (*Azeroth Dawn Rose*, 36°), but Beadwork was preferred.

## Consequences

- A new built-in **Persona** now needs an **Effort Look**, an **Uplink Style** and a palette of its own.
- The addon, the capture helper and the companion must be updated together. New files need a full WoW restart. After only a `/reload`, looks and styles fall back safely.
- Built styles stay in memory until `/reload`, because WoW can't free frames. Each one is built only when first used.
- Large art sheets make the addon and the `.exe` bigger, so they ship in the smallest format the client loads cleanly.
