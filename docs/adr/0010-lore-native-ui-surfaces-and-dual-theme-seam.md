# Lore-Native UI Surfaces Behind a Dual-Theme Seam

On `next`, the in-game UI is rebuilt around three **Theme Mode**-aware surfaces — the **Companion Window** (restyled after the client's native portrait windows instead of popup `DialogBox` chrome), the **Compact HUD** (a collapsed state of that same window, not a second frame tree, fading and click-through when idle except for its portrait, auto-collapsing in combat), and the **Companion Bubble** (our own portrait-and-speech card anchored beside the launcher/DataText, queued one at a time and held during combat, replacing `Notify.lua` toasts) — all drawn through a single `Theme.lua` (`ns.Theme` tokens + widget factories) seam that renders native client art in `blizzard` mode and delegates shells, fonts, controls, and live repaints to the semver-gated `DaylightUI.API` (`OptionalDeps`, `major == 1`, never copying DaylightUI assets or calling `RegisterPlugin`) in `daylight` mode, with `auto` as default and mode switches applied on `/reload`. Dev-tool surfaces (token counts, version in title, transport names, raw JSON) leave the UI; turn activity is shown as **Activity Cues** mapped addon-side from companion cue codes to persona lines, optional **Thought Whispers**, a post-turn **Consulted Drawer**, display-only **Context Pills**, and up to three **Quick-Ask Chips**; model/provider choice stays in the desktop app; and proactive tips move from one-**Chat**-per-tip into a single migrated per-character **Field Notes** **Chat**.

## Considered Options

- **Real WoW chat bubbles for companion speech:** Addons can only raise native bubbles by broadcasting `/say`, which leaks private answers to nearby players, and there is no screen position for the player's head; a custom **Companion Bubble** anchored to the launcher is the only private option.
- **A separate HUD frame tree:** Duplicates message rendering, theming, and input handling; making the **Compact HUD** a collapsed state of the **Companion Window** keeps one frame tree and one `ns.Theme` application.
- **Inline `if DaylightUI` branches or hot-swapping themes in place:** Spreads theme logic across dozens of call sites, and Blizzard templates and `DaylightUI.API` widgets have different structures that cannot be freed or swapped cleanly in WoW Lua 5.1; one seam owning theme layout metrics, themed containers, and live shell repaints plus apply-on-`/reload` keeps `Window.lua` theme-agnostic and testable under `fengari` with and without mocked API versions.
- **Registering each floating dialog or popover directly in `UISpecialFrames`:** Blizzard's `CloseSpecialWindows()` hides every visible `UISpecialFrames` entry in a single Escape press, dismissing the **Companion Window** underneath an open **Icon Grid Popover** or dialog; one `Theme.lua`-owned `UISpecialFrames` stand-in backed by a LIFO dismiss stack (re-arming on the next tick while layers remain, and leaving **Compact HUD** immune to Escape) closes strictly one surface per Escape press without keyboard-hook taint.
- **Full persona-coloured chrome in DaylightUI mode:** Fights the player's chosen DaylightUI accent; the accent owns chrome and Fizzi cyan / Rizzik crimson remain identity touches only.

## Consequences

- Adding `Theme.lua` to the `.toc` requires a client restart, accepted for the v2 release.
- Reply length, **Thought Whisper** visibility, and post-turn retention become new request preferences alongside ADR-0009's `req.prefs.thoughts`.
- `Button.lua` must expose `icon` and keep its badge inside its bounds, and `Notify.lua`'s replacement must anchor via `IsVisible()`, to survive DaylightUI's minimap drawer.

## Research

- [DaylightUI compatibility](../research/daylightui-compatibility.md) ([#19](https://github.com/NafisAli/forever-ai-companion/issues/19), 11 Dec 2026 snapshot): the `DaylightUI.API` surface, detection rules, and visual language behind the `daylight` **Theme Mode**.
