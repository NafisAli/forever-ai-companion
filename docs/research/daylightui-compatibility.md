> **Research snapshot, not current fact.** Written 11 Dec 2026 against DaylightUI `v2.8.3` (`DaylightUI.API` `v1.28`) on WoW Forever `1.60.1` (TOC `16001`), and the addon as it stood before [ADR-0010](../adr/0010-lore-native-ui-surfaces-and-dual-theme-seam.md)'s `Theme.lua` seam. Imported unchanged from tag `archive/research/daylightui-compatibility` (commit `e6ac7bc`) by [#67](https://github.com/NafisAli/forever-ai-companion/issues/67).
>
> **Related:** [ADR-0010](../adr/0010-lore-native-ui-surfaces-and-dual-theme-seam.md), [ADR-0012](../adr/0012-diegetic-microcopy-and-semantic-cue-contract.md), [`ui/Theme.lua`](../../addon/ForeverAICompanion/ui/Theme.lua); research issue [#19](https://github.com/NafisAli/forever-ai-companion/issues/19); background for [#49](https://github.com/NafisAli/forever-ai-companion/issues/49), [#64](https://github.com/NafisAli/forever-ai-companion/issues/64), [#65](https://github.com/NafisAli/forever-ai-companion/issues/65) and future DaylightUI bugs.
>
> **Check against the code before relying on it.** The compatibility bugs below were found in the pre-v2 addon (`UI.lua`, `Notify.lua`, ...), which has since been rebuilt under `addon/ForeverAICompanion/{core,ui,transport}/`; DaylightUI itself may also have moved past `v2.8.3`.

# DaylightUI Architecture, Visual Language, and Addon Compatibility

- **Ticket:** `NafisAli/forever-ai-companion#19` (parent map `#16`, unblocks `#24`)
- **Date:** 2026-12-11
- **Status:** Complete (primary-source audit)

## Executive Summary

**DaylightUI** is an open-source, modular, animated UI suite built specifically for *World of Warcraft: Forever* (`Interface: 16001`) by Daylight (`dayightt/DaylightUI`, v2.8.3, `DaylightUI.API` v1.28). Unlike older UI overhauls that require brittle private-table hooks, DaylightUI exposes a **versioned, semver-stable public API (`DaylightUI.API`)** designed explicitly for third-party addons that either want to match DaylightUI's soft, minimal look (`API.Skin`, `API.Text`, `API.Button`, `API.Close`, `API.Input`, `API.Scroll`, `API.Grip`, `API.Accent`, `API.Colors`, `API.CardColors`, `API.Font`, `API.Fade`) or coexist cleanly around its frames (`API.GetFrame`, `API.For`, `me.On("StyleChanged", ...)`, `me.OwnFonts`, `me.RegisterMover`, `me.AddDataText`).

Our audit of DaylightUI's source code alongside `addon/ForeverAICompanion/{UI,Button,Notify,Personas,Options,Uplink,DownlinkCodec,Core}.lua` reveals:

1. **Zero guesswork needed for detection or theming:** List `## OptionalDeps: DaylightUI` in our `.toc`, probe `_G.DaylightUI and _G.DaylightUI.API` (`API.major == 1`), and consume `DaylightUI.API` directly with graceful minor-version feature checks. Do **not** list `DaylightUI` in `Dependencies` and avoid `DaylightUI:RegisterPlugin` unless intentionally conforming to DaylightUI's `(DaylightUI Plugin)` `.toc` naming rule.
2. **Sharp visual contrast, clean token mapping:** Default WoW Forever UI uses dark rock + ornate gold `DialogBox` borders, red `UIPanelButtonTemplate` buttons, protruding top-left portrait ring, and `Friz Quadrata` / gold headings. DaylightUI uses translucent dark charcoal (`#141417`, default `0.85` alpha) with a heavy warm-banded rounded border (`8px` border, `6px` corner radius, `4px` drop shadow), a `2px` top accent gradient line, an inset `40px` round portrait, `Expressway` typography in warm off-white/tan semantic inks (never neutral gray), class-gradient accent highlights, and `0.12s / 0.20s / 0.40s` manual ease-out glides/fades gated on `API.MotionOn()`.
3. **Two high-severity compatibility bugs already exist in our current addon under DaylightUI:**
   - `DaylightUI_InfoPanel/Drawer.lua` automatically captures `ForeverAICompanionFloatingButton` (because it uses `MiniMap-TrackingBorder` / `UI-Minimap-Background`) into a `24×24` clipped square drawer strip. Because `Button.lua` does not expose `frame.icon`, protrudes `gadgetFrame`/`badge` outside the button bounds, re-anchors `icon` during `Celebrate()`, and calls `place(self.frame)` on `/ai button reset`, the button visually breaks/clips inside DaylightUI's drawer.
   - `Notify.lua:132` checks `anchor:IsShown()` rather than `anchor:IsVisible()`, causing toast cards to anchor into DaylightUI's collapsed/hidden top-right minimap drawer over the `InfoPanel`/meter/quest tracker.
4. **Metric Font Downlink & Pixel Strip are already DaylightUI-safe:** `DownlinkCodec.lua` creates anonymous `FontString`s on `WorldFrame` (immune to `DaylightUI/GameFonts.lua`'s named-font override pass), and `Uplink.lua`'s Pixel Strip sits at `TOOLTIP` strata level `9000` (above all DaylightUI frames).
5. **Licensing & architecture boundary:** DaylightUI's `API.md` explicitly permits reading its files and calling `DaylightUI.API`, and explicitly forbids copying its code, textures, or art into third-party addons. Our dual-mode architecture should therefore encapsulate a clean **Theme Token + Widget Factory seam (`ns.Theme`)** that renders authentic Blizzard Forever art in Default mode and delegates shells, typography, controls, and live repaints to `DaylightUI.API` in DaylightUI mode.

---

## Primary Sources Audited

| Source | Ref / Version | What Was Verified |
|---|---|---|
| [`dayightt/DaylightUI`](https://github.com/dayightt/DaylightUI) | commit `d8f065ef` (v2.8.3, `API 1.28`, `Interface 16001`) | `DaylightUI.toc`, `API.md`, `API.lua`, `Plugins.lua`, `Style.lua`, `Palette.lua`, `Themes.lua`, `DB.lua`, `Media.lua`, `Motion.lua`, `GameFonts.lua`, `Movers.lua`, `EditMode.lua`, `Clashes.lua`, `Options/Theme.lua`, `Options/Widgets.lua`, `Options/Panel.lua`, `Windows/Frame.lua`, `Windows/Feel.lua`, `Windows/Room.lua`, `DaylightUI_InfoPanel/{Panel,Minimap,Drawer}.lua`, `DaylightUI_Chat/{Chat,Box}.lua`, `DaylightUI_Tooltip/Tooltip.lua` |
| [`ALapaque/quest-weaver`](https://github.com/ALapaque/quest-weaver) | `UI/DaylightUI.lua` | Real-world optional-dependency dual-theme bridge (`DaylightUI.API` version guard, `API.Accent`, `API.Colors`, `API.FontFile`, `StyleChanged` live refresh) |
| [`Glowey-Glow/DaylightAddonSkins`](https://github.com/Glowey-Glow/DaylightAddonSkins) | `Core.lua` | Real-world `DaylightUI.API`-only addon skinning plugin (`API.For`, `API.Skin`, `C_AddOns.IsAddOnLoaded`, secret-value guards) |
| `addon/ForeverAICompanion/*.lua` | Local workspace (`next`) | `ForeverAICompanion.toc`, `UI.lua`, `Button.lua`, `Notify.lua`, `Personas.lua`, `Options.lua`, `Core.lua`, `Uplink.lua`, `DownlinkCodec.lua`, `Live.lua` |

---

## 1. Detection & Public APIs

### 1.1 Addon Identity, Load Order, and `.toc` Naming Rules

- **Core addon folder name:** `DaylightUI` (CurseForge project `1712997`, Wago ID `n6VYLONd`, `SavedVariables: DaylightUIDB`) — [`DaylightUI.toc`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DaylightUI.toc).
- **Sub-module folders:** `DaylightUI_UnitFrames`, `DaylightUI_ActionBars`, `DaylightUI_InfoPanel`, `DaylightUI_Buffs`, `DaylightUI_Tooltip`, `DaylightUI_QoL`, `DaylightUI_Nameplates`, `DaylightUI_Skins`, `DaylightUI_Chat`, `DaylightUI_Bags`, `DaylightUI_Quests`, `DaylightUI_AuctionHouse`, `DaylightUI_Procs` — [`Plugins.lua:109-113`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Plugins.lua).
- **Recommended `.toc` directive for Forever AI Companion:**
  ```ini
  ## OptionalDeps: DaylightUI
  ```
  Adding `OptionalDeps: DaylightUI` guarantees WoW loads `DaylightUI` before our addon whenever both are enabled, so `_G.DaylightUI` and `DaylightUI.API` exist during file load and `PLAYER_LOGIN` ([`API.md:71`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md)).
- **Critical naming enforcement in `Plugins.lua`:**
  - Any addon listing `DaylightUI` in `Dependencies` / `RequiredDeps` is treated as a strict plugin: its `.toc` Title **must** end with `(DaylightUI Plugin)` (and its folder must not start with `DaylightUI_`), or `Plugins.WhyRefused` silently no-ops `RegisterPlugin`, `RegisterModule`, `API.For`, and `API.On` and prints a chat warning ([`Plugins.lua:100-169`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Plugins.lua)).
  - Addons using `OptionalDeps: DaylightUI` are **exempt from refusal** ([`Plugins.lua:104-105,161`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Plugins.lua)).
  - **Caveat on `RegisterPlugin`:** Calling `DaylightUI:RegisterPlugin(...)` from an `OptionalDeps` addon still marks `p.untagged = true` and `p.unfiled = true` in `General > Plugins` ([`Plugins.lua:202-204`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Plugins.lua)), displaying a naming warning to the player ([`API.md:1880-1881`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md)).
  - **Recommendation:** Do **not** call `DaylightUI:RegisterPlugin`. Use `OptionalDeps: DaylightUI` + `DaylightUI.API` directly (and `DaylightUI.API.For(ADDON_FOLDER)` for scoped event listeners / `OwnFonts` / optional DataText). `API.For` works cleanly without `RegisterPlugin` and avoids triggering untagged-plugin warnings ([`API.md:1843-1844`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md)).

### 1.2 Safe Runtime Detection & Version Gating

```lua
local function getDaylightAPI(minMinor)
  local isLoaded = C_AddOns and C_AddOns.IsAddOnLoaded or IsAddOnLoaded
  if isLoaded then
    local ok, loaded = pcall(isLoaded, "DaylightUI")
    if ok and not loaded then return nil end
  end
  local dui = _G.DaylightUI
  local api = type(dui) == "table" and dui.API or nil
  if type(api) ~= "table" or api.major ~= 1 then return nil end
  if minMinor and (api.minor or 0) < minMinor then return nil end
  return api
end
```

- **Semver guarantee ([`API.md:57-69`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md), [`Plugins.lua:33`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Plugins.lua)):**
  - `DaylightUI.API.major` (currently `1`) increments only on breaking changes.
  - `DaylightUI.API.minor` (currently `28`) increments monotonically on additions; older calls remain supported.
  - Check feature-specific functions (`type(api.Scroll) == "function"`, `type(me.OwnFonts) == "function"`) rather than demanding `1.28` globally, so players on slightly older `1.x` releases still get clean degradation.

### 1.3 Stable Public API Surface Relevant to Forever AI Companion

All calls below are part of the promised `DaylightUI.API` contract ([`API.md:169-210,339-365,646-664,894-927,1609-1635`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md), [`API.lua:1465-1630`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.lua)):

| Category | API Call | Min Ver | What It Provides |
|---|---|---|---|
| **Shells & Chrome** | `API.Skin(frame, opts)` | `1.1` | Applies DaylightUI's 9-piece shell (shadow, rounded border, warm heavy band, bevel, tinted background). `opts`: `window = true` (follows user's window opacity & tint), `noBorder`, `noBackground`, `noBevel`, `bgAlpha`, `borderPx`. Call again on resize. |
| **Window Accents** | `API.PaintAccent(tex, alpha, orient)`, `API.LINE` (`2`), `API.Rule(parent, vertical)` | `1.18` | Paints top window accent line (`2px` tall, supports player's gradient or solid accent) and `1px` faint dividers (`rgba(1,1,1,0.06)`). |
| **Typography** | `API.Text(parent, size, justify)` | `1.1` | Creates a `FontString` tracked by DaylightUI (`"tiny"`/`"small"`/`"body"`/`"head"`/`"title"` = `10/12/13/15/18`) in the player's chosen font, outline, and drop shadow; updates live on `StyleChanged`. |
| **Font Paths** | `API.Font()`, `API.FontFile(key)`, `API.ClientFont()` | `1.1`/`1.2`/`1.23` | Active player font path, resolved font-key path (including `"lsm:<name>"`), and CJK/non-Latin client fallback font. |
| **Colors & Palette** | `API.Accent()`, `API.Colors()`, `API.CardColors()`, `API.ClassColor(token)` | `1.1`/`1.18` | Live accent `r, g, b`; semantic ink table (`TITLE`, `VALUE`, `TEXT`, `LABEL`, `OFF`, `GOOD`, `WARN`, `BAD`, `DAMAGE`, `MONEY`); options/window surface colors (`window`, `sidebar`, `list`, `stage`, `card`, `cardEdge`, `cardLit`, `line`, `control`, `controlHover`, `track`); softened class color. |
| **Controls** | `API.Button(parent, text, height)`, `API.MainButton(btn, on)`, `API.Close(parent, onClick, size)`, `API.Input(parent, opts)`, `API.Switch(parent)`, `API.Chip(parent, text)`, `API.Link(parent, size, opts)`, `API.Tab(parent, text, opts)`, `API.IconButton(...)`, `API.Menu(...)` | `1.1`/`1.8`/`1.18` | Native DaylightUI widgets with accent hover traces, soft click sounds, glowing primary CTA (`MainButton`), rounded pills, and accent-underlined links/tabs. |
| **Scrolling & Resize** | `API.Scroll(scrollFrame, opts)`, `API.Grip(window, opts)`, `API.Light(tex, on, instant)` | `1.18` | Thin auto-hiding scroll pill with smooth wheel glide (`bar.Update()`), bottom-right accent-lit resize grip, and smooth row hover highlight easing. |
| **Bars & Motion** | `API.Bar(parent)`, `API.ProgressBar(parent, h)`, `API.BarAccent(bar, a)`, `API.Fade(region, toAlpha, speed)`, `API.Speed`, `API.MotionOn()` | `1.1`/`1.7`/`1.18` | Gradient status/progress bars (useful for our Combat health bar!), `FAST`/`NORMAL`/`SLOW` (`0.12/0.2/0.4`) alpha easing, and global motion toggle. |
| **Layout & State** | `API.GetFrame(name)`, `API.IsUnlocked()`, `API.IsSetupShown()`, `API.IsAfkScreen()`, `API.IsModuleEnabled(mod)`, `API.TooltipStyle()` | `1.1`/`1.7`/`1.12`/`1.23` | Lookup DaylightUI's `"infopanel"`, `"minimap"`, `"chat"`, `"questtracker"`, `"bags"`, `"npc"`, `"databar"`, etc.; query unlock/setup/AFK state and enabled modules. |
| **Scoped Handle** | `local me = API.For(addonName)` | `1.1` | Returns error-isolated handle providing `me.On(event, fn)`, `me.RegisterMover(...)`, `me.OwnFonts(...)` (`1.26`), `me.AddDataText(...)` (`1.6`), `me.RegisterCommand(...)`. |
| **Events** | `StyleChanged`, `SettingChanged`, `UnlockChanged`, `SetupShown`/`SetupClosed`, `AfkScreenShown`/`AfkScreenHidden`, `Login`, `FramePlaced` | `1.1`/`1.7`/`1.23` | Live notification whenever the player changes font, accent, opacity, theme, borders, or layout. |

> **Internal fallback caveat:** Internals such as `DaylightUI.Style`, `DaylightUI.Win`, `DaylightUI.Motion`, and `DaylightUI:GetModule(name).ns` are readable globally, but `API.md:570` explicitly warns they can break in any patch. Our integration should rely strictly on `DaylightUI.API`.

### 1.4 `LibSharedMedia-3.0` Integration

- DaylightUI embeds `LibStub`, `CallbackHandler-1.0`, and `LibSharedMedia-3.0` ([`DaylightUI.toc:19-21`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DaylightUI.toc)).
- At `PLAYER_LOGIN`, `Media.RegisterOwn()` registers DaylightUI's default bar texture (`"DaylightUI"`), 6 additional bar fills (`"DaylightUI Silk"`, `"Glass"`, `"Tube"`, `"Slant"`, `"Brushed"`, `"Grain"`), and all bundled fonts into `LibSharedMedia-3.0` ([`Media.lua:196-214`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Media.lua)).
- Conversely, DaylightUI reads user-selected shared fonts/bars saved as `"lsm:<name>"` and listens for `LibSharedMedia_Registered` to repaint late-loaded fonts ([`Media.lua:233-246`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Media.lua)).
- **Takeaway for us:** Forever AI Companion does **not** need to bundle `LibSharedMedia-3.0` just to match DaylightUI's font or bar texture—`API.Font()` and `API.Bar()` / `API.ProgressBar()` automatically resolve `"lsm:<name>"` picks and repaint on `StyleChanged`.

### 1.5 Licensing & Asset-Reuse Rule

[`API.md:16-18`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md) states:
> *"You (or your AI) may read any of Daylight UI's files to see how it works and what to call or hook, but never copy its code, art or text into your addon: write your own."*

Calling `DaylightUI.API` at runtime when DaylightUI is installed complies fully while keeping our repo free of third-party assets.

---

## 2. Visual Design Language (DaylightUI vs. Default WoW Forever UI)

### 2.1 Surfaces, Opacity, and Layering

DaylightUI's visual identity is built on **layered matte dark charcoal surfaces** with subtle tonal separation instead of textured rock/parchment ([`Style.lua:392-401,514-557`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Style.lua), [`Options/Theme.lua:16-34`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Options/Theme.lua), [`DB.lua:68-70`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DB.lua)):

- **Base window fill:** `#141417` (`{0.078, 0.078, 0.090}`) at default `windowAlpha = 0.85` (user-configurable; also supports `windowTint = "class"` which blends 20% of darkened player class color, or `"custom"`). Note: WoW's rendering engine has no true backdrop blur shader, so DaylightUI achieves a soft frosted/floating feel through `0.85` translucent charcoal + multi-stop soft drop shadows (`shadow-round-*.png`) + warm inner bevels.
- **Internal surface hierarchy (`API.CardColors()`):**
  - `stage` (deep recessed well): `#0e0e10`
  - `sidebar` (left navigation/chat rail): `#101012`
  - `list` (list column background): `#121214`
  - `window` (main frame surface): `#141417`
  - `card` (elevated message/chooser card): `#1b1b1f`
  - `control` (buttons/inputs at rest): `#222227`
  - `cardEdge` (subtle card/input border): `#2a2a30`
  - `controlHover` / `track` (hovered button / slider track): `#2c2c32`
  - `cardLit` (card top highlight edge): `#37373e`
  - `line` (1px hairline rules & separators): `{1, 1, 1, 0.06}`

### 2.2 Borders, Corners, and Shadows

Instead of Blizzard's `SetBackdrop` with ornate corner tiles, DaylightUI draws a custom pixel-snapped shell (`Style.Shell` / `API.Skin`) controlled by user settings ([`DB.lua:74-78`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DB.lua), [`Style.lua:392-395`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Style.lua)):

- **Default geometry:** `borderPx = 8`, `heavyBorder = true`, `cornerPx = 6`, `shadowPx = 4`, `shadowAlpha = 0.35`, `borderAlpha = 1.0`.
- **Heavy border look:** Outer crisp dark edge `#060607` (`{0.024, 0.024, 0.027}`), warm dark bronze-charcoal band `{0.10, 0.09, 0.065}` (`Style.BAND`), and a lit top inner rim `{0.20, 0.185, 0.14}` (`Style.BAND_LIT`). When `borderPx < 3` or `heavyBorder = false`, it collapses cleanly into a crisp thin border.
- **Optional user theme/glow customization:** Players can pick border glow (`"soft"`/`"neon"`), gradient borders, custom `ShellStyle` plugins, or full `Themes` (`Palette.Apply`). Calling `API.Skin(frame, { window = true })` inherits **all** of these automatically without hardcoding pixel values.

### 2.3 Window Anatomy & Spacing

From [`Windows/Frame.lua:24-62,182-238,530-558,620-644`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Windows/Frame.lua):

- **Top accent line:** `2px` (`Win.LINE` / `API.LINE`), inset `6px` horizontally, `2px` from top edge, painted via `API.PaintAccent(topLine, 0.7)`.
- **Header:** `56px` tall (`Win.HEADER = 56`, compact `36px`), `16px` horizontal padding (`Win.EDGE = 16`), separated from body content by a `1px` hairline rule (`rgba(1,1,1,0.06)`).
- **Portrait:** `40×40` circular masked portrait (`TempPortraitAlphaMask`) positioned **inside** the header (`TOPLEFT, 16, -8`) with a subtle tinted rim (`Style.BAND`)—**not** hanging outside the window corner like Blizzard's `CharacterFrame` or our current `UI.lua:435` (`TOPLEFT, -22, 20`).
- **Title & subtitle:** `18px` (`"title"`) left-aligned in `VALUE` white (`#ffffff`), `12px` (`"small"`) subtitle `4px` below in `LABEL` warm tan (`{0.76, 0.71, 0.62}`). No floating parchment/gold title banner extending above the top edge.
- **Header controls:** `API.Close` at `TOPRIGHT (-9, -15)` (compact `-8`), with optional `API.IconButton` / `API.Tab` controls spaced `6px` / `14px` to the left.
- **Resize grip:** `12×12` subtle bottom-right grip (`(-4, 4)`), dim warm tan at rest, easing to full accent on hover (`API.Grip`).
- **Scrollbars:** Thin floating pill (`API.Scroll`) that hides when content fits, brightens on hover/scroll, and smoothly glides on mouse wheel—no wide classic WoW scrollbar track/arrows.

### 2.4 Typography & Semantic Ink Palette

From [`Style.lua:235-262,332,561-591`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Style.lua):

- **Default font:** `Expressway` (`ExpresswayFree.ttf`), with built-in UI alternatives (`PT Sans Narrow`, `Archivo Narrow`, `Barlow Condensed`, `Fira Sans`, `Poppins`, `Lato`, `Inter`, `Atkinson Hyperlegible`, `Russo One`, `Game font`, `Arial Narrow`) plus LibSharedMedia fonts. Drop shadow `{1, -1, 0.6}`.
- **Fixed 5-step type scale (`Style.SIZE`):** `tiny = 10` (badges/counts), `small = 12` (timestamps/meta/hints/labels), `body = 13` (messages/rows/buttons), `head = 15` (section headings), `title = 18` (window title).
- **Warm semantic ink (`API.Colors()`):** DaylightUI explicitly avoids cold neutral grays (`#808080`/`#999999`) ([`API.md:207-210`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md)):
  - `TITLE` / `VALUE`: `{1.00, 1.00, 1.00}` (pure white)
  - `TEXT`: `{0.949, 0.933, 0.902}` (`#f2eee6` warm soft white — body text, rows, buttons)
  - `LABEL`: `{0.76, 0.71, 0.62}` (warm tan — labels, unselected tabs, timestamps, metadata)
  - `OFF`: `{0.55, 0.51, 0.45}` (dim warm — disabled/empty/placeholder)
  - `GOOD`: `{0.55, 0.85, 0.55}`, `WARN`: `{0.95, 0.72, 0.32}`, `BAD`: `{0.93, 0.36, 0.30}`, `MONEY`: `{1.00, 0.82, 0.00}`

### 2.5 Accent & Class-Color Usage (and Persona Reconciliation)

- **Default accent:** `classGradient` ([`DB.lua:28`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DB.lua))—the player's class gradient lifted 35% toward its light end (`Style.CLASS_LIFT = 0.35`) so it stays legible on dark `#141417` surfaces. Other built-in modes: `daylight` warm gray `#b8b3a8`, `gradient` (`#1e90ff → #ff9a1f`, midpoint `#a25ec7`), `class`, `custom`, `customGradient` ([`Style.lua:775-815`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Style.lua)).
- **Softened class colors:** `API.ClassColor(token)` applies `Style.Soften` (`softness = 0.15`, `brightness = 0.95`) so class colors read muted and cohesive rather than harsh/pastel ([`Style.lua:621-629`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Style.lua)).
- **Restraint principle:** Accents appear only on the `2px` top window line, hover edge traces, active tab underlines, focused inputs, and key highlighted numbers—never as loud saturated fills across large panels.
- **Reconciling Fizzi/Rizzik personas (`Personas.lua`):** In DaylightUI mode, window chrome, borders, active sidebar indicators, focus rings, and button hover traces should follow `API.Accent()` so the window feels truly native to the player's DaylightUI theme, while Fizzi's cyan (`#5fd8f5`) / Rizzik's crimson (`#ff4b3a`) stay as subtle identity touches (assistant name text, portrait avatar, and a low-opacity tint on the assistant's own message accent or chooser card top stripe).

### 2.6 Motion & Animation Patterns

From [`Motion.lua:9-16`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Motion.lua) and [`Windows/Feel.lua:17-37,248-370`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Windows/Feel.lua):

- **Three universal speeds (`API.Speed`):** `FAST = 0.12s` (hover highlights, fades), `NORMAL = 0.20s` (slides, transitions), `SLOW = 0.40s` (ambient fades).
- **Window open/close:** Open = `0.22s` sine alpha fade `0 → 1` + `8px` cubic-ease-out upward rise; Close = `0.25s` ease-in-out alpha fade `1 → 0` + `4px` cubic sink (`Feel.OPEN = 0.22`, `Feel.RISE = 8`, `Feel.CLOSE = 0.25`, `Feel.SINK = 4`).
- **Staggered content lift:** Child pieces lift `4px` over `0.12s` with `0.02s` stagger (capped at 5 steps so long lists don't lag).
- **Manual `OnUpdate` stepping (never `AnimationGroup` for windows):** DaylightUI explicitly avoids WoW's `AnimationGroup` because ancestor alpha animations break 3D models and `Translation` snaps to integer pixels ([`Windows/Feel.lua:5-7`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Windows/Feel.lua)).
- **Motion accessibility switch:** Always check `API.MotionOn()` (`general.motion == false` snaps instantly with zero animation).

### 2.7 Side-by-Side Comparison: Default WoW Forever UI vs. DaylightUI

| Dimension | Default WoW Forever UI (Native Baseline) | DaylightUI Mode (Adapted) |
|---|---|---|
| **Main Window Surface** | Dark base + tiled `UI-Background-Rock` (`0.97` alpha) + ornate `UI-DialogBox-Gold-Border` | `API.Skin(f, { window = true })`: `#141417` (`0.85` alpha / user tint) + heavy warm-banded rounded border (`8px`, `6px` corner, `4px` shadow) |
| **Top Header** | Protruding `UI-DialogBox-Header` banner + gold title + overhanging `84px` top-left portrait ring | Flat `56px` header, `2px` `API.PaintAccent` top line, `1px` `API.Rule` divider, inset `40px` masked portrait |
| **Inset Panels / Bubbles** | `UI-Tooltip-Border` (`12–14px`) + dark translucent fill (`0,0,0,0.45–0.75`), gold/dim edges | Flat dark card fills from `API.CardColors()` (`sidebar #101012`, `card #1b1b1f`, `cardEdge #2a2a30`) or lightweight `API.Skin(..., { borderPx = 1, noBevel = true })` |
| **Buttons** | `UIPanelButtonTemplate` (classic red bevel + gold text) & `UIPanelCloseButton` | `API.Button` (charcoal `#222227`, accent hover trace, `API.MainButton` for Send) & `API.Close` |
| **Text Input** | `EditBox` inside gold-edged `UI-Tooltip-Border` panel | `API.Input` (dark control surface, focus border in `API.Accent()`) |
| **Scrollbars** | `UIPanelScrollFrameTemplate` (classic brass track + up/down arrows) | `API.Scroll` (thin auto-hiding translucent pill with wheel glide) |
| **Typography & Ink** | `GameFontNormal` (gold `#ffd100`), `GameFontHighlight` (white), `GameFontDisableSmall` (gray) | `API.Text` (`Expressway` / user font), `VALUE` white, `TEXT` `#f2eee6`, `LABEL` warm tan, `OFF` dim warm |
| **Resize Grip** | `UI-ChatIM-SizeGrabber-*` | `API.Grip` (`12×12`, warm tan → accent hover) |
| **Open / Close Feel** | Instant show/hide + `SOUNDKIT.IG_CHARACTER_INFO_OPEN/CLOSE` | `0.22s` fade + `8px` rise on open, `0.25s` fade + `4px` sink on close (snaps when `not API.MotionOn()`) |
| **Toast Notifications** | `UI-Tooltip-Background` + `UI-Tooltip-Border` (`gold` ok / `red` fail) + ringed portrait | `API.Skin(card, { window = true, borderPx = 2 })` + `2px` status top line (`API.Accent()` or `GOOD`/`BAD`) + clean masked portrait + `API.Fade` |

---

## 3. Frame & Interaction Compatibility

### 3.1 Strata & Frame-Level Map

| Component | DaylightUI Strata / Level | Forever AI Companion Current Strata / Level | Compatibility Assessment |
|---|---|---|---|
| **Chat Panels** | `BACKGROUND` (`DaylightUIChat`, `DaylightUIChatPanel`); edit box backdrop at `eb:GetFrameLevel() - 1` | N/A | Safe; our window (`DIALOG`) cleanly layers above chat. |
| **Info Panel & Minimap** | `LOW`/`MEDIUM` (`DaylightUIInfoPanel`); `Drawer` strips lift to `Minimap:GetFrameLevel() + 8..20`; unlock grips briefly `FULLSCREEN` | `ForeverAICompanionFloatingButton`: `MEDIUM`, `Minimap:GetFrameLevel() + 8` | **Conflict:** `Drawer.lua` captures and locks our button's strata/level/parent (see Pitfall 1). |
| **Standard Windows** (Character, Bags, NPC, Mail, Craft, Guild, LFG) | `MEDIUM`, `SetToplevel(true)` (`Windows/Frame.lua:533-534`); `Win.Room` slides overlapping DaylightUI windows apart horizontally | `ForeverAICompanionFrame`: `DIALOG`, `SetToplevel(true)` (`UI.lua:397-398`) | **Mixed:** Sitting at `DIALOG` keeps our AI chat reliably above Character/Vendor/AH windows (good when asking about open vendor/AH!), and on par with DaylightUI's `Options` panel (`DIALOG`, `Toplevel` — clicking either brings it to front). |
| **Modal / Copy Dialogs** | `Options`: `DIALOG`; `IconRing` / popups: `FULLSCREEN_DIALOG` | `ForeverAICompanionCopyFrame`: `FULLSCREEN_DIALOG` (`UI.lua:1421`) | Safe; sits above both main window and DaylightUI options. |
| **Notification Toasts** | Loot rolls / alerts: `MEDIUM`/`HIGH` | `Notify` cards: `HIGH` (`Notify.lua:39`) | Safe strata; positioning has a conflict (see Pitfall 2). |
| **Tooltips** | `GameTooltip` skinned at `TOOLTIP` (`Rich` card tracks `GameTooltip`) | Standard `GameTooltip` calls (`UI.lua:294,339,918`, `Button.lua:211`, `Options.lua:64`) | Safe; automatically styled by DaylightUI Tooltip module. |
| **Pixel Strip (Uplink)** | None at `TOOLTIP` level `9000` | `Uplink.lua:191-192`: `TOOLTIP`, level `9000` (`UIParent` / `WorldFrame`) | **Verified safe:** Always renders cleanly on top for companion screen capture. |

### 3.2 Seven Concrete Compatibility Pitfalls in Our Current Addon

#### Pitfall 1 (HIGH): Minimap Button Captured & Clipped by `DaylightUI_InfoPanel/Drawer.lua`
- **What DaylightUI does:** When `InfoPanel`'s minimap drawer is enabled (the default), [`Drawer.lua:48-51,125-247`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DaylightUI_InfoPanel/Drawer.lua) scans `Minimap` children at login and `+3s`. Any button containing `Interface\Minimap\MiniMap-TrackingBorder` or `Interface\Minimap\UI-Minimap-Background` (`Drawer.RING_FILES`) is captured (`take(f)`):
  1. Reparented into a `24×24` square `cell` inside `Drawer.clip` (`SetClipsChildren(true)`).
  2. Resized to `24×24` (`Drawer.SIZE = 24`) and pinned via `Minimap.Pin`.
  3. Ring & disc textures set to `alpha = 0`; `btn.icon` (if present on the button frame!) has its circular mask removed and is cropped to fill `2px` inset square.
  4. `OnDragStart` / `OnDragStop` overwritten to drag-reorder inside the drawer strip.
- **Exact breakages in our `Button.lua`:**
  1. `Button.lua:260` stores `self.icon = icon` on the `Button` module table, **not** `b.icon = icon` on the button frame itself—so `Drawer.lua:176` (`local icon = btn.icon`) misses our portrait, leaving it undersized (`22.3px` round masked) instead of neatly cropped into the `24×24` square cell.
  2. `Button.lua:141-171` anchors `gadgetFrame` at `BOTTOMLEFT (-4, -4)` and `badge` at `TOPRIGHT (5, 5)`—both protrude outside the `24×24` clipped cell and get sliced off or overlap adjacent drawer icons.
  3. `Button.lua:247-256` (`Celebrate()` hop) calls `icon:ClearAllPoints(); icon:SetPoint("CENTER", 0, ...)`—which destroys `Drawer`'s `TOPLEFT`/`BOTTOMRIGHT` fill anchors on `b.icon`!
  4. `Button.lua:319-324` (`Button:Reset()`) calls `place(self.frame)` which `ClearAllPoints()` + anchors back to `Minimap`, fighting `Drawer`'s `cell` pin.
- **Fix:**
  - Expose `b.icon = icon`, `b.border = ring`, `b.background = bg` on the button frame (matching LibDBIcon conventions so `Drawer.lua` skins it cleanly!).
  - Detect drawer ownership (`b:GetParent() ~= _G.Minimap and b:GetParent() ~= UIParent` or `API.IsModuleEnabled("InfoPanel") and API.GetSetting("InfoPanel", "map.drawer") == true`): when owned by the drawer, disable `Celebrate()`'s `ClearAllPoints` hop (use a brief pulse/alpha or badge indicator inset inside the `24×24` bounds), inset `badge` to `TOPRIGHT (0, 0)` at `12×12`, hide or inset `gadgetFrame` cleanly, and make `Button:Reset()` a no-op for `place()` while drawer-owned.
  - **Value-add for DaylightUI users:** Also register a DaylightUI Data Text via `me.AddDataText("assistant", ...)` (API `1.6`) so players can put Fizzi/Rizzik status + unread count directly in DaylightUI's InfoPanel strip or bottom Data Bar, in addition to our existing `AddonCompartmentFunc` entry (which DaylightUI's drawer menu square already picks up automatically via `AddonCompartmentFrame.registeredAddons`, [`Drawer.lua:250-260`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DaylightUI_InfoPanel/Drawer.lua)).

#### Pitfall 2 (HIGH): `Notify:Layout()` Anchors Toasts to a Hidden/Collapsed Minimap Drawer
- **What happens:** [`Notify.lua:130-145`](file:///C:/Users/digit/Documents/Programming/forever-ai-companion/addon/ForeverAICompanion/Notify.lua#L130-L145) checks:
  ```lua
  local anchor = ns.Button and ns.Button.frame
  if anchor and anchor:IsShown() and anchor.GetCenter then cx, cy = anchor:GetCenter() end
  ```
  When DaylightUI's drawer is collapsed (`Drawer.strip:Hide()`), our button's own `IsShown()` flag is still `true`, even though `anchor:IsVisible()` is `false`! Its `GetCenter()` still reports coordinates inside the collapsed drawer at the bottom-right of DaylightUI's top-right `InfoPanel`, causing notification cards to spawn over the minimap/meter/quest tracker or at stale clipped coordinates.
- **Fix:**
  - Change `anchor:IsShown()` to `anchor:IsVisible()` (and ensure `anchor:GetParent() == _G.Minimap`).
  - When DaylightUI is active and the button is inside the drawer (or hidden), anchor notification cards cleanly to a dedicated safe zone (e.g., top-center below `UIParent` top, or left of `API.GetFrame("infopanel")` with `Room.GAP = 8` clearance), and suppress non-urgent proactive toast popups while `API.IsSetupShown()` or `API.IsAfkScreen()` is `true` ([`API.md:1623,1816`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md)).

#### Pitfall 3 (MEDIUM): Named Global Fonts vs. DaylightUI's `GameFonts.ApplyGameText()`
- **What DaylightUI does:** If the player enables *"Use this font for the game's text"* (`general.gameText = true`), [`GameFonts.lua:192-222`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/GameFonts.lua) iterates all named `Font` objects (`GetFonts()`) at `PLAYER_LOGIN` and overwrites their font faces.
- **Impact on our addon:**
  - **Metric Font Downlink (`DownlinkCodec.lua:283-318`) — SAFE:** Uses anonymous `FontString`s (`host:CreateFontString(nil, "ARTWORK")`) on `WorldFrame` with direct `fs:SetFont(path, 128, "")` and creates **no** named `Font` objects. `GameFonts.lua` cannot touch it.
  - **UI Fonts (`UI.lua:369`) — AFFECTED IF CREATED EARLY OR IN BLIZZARD OVERRIDE MODE:** `CreateFont("ForeverAICompanionFontBody")` / `"Small"` / `"Title"` are global named font objects. If the user explicitly chooses the `"blizzard"` theme override while DaylightUI has `gameText = true`, call `me.OwnFonts("ForeverAICompanionFontBody", "ForeverAICompanionFontSmall", "ForeverAICompanionFontTitle")` (API `1.26`, [`API.md:1625`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md)) to keep Blizzard fonts untouched; in `"daylight"` mode, explicitly update those font objects from `API.Font()` on `StyleChanged` (or use `API.Text`).

#### Pitfall 4 (MEDIUM): `UISpecialFrames` Escape Behavior vs. Animated Window Close
- **What happens:** `UI.lua:407,1429` inserts `"ForeverAICompanionFrame"` and `"ForeverAICompanionCopyFrame"` directly into `UISpecialFrames`. Pressing Escape calls `frame:Hide()` instantaneously, bypassing any DaylightUI fade-out/sink animation (`Feel.Close`).
- **How DaylightUI solves it:** [`Motion.lua:356-380`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Motion.lua) and [`Windows/Frame.lua:544-549`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Windows/Frame.lua) register a tiny `1×1` hidden stand-in frame (`EnableMouse(false)`) in `UISpecialFrames`. Showing the main window shows the stand-in; when Escape (or fear/stun loss-of-control) hides the stand-in while `UIParent:IsShown()` (so `Alt+Z` hiding the whole UI doesn't close the window!), its `OnHide` calls the window's animated `Close()` method—which hides the stand-in immediately so a second Escape opens the Game Menu cleanly.
- **Recommendation:** Adopt this exact 15-line `escapeStandIn` pattern in our window controller (works identically in Default mode with `0s` duration and in DaylightUI mode with `0.25s` fade + `4px` sink, and keeps Escape working in combat!).

#### Pitfall 5 (LOW–MEDIUM): Chat Frame Docking, Shift-Click Links, & Default Placement
- **How DaylightUI Chat works:** In default `"daylight"` chat style ([`DaylightUI_Chat/Box.lua:1-25`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DaylightUI_Chat/Box.lua), [`Chat.lua:1-34`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/DaylightUI_Chat/Chat.lua)), DaylightUI parks the game's `ChatFrame*` windows at `alpha = 0` (`EnableMouse(false)`), renders its own message list inside `DaylightUIChatPanel` (bottom-left corner, `BACKGROUND` strata), and repositions the game's own `ChatFrameEditBox` over the footer when typing.
- **Impact on our addon:**
  - Our Shift-click item-link insertion (`UI.lua:608-609`: `hooksecurefunc("ChatEdit_InsertLink", ...)` and `hooksecurefunc(ChatFrameUtil, "InsertLink", ...)`) and hyperlink clicks (`SetItemRef` at `UI.lua:914`) remain **fully compatible** because DaylightUI preserves Blizzard's `ChatEdit_InsertLink` and `SetItemRef` flows.
  - **Rule to observe:** Never `hooksecurefunc` any DaylightUI frame's methods or `ChatFrame*` frame methods (`API.md:49`).
  - **Default placement:** Our main window defaults to `CENTER` (`860×600`), which naturally clears DaylightUI's bottom-left `API.GetFrame("chat")` and top-right `API.GetFrame("infopanel")`. On smaller viewports or ultrawide Play Areas (`Movers.lua`), clamp to screen (already set via `SetClampedToScreen(true)`).

#### Pitfall 6 (LOW–MEDIUM): Unlock Mode, Design Mode, and Saved Positions
- **How DaylightUI handles layout:** `/dui unlock` shows draggable, grid-snapping, magnet-snapping mover handles over registered frames (`Movers.lua`), saving positions as `CENTER` offsets from `UIParent:CENTER` inside DaylightUI's active profile. Design Mode is scoped to internal pieces of DaylightUI's own unit frames/action bars/CDM and does not interfere with third-party frames.
- **Compatibility guidance:**
  - Keep our own `ns.db.ui.{point,relPoint,x,y,width,height}` persistence for standalone/Default mode and direct drag-by-titlebar convenience (players expect chat windows to be draggable anytime without entering `/dui unlock`).
  - If we ever add an auxiliary pinned widget (e.g. a floating mini-status pill or toast anchor), register *that* with `me.RegisterMover(...)` so `/dui unlock` places it cleanly with grid/magnet snap. Avoid registering the main chat window as a mover if it fights free-dragging, *unless* we synchronize `me.SaveMover` on drag/resize stop (`API.md:1620`).

#### Pitfall 7 (LOW): Tooltips, Context Windows, and Third-Party Skinners (`DaylightAddonSkins`)
- **Tooltips:** DaylightUI's Rich and Simple tooltips automatically adopt plain `GameTooltip:AddLine` / `AddDoubleLine` calls ([`API.md:1628-1631`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/API.md)). Our existing tooltip calls in `UI.lua`, `Button.lua`, and `Options.lua` work cleanly without custom hooks.
- **Context-aware suggestions (`UI.lua:1476-1495`, `Collect.lua:1169-1172,1604-1613`):** Verified compatible! DaylightUI's [`Npc/Window.lua`](https://github.com/dayightt/DaylightUI/blob/d8f065ef32763b642a4c0cfbbc1d374b9ce718e3/Npc/Window.lua) holds `MerchantFrame` and `ClassTrainerFrame` on an aside holder (`Npc.ASIDE = { trainer = true, merchant = true }`) where `IsShown()`/`IsVisible()` stay `true`, and parks `QuestFrame` under a hidden parent (`Win.Follow`) where `QuestFrame:IsShown()` remains `true` while active. Because `Collect.lua:1171` checks `f:IsShown()` (not `IsVisible()`), context-aware vendor, trainer, and quest suggestions continue to work under DaylightUI without modification.
- **Double-skinning guard:** `Glowey-Glow/DaylightAddonSkins` does not currently include a pack for `ForeverAICompanion` / `ForeverAICompanionNext`. Keeping our frame cleanly themed natively via `DaylightUI.API` ensures there is no need for an external skin pack that could clash with our custom message layout.

---

## 4. Dual-Mode Architecture in Lua

### 4.1 Design Goals

1. **Authentic Default WoW Forever UI out of the box** when DaylightUI is not installed (or when the user selects `"blizzard"`).
2. **First-class DaylightUI native look** when DaylightUI (`API.major == 1`) is loaded and the user is on `"auto"` (default) or `"daylight"`—using `DaylightUI.API` directly so user font, accent, gradient, opacity, border thickness, corner radius, shadow, shell style, and motion settings are honored automatically and update live on `StyleChanged`.
3. **Strict separation of layout/behavior from visual chrome:** `UI.lua`, `Notify.lua`, and `Button.lua` should never branch `if DaylightUI then ...` inline across 40 call sites. Instead, they consume a single **`ns.Theme`** seam (tokens + widget factories).
4. **Zero-crash headless testability (`fengari`):** Must pass `npm test` in `companion/` both with `_G.DaylightUI == nil` and with mocked `DaylightUI.API` tables (`1.1`, `1.18`, `1.28`).
5. **Respect `.toc` restart invariant:** Per `UI.lua:1498`, WoW only loads `.lua` files that existed on disk at client launch. Adding `Theme.lua` to `ForeverAICompanion.toc` is ideal for the planned major UI overhaul release (since users restart/reinstall the addon bundle anyway); avoid adding unnecessary fragmented files beyond a single cohesive `Theme.lua`.

### 4.2 Mode Resolution & Override Setting

Store user preference in `ns.db.ui.theme` with three values:
- `"auto"` *(default)* — resolves to `"daylight"` when `DaylightUI.API` (`major == 1`) is loaded, else `"blizzard"`.
- `"blizzard"` — forces native WoW Forever UI even when DaylightUI is loaded (and registers our UI font objects via `me.OwnFonts(...)` if available).
- `"daylight"` — uses DaylightUI mode when `DaylightUI.API` is present; gracefully falls back to `"blizzard"` if DaylightUI is disabled/uninstalled (never crashes).

Expose switching via:
- Slash command: `/ai theme [auto|blizzard|daylight]` (and Spanish alias `/ia tema`)
- Addon settings canvas (`Options.lua`, `Esc → Options → AddOns → Forever AI Companion`)

### 4.3 Token Contract (`ns.Theme`)

```lua
-- Proposed seam: addon/ForeverAICompanion/Theme.lua (ns.Theme)
-- Mode: "blizzard" | "daylight"

-- Resolved visual tokens refreshed on Init, Persona change, and DaylightUI StyleChanged:
Theme.tokens = {
  mode          = "blizzard", -- or "daylight"
  headerH       = 64,         -- 64 in Blizzard (banner + overhang portrait), 56 in DaylightUI
  edgePad       = 12,         -- 12 in Blizzard, 16 in DaylightUI
  portraitSize  = 84,         -- 84 overhanging ring in Blizzard, 40 inset rim in DaylightUI
  portraitInHdr = false,      -- true in DaylightUI (inset inside header)
  showBanner    = true,       -- true in Blizzard (UI-DialogBox-Header), false in DaylightUI
  showTopAccent = false,      -- true in DaylightUI (2px API.PaintAccent line)

  -- Semantic colors ({ r, g, b, a })
  surfaceWindow = { 0.06, 0.055, 0.05, 0.97 },
  surfaceSide   = { 0, 0, 0, 0.45 },
  surfaceMain   = { 0, 0, 0, 0.45 },
  surfaceCard   = { 0, 0, 0, 0.55 },
  surfaceInput  = { 0, 0, 0, 0.65 },
  bubbleAi      = { 0.02, 0.02, 0.02, 0.75 },
  bubbleUser    = { 0.09, 0.27, 0.34, 0.95 }, -- persona-tinted in both modes (subtler in DaylightUI)
  bubbleError   = { 0.30, 0.07, 0.06, 0.90 },
  border        = { 0.45, 0.40, 0.33, 0.90 }, -- EDGE_DIM / cardEdge
  borderAccent  = { 0.78, 0.64, 0.38, 0.95 }, -- EDGE_GOLD / API.Accent()
  rule          = { 0.78, 0.64, 0.38, 0.35 }, -- gold divider / {1,1,1,0.06}
  rowHover      = { 1, 0.82, 0.30, 0.35 },    -- quest highlight / {1,1,1,0.06}
  rowSelected   = { 1, 0.82, 0.30, 0.75 },    -- quest highlight / accent wash

  -- Semantic text colors ({ r, g, b })
  textTitle     = { 1, 0.82, 0 },             -- GOLD / INK.VALUE
  textBody      = { 1, 1, 1 },                -- white / INK.TEXT (#f2eee6)
  textMuted     = { 0.65, 0.65, 0.65 },       -- disable / INK.LABEL (warm tan)
  textDisabled  = { 0.50, 0.50, 0.50 },       -- disable / INK.OFF
  accent        = { 1, 0.82, 0 },             -- GOLD / API.Accent()
  ok            = { 0.25, 0.95, 0.30, 1 },    -- / INK.GOOD
  warn          = { 1.00, 0.75, 0.20, 1 },    -- / INK.WARN
  bad           = { 0.95, 0.30, 0.25, 1 },    -- / INK.BAD

  -- Motion
  animate       = false,                      -- true when DaylightUI + API.MotionOn()
  openDur       = 0.22,
  closeDur      = 0.25,
  risePx        = 8,
  sinkPx        = 4,
}
```

### 4.4 Widget-Factory Seam

Each UI surface calls `ns.Theme` factories once during construction; live repaints (`Theme:ApplyToTree()` / `StyleChanged` listener) update colors, fonts, top accent lines, and shell layouts without recreating frames:

| Factory Method | Blizzard Forever Mode | DaylightUI Mode (`DaylightUI.API`) |
|---|---|---|
| `Theme:StyleWindow(frame)` | Dark base + tiled `UI-Background-Rock` + `UI-DialogBox-Gold-Border` (`26px`) | `API.Skin(frame, { window = true })` + `2px` `topLine` (`API.PaintAccent`) + `1px` `API.Rule` under header; calls `API.Skin` again on `OnSizeChanged` |
| `Theme:StylePanel(frame, kind)` | `UI-Tooltip-Border` (`12–14px`) + `EDGE_DIM`/`EDGE_GOLD` + translucent black fill | Flat fill using `API.CardColors().sidebar` / `.card` / `.list` + `1px` `cardEdge` outline (or `API.Skin(frame, { borderPx = 1, noBevel = true })`) |
| `Theme:CreateButton(parent, label, w, h, opts)` | `UIPanelButtonTemplate` (red bevel + gold text) | `API.Button(parent, label, h)` (+ `API.MainButton(btn, true)` when `opts.primary`, e.g., Send / Pick Persona) |
| `Theme:CreateCloseButton(parent, onClick)` | `UIPanelCloseButton` | `API.Close(parent, onClick)` |
| `Theme:CreateLinkButton(parent, label, w, h)` | Bare `Button` + gold `GameFontNormalSmall` → white on hover | `API.Link(parent, "small")` (or `API.Button` fallback on API `< 1.18`) |
| `Theme:CreateChip(parent, label)` | Tooltip-bordered button + `GossipGossipIcon` + quest highlight | `API.CardColors().card` rounded container with `API.Light` hover wash + accent border trace (or `API.Chip` for compact pills) |
| `Theme:CreateInput(parent, opts)` | `EditBox` inside gold-bordered `panel` | `API.Input(parent, { hint = opts.hint })` (if single-line composer matches) or styled `EditBox` with `API.Skin(..., { borderPx = 1, noBevel = true })` + accent border on focus |
| `Theme:CreateScroll(parent, name)` | `UIPanelScrollFrameTemplate` | Plain `ScrollFrame` + `API.Scroll(scrollFrame)` thin pill (falls back cleanly to `UIPanelScrollFrameTemplate` if `not API.Scroll`) |
| `Theme:CreateGrip(frame, opts)` | `UI-ChatIM-SizeGrabber-*` | `API.Grip(frame, opts)` (falls back to grabber if `not API.Grip`) |
| `Theme:CreateFontString(parent, role, sizeDelta)` | `CreateFontString` with `UI.fonts.*` / `GameFont*` | `API.Text(parent, role)` (`"title"`/`"head"`/`"body"`/`"small"`/`"tiny"`) + `tokens.text*` ink; updates automatically on `StyleChanged` |
| `Theme:CreatePortrait(parent, size, style)` | `ringedPortrait` (`MiniMap-TrackingBorder` + `UI-Minimap-Background` + mask) | Masked circular portrait + clean `1px` tinted rim (`Style.BAND` / `cardEdge`, no gold minimap ring) |
| `Theme:CreateStatusBar(parent)` | `UI-StatusBar` texture | `API.ProgressBar(parent, h)` or `API.Bar(parent)` (used for `Combat` health bar) |
| `Theme:AnimateOpen(frame)` / `AnimateClose(frame, onDone)` | Instant `Show()` / `Hide()` + `SOUNDKIT` | `0.22s` sine fade + `8px` cubic rise / `0.25s` fade + `4px` sink (snaps immediately if `not API.MotionOn()`) using the `escapeStandIn` `UISpecialFrames` pattern |
| `Theme:StyleToast(card, ok)` | `UI-Tooltip-Background` + `UI-Tooltip-Border` (gold/red) | `API.Skin(card, { window = true, borderPx = 2 })` + `2px` top status strip (`API.Accent()` / `GOOD` vs `BAD`) + `API.Fade` |

### 4.5 Live Reactivity & Theme Switching

- **When DaylightUI settings change live:** Register once via `me = API.For(ADDON_FOLDER)`:
  ```lua
  me.On("StyleChanged", function()
    if Theme:IsDaylight() then
      Theme:RefreshTokens()
      if ns.UI and ns.UI.RepaintTheme then ns.UI:RepaintTheme() end
      if ns.Notify and ns.Notify.RepaintTheme then ns.Notify:RepaintTheme() end
    end
  end)
  ```
  `API.Skin` shells and `API.Text` font strings already auto-repaint inside DaylightUI on `StyleChanged`; our `RepaintTheme()` refreshes `API.PaintAccent(topLine, 0.7)`, `API.CardColors()` panel fills, `API.Colors()` ink, bubble colors, and user-resized font deltas.
- **When the user toggles `ns.db.ui.theme` (`"auto"` ↔ `"blizzard"` ↔ `"daylight"`):** Because Blizzard templates (`UIPanelButtonTemplate`, `UIPanelScrollFrameTemplate`) and DaylightUI widgets (`API.Button`, `API.Scroll`) have different frame structures, switching between `"blizzard"` and `"daylight"` after `UI:Build()` has already run should either:
  1. **Prompt a clean `/reload`** (simplest, zero leaked frames—consistent with how DaylightUI itself handles structural mode switches like `DaylightUI/Themes.lua:192`), **or**
  2. **Hide & rebuild** the lazily constructed `UI.frame` (viable if frame names are guarded, though global frame names like `"ForeverAICompanionFrame"` cannot be freed in WoW Lua 5.1, making **save setting + apply on `/reload`** the idiomatic, zero-leak WoW pattern).

---

## 5. Unverified Internals & Newly Surfaced Fog (for Map `#16`)

Everything in sections 1–4 above was verified directly against `dayightt/DaylightUI@d8f065ef` and our own repository. The following items are **live-client / design questions** that cannot be settled purely by static source inspection:

1. **In-game visual QA of `API.Skin` + `API.Scroll` + `API.Input` inside our chat window:** DaylightUI's `API.Input` is built for single-line search/settings inputs (`Options/Widgets.lua`). Confirm live whether `API.Input` handles WoW item-link Shift-click insertion (`ChatEdit_InsertLink`) and 1000-char max length cleanly, or if our composer should keep a plain `EditBox` dressed in `API.Skin(..., { borderPx = 1, noBevel = true })` with an accent focus border.
2. **Minimap button vs. DataText UX decision (input for grilling/design `#24`):** When DaylightUI's minimap drawer is active, should Forever AI Companion (a) stay inside the drawer cleanly (fixing `b.icon`, badge inset, and `Notify` anchor), (b) also register a `DaylightUI` DataText (`me.AddDataText`) so users can pin Fizzi/Rizzik to the InfoPanel strip or bottom Data Bar, or (c) both?
3. **Persona color balance in DaylightUI mode (input for `#24`):** Should Fizzi's cyan / Rizzik's crimson remain visible on message bubbles & chooser accents while DaylightUI's `API.Accent()` owns window chrome, or should the player have an option for full class-accent monochrome in DaylightUI mode?
4. **Theme override UX (input for `#24`):** Should switching `ns.db.ui.theme` (`auto` / `blizzard` / `daylight`) live in `Options.lua` + `/ai theme` with a `/reload` prompt, and should the addon also expose a quick theme indicator in the window header?
