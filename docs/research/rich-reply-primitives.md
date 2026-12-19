> **Research snapshot, not current fact.** Written 14 Dec 2026 against WoW Forever `1.60.1` build `71346` (TOC `16001`); the live client has since moved to build `71427`. Imported unchanged from tag `archive/research/rich-reply-primitives` (commit `22baa6b`) by [#67](https://github.com/NafisAli/forever-ai-companion/issues/67).
>
> **Related:** [ADR-0010](../adr/0010-lore-native-ui-surfaces-and-dual-theme-seam.md), [ADR-0012](../adr/0012-diegetic-microcopy-and-semantic-cue-contract.md), [`ui/RichText.lua`](../../addon/ForeverAICompanion/ui/RichText.lua); research issue [#27](https://github.com/NafisAli/forever-ai-companion/issues/27); feeds [#53](https://github.com/NafisAli/forever-ai-companion/issues/53) and [#55](https://github.com/NafisAli/forever-ai-companion/issues/55).
>
> **Check against the code before relying on it.** Repo paths and line anchors below predate the module reorganisation (`addon/ForeverAICompanion/{core,ui,transport}/`, `companion/src/{acp,providers,context}/`), so many no longer resolve.

# Research: Rich Interactive Reply Primitives for WoW Forever `1.60.1`

**Ticket:** [#27](https://github.com/NafisAli/forever-ai-companion/issues/27) (`wayfinder:research`, parent [#16](https://github.com/NafisAli/forever-ai-companion/issues/16); scope fixed by [#24](https://github.com/NafisAli/forever-ai-companion/issues/24) / [ADR-0010](../adr/0010-lore-native-ui-surfaces-and-dual-theme-seam.md))
**Target client:** WoW Forever `1.60.1`, build `71346` (TOC `16001`, product flavor `wowf`, Windows-first `next` fork)
**Primary sources audited:**
- **Blizzard FrameXML for this exact build:** [`Gethe/wow-ui-source`](https://github.com/Gethe/wow-ui-source) branch `forever` at commit [`733304d`](https://github.com/Gethe/wow-ui-source/tree/733304ddcbc8d5253be566457fd2e95f59985d76) — commit message and `version.txt` both read `1.60.1 (71346)` / `1.60.1.71346`. Abbreviated below as **`FX:`** = `https://github.com/Gethe/wow-ui-source/blob/733304ddcbc8d5253be566457fd2e95f59985d76/Interface/AddOns/`. This includes `Blizzard_APIDocumentationGenerated/` (the client's own generated API docs for this build).
- **Local install** (this machine): `E:\World of Warcraft\.build.info` → `Version 1.60.1.71346`, `Product wowf`; `_forever_\.flavor.info` → `wowf`. Same build as the FrameXML commit above.
- **Installed third-party addons targeting `16001`** (`_forever_\Interface\AddOns\`): used only as *empirical corroboration* that an API is callable on Forever, never as the authority for its contract (`DaylightUI`, `DaylightUI_Chat`, `DaylightUI_Quests`, `DialogueUI`, `Auctionator`, `EnhanceQoL`, `WhatsTraining`).
- **Direct font inspection (local machine):** TTF `cmap` check on `DaylightUI\Media\fonts\{ExpresswayFree,Inter-Medium,FiraSans-Medium,Lato-Regular,AtkinsonHyperlegible-Regular}.ttf`.
- **warcraft.wiki.gg** (de-facto API reference): [Hyperlinks](https://warcraft.wiki.gg/wiki/Hyperlinks), [UI escape sequences](https://warcraft.wiki.gg/wiki/UI_escape_sequences), [API:C_Map.SetUserWaypoint](https://warcraft.wiki.gg/wiki/API:C_Map.SetUserWaypoint), [API:C_QuestLog.GetTitleForQuestID](https://warcraft.wiki.gg/wiki/API:C_QuestLog.GetTitleForQuestID), [API:GetQuestLink](https://warcraft.wiki.gg/wiki/API:GetQuestLink).
- **TomTom's own pages:** [CurseForge project](https://www.curseforge.com/wow/addons/tomtom), [CurseForge source page](https://www.curseforge.com/wow/addons/tomtom/source), [WoWInterface](https://www.wowinterface.com/downloads/info7032-TomTom.html). (Source repo itself unreachable — see §7.)
- **Repo:** [`addon/ForeverAICompanion/UI.lua`](../../addon/ForeverAICompanion/UI.lua), [`Collect.lua`](../../addon/ForeverAICompanion/Collect.lua), [`companion/src/prompt.js`](../../companion/src/prompt.js), [`docs/adr/0005-windows-uplink-transport-strategy.md`](../adr/0005-windows-uplink-transport-strategy.md), `probe-lab/results-run1/SavedVariables-latest.lua` (API dump, main checkout only).

---

## Executive Summary

1. **WoW Forever `1.60.1` is a *mainline-family* client, not a Classic Era build.** Its FrameXML loads `[Family]` = `Mainline\` files plus `[Game]` = `Camelot\` overrides (`AllowLoadGameType camelot`; `WOW_PROJECT_CAMELOT` is the project ID). The modern retail API surface — `C_Map` user waypoints, `C_SuperTrack`, `C_Spell`, `C_Item`, `C_QuestLog.GetTitleForQuestID`, `LinkUtil`, `addon:` hyperlinks, even Midnight's `issecretvalue` — is **present in this build's generated API docs**. "Classic Era `11509`" behaviour is the wrong mental model; do not reason from it.
2. **Every primitive in #27's scope is implementable with confirmed `1.60.1` APIs.** Items/spells/quests have synchronous lookups plus async load events (`GET_ITEM_INFO_RECEIVED`/`ITEM_DATA_LOAD_RESULT`, `SPELL_DATA_LOAD_RESULT`, `QUEST_DATA_LOAD_RESULT`); native map pins use `UiMapPoint.CreateFromCoordinates` → `C_Map.SetUserWaypoint` → `C_SuperTrack.SetSuperTrackedUserWaypoint(true)`, with the in-world `SuperTrackedFrame` marker present in this build.
3. **Wire convention: extend `{{item:ID|Name}}` to a single `{{kind:…}}` family** — `spell`, `quest`, `way`, `b`, `h`, and a block-form `macro`. The addon never trusts model-emitted `|` escapes (existing `escape()` doubles them); it only emits escapes it built itself from client-returned data.
4. **Coordinates should be our own `addon:` hyperlink, not a hand-built `worldmap:` link.** `addon:` links are local-only (cannot leak into chat), route through `LinkUtil` without Blizzard handling, and let one click drive *TomTom if loaded, else native pin*. Native `worldmap:` links require a waypoint to already be set to obtain them (`C_Map.GetUserWaypointHyperlink`).
5. **Structure (bold/headings) should come from the model as markdown-lite and be normalized companion-side into tokens.** `cleanAnswer()` already strips `**`, `#`, and code fences; rather than fight the model's markdown habit in the prompt, convert it to `{{b:}}`/`{{h:}}` in the companion, so the addon parses one token grammar only — **protecting `{{macro}}` blocks first** (so `#showtooltip` is never stripped or turned into a heading) and **never wrapping `{{...}}` tokens inside `{{b:}}`/`{{h:}}`** (avoiding broken nesting).
6. **Macros: render a block with a "Copy" link that opens the existing copy box with only the macro body highlighted.** Programmatic `CopyToClipboard()` is `ADDON_ACTION_FORBIDDEN` for third-party addons on this client (ADR-0005), and `CreateMacro` must never be called. Validate ≤ 255 chars (the client's own `MacroFrameText letters="255"`).
7. **Dual-theme alignment (ADR-0010 / #26):** bold-as-gold (`#ffd200`) matches both Blizzard's `NORMAL_FONT_COLOR` and DaylightUI's `Style.INK.MONEY` while respecting #26's rule ("persona colour stays off text"); pull inline emphasis/link hex codes from `ns.Theme` so both Theme Modes stay decoupled. Setting a native pin + super-tracking also drives `DaylightUI_Quests`'s on-screen arrow automatically when TomTom is absent.
8. **Biggest gaps are data, not APIs:** the character JSON exposes `itemId` and quest `id`, but **no spell IDs and no `uiMapID` on quest waypoints** — the model can only emit IDs it saw, so `Collect.lua` should add `spellId` and `mapId` (see §8).

---

## 1. What client is "WoW Forever `1.60.1`"?

| Evidence | Value | Source |
|---|---|---|
| Addon TOC | `## Interface: 16001` | [`ForeverAICompanion.toc`](../../addon/ForeverAICompanion/ForeverAICompanion.toc) |
| Installed build | `1.60.1.71346`, product `wowf` | `E:\World of Warcraft\.build.info`, `_forever_\.flavor.info` |
| Probe API dump | `version = "1.60.1"`, `build = "71139"`, `toc = 16001`, `issecretvalue = function`, `C_Clipboard = nil` | `probe-lab/results-run1/SavedVariables-latest.lua:580-635` (main checkout) |
| FrameXML mirror | branch `forever`, head `1.60.1 (71346)`; history `70888 → 71346` all labelled `1.60.1` | `gh api repos/Gethe/wow-ui-source/commits?sha=forever` |
| Load family | Files tagged `[AllowLoadGameType mainline]` load unless also `[ExcludeLoadGameType camelot]`; `camelot` gets its own `[Game]` overrides | `FX:Blizzard_UIPanels_Game/Blizzard_UIPanels_Game.toc:27-56` (e.g. line 44: `[Family]\CharacterFrame.lua [AllowLoadGameType mainline] [ExcludeLoadGameType camelot]`) |
| Project ID used by Forever addons | `WOW_PROJECT_CAMELOT` ("Camelot … will be renamed to Forever"); Auctionator treats it as retail | `_forever_\Interface\AddOns\DialogueUI\Initialization.lua:246-247`, `Auctionator\Source\Constants\Main.lua:56-57` |

**Conclusion:** `1.60.1` = vanilla-era *content* on the **modern mainline engine and FrameXML** (with `Camelot` overrides). This is consistent with the repo's own knowledge base ("Uses the modern client (interface 1.60, interface number 16001)", [`companion/knowledge-builtin/wow-forever.md:14`](../../companion/knowledge-builtin/wow-forever.md)). APIs below are marked **confirmed** when they appear in this build's `Blizzard_APIDocumentationGenerated` or are called unguarded by this build's FrameXML; "Classic Era `11509`" availability is irrelevant and not used as evidence.

---

## 2. How replies render today (baseline)

- **One `FontString` per message** inside a `Frame` with hyperlinks enabled: `box:SetHyperlinksEnabled(true)`; `OnHyperlinkClick → SetItemRef(link, text, button, self)`; `OnHyperlinkEnter → GameTooltip:SetHyperlink(link)` (both `pcall`ed) — [`UI.lua:911-927`](../../addon/ForeverAICompanion/UI.lua#L911-L927). Word wrap on, `SetSpacing(3)`, width capped at 78 % of the pane.
- **Escaping:** all model text goes through `escape()` which doubles every `|` → `||` ([`UI.lua:90-93`](../../addon/ForeverAICompanion/UI.lua#L90-L93)). This already neutralizes any raw `|H`/`|T`/`|c`/`|K` the model emits. Player questions keep real chat links via `withLinks()`, which also understands `|cnIQn:` colour prefixes ([`UI.lua:97-118`](../../addon/ForeverAICompanion/UI.lua#L97-L118)).
- **Item tokens:** `ITEM_TOKEN = "{{item:(%d+)|(.-)}}"`; `C_Item.GetItemInfo(id)` → link only if the client name matches the token name (normalized), else plain name; if not cached, `C_Item.RequestLoadItemDataByID` + re-render on `GET_ITEM_INFO_RECEIVED` (0.3 s debounce) — [`UI.lua:119-179`](../../addon/ForeverAICompanion/UI.lua#L119-L179).
- **Plain projections:** `UI.PlainAnswer` → `[Name]` for the copy window and notifications ([`UI.lua:161-164`](../../addon/ForeverAICompanion/UI.lua#L161-L164)); companion `plainAnswer()` does the same for the app window, logs and `watcher.js` events ([`prompt.js:205-209`](../../companion/src/prompt.js#L205-L209)).
- **Copy box:** `UI:ShowCopy(text, heading)` — multi-line `EditBox` in a scroll frame, focused and `HighlightText()`ed for Ctrl+C ([`UI.lua:1414-1466`](../../addon/ForeverAICompanion/UI.lua#L1414-L1466)).
- **Companion sanitizer:** `cleanAnswer()` strips code fences, `**bold**`, `__x__`, `` `code` ``, `#` headings, markdown links/URLs, emoji, and hard-caps at 3,500 chars ([`prompt.js:212-231`](../../companion/src/prompt.js#L212-L231)). **Any new syntax must survive this function** — `{{…}}` does (no rule touches braces); fenced code and `**` do not.
- **Prompt today:** "Plain text: no markdown, no bold, no headings … lists use lines starting with `- `"; items as `{{item:ITEMID|Name}}` only for ids present in the JSON ([`prompt.js:105-111`](../../companion/src/prompt.js#L105-L111)).

---

## 3. Hyperlink mechanics in `1.60.1` (FrameXML)

- **`SetItemRef(link, text, button, frame)`** is the global click router: it calls `LinkUtil.ProcessLink`; if no registered handler claims the link type it falls through to `HandleModifiedItemClick` (modified click) or `ItemRefTooltip:ItemRefSetHyperlink(link)` — `FX:Blizzard_UIPanels_Game/Mainline/ItemRef.lua:6-27`. `ItemRef.lua` is loaded for Forever (`[Family]\ItemRef.lua`, untagged, `Blizzard_UIPanels_Game.toc:145-148`).
- **`LinkTypes`** in this build include `AddOn = "addon"`, `Item = "item"`, `Spell = "spell"`, `WorldMapWaypoint = "worldmap"` (no `Quest` entry — quest links take the tooltip fall-through) — `FX:Blizzard_SharedXML/LinkUtil.lua:1-61`. `LinkUtil.FormatLink(type, text, …)` builds `|Htype:a:b|htext|h` (`LinkUtil.lua:63-74`).
- **`addon:` links** are handled by `EventRegistry:TriggerEvent("SetItemRef", link, text, button, frame)` with the comment `-- local links only` — `FX:Blizzard_UIPanels_Game/Shared/ItemRefHandlersShared.lua:279-282`. Wiki: format `addon : name : data`, "local-only and cannot be sent in chat messages", added in 10.1.0 ([Hyperlinks#addon](https://warcraft.wiki.gg/wiki/Hyperlinks#addon)). Live `1.60.1` corroboration: `DaylightUI_Chat\Links.lua:9,21,332` uses `addon:DaylightUI:url:<url>` in production on Forever.
- **Hover tooltips (`GameTooltip:SetHyperlink`):** `DaylightUI_Chat\LinkTips.lua:14-15,76` corroborates the link types `GameTooltip:SetHyperlink` supports on Forever (`item`, `spell`, `enchant`, `quest`, `talent`, `achievement`, `currency`, `instancelock`, `unit`) — notably excluding `addon` and `worldmap`. Our `OnHyperlinkEnter` must therefore intercept `addon:<ADDON_ID>:` links and populate `GameTooltip:AddLine(...)` directly rather than calling `SetHyperlink`.
- **`worldmap:` links** are handled natively: `C_Map.GetUserWaypointFromHyperlink(link)` → `C_Map.SetUserWaypoint` → `OpenMapToUserWaypoint()` — `FX:Blizzard_UIPanels_Game/Mainline/ItemRefHandlers.lua:219-224`. Format per wiki: `|cffffff00|Hworldmap:uiMapID:x:y|h[|A:Waypoint-MapPin-ChatIcon:13:13:0:0|a Map Pin Location]|h|r`, x/y "multiplied by 10000" ([Hyperlinks#worldmap](https://warcraft.wiki.gg/wiki/Hyperlinks#worldmap)); FrameXML only ever obtains it from C (`C_Map.GetUserWaypointHyperlink()`, e.g. `FX:Blizzard_WorldMap/Blizzard_WorldMap.lua:738`), so the exact payload is **wiki-sourced, not source-verified**.
- **`USER_WAYPOINT_UPDATED` synchronous taint trap:** In `FX:Blizzard_APIDocumentationGenerated/MapDocumentation.lua`, `USER_WAYPOINT_UPDATED` is marked `SynchronousEvent = true`. `DaylightUI_Quests\Route.lua:119-123` documents the live Forever consequence: calling `C_Map.SetUserWaypoint` while `WorldMapFrame:IsShown()` creates the map's pin under tainted execution, causing subsequent Shift-click sharing on that pin to fail with `ADDON_ACTION_FORBIDDEN` (`CopyToClipboard`). When the World Map is closed (the common case when reading the companion), `SetUserWaypoint` runs cleanly; when the map is already open, either accept immediate visual feedback with that Shift-click-on-pin caveat or defer until map close (not recommended on an explicit click where the player expects to see the pin right away).
- **Link colours** (`GetFixedLink`, `ItemRef.lua:29-79`): quest and worldmap → `|cffffff00` (yellow); `NORMAL_FONT_COLOR` = `ffd200` (comment on line 57). `GetFixedLink` has no `"spell"` branch because `C_Spell.GetSpellLink` already returns a client-colored link (`|cff71d5ff…|r`, [Hyperlinks#spell](https://warcraft.wiki.gg/wiki/Hyperlinks#spell)); prefer the client-returned link from `C_Spell.GetSpellLink` rather than hard-coding.
- **`Frame:SetHyperlinksEnabled`** is documented with `IsProtectedFunction = true` in this build — `FX:Blizzard_APIDocumentationGenerated/SimpleFrameAPIDocumentation.lua:1341-1349`. It nevertheless works on insecure addon frames in practice: our own bubble does it today and Forever-targeted addons call it unguarded (`DaylightUI_Chat\Box.lua:1310`, `DialogueUI\Code\Dialogue\UITemplates.lua:246`, `EnhanceQoLChatSocial\ChatIM\UI.lua:1672`). **Unverified:** whether it is blocked *in combat* on an insecure frame — keep the `pcall` and enable hyperlinks at frame creation, which already happens out of the reply path.
- **Escape sequences** (wiki [UI escape sequences](https://warcraft.wiki.gg/wiki/UI_escape_sequences)): `||` escapes a pipe; `|cAARRGGBB…|r`, `|cnNAME:…|r` (10.0.0+), `|cnIQn:…|r` (11.1.5+), `|T…|t`, `|A:…|a`, `|n` ("if the widget supports it"), `|K…|k`, grammar `|1`–`|7`, `|W…|w` no-wrap hint. "Any invalid escape sequences will be displayed as-is or is otherwise undefined behavior" — **so the addon must never pass model-authored `|` through unescaped.**

---

## 4. Per-primitive API table

`✅ confirmed` = present in `1.60.1 (71346)` generated API docs or called unguarded by this build's FrameXML. `🟡 corroborated` = documented, plus called by a `16001` addon, but behaviour not observed by us. `❓ unverified` = not established for this build.

| Primitive | Token (wire) | Client API(s) | Validation | Fallback (degrades to) | `1.60.1` availability |
|---|---|---|---|---|---|
| **Item link** (existing) | `{{item:ID\|Name}}` | `C_Item.GetItemInfo(id)` → `name, link` (`ItemDocumentation.lua:626`); `C_Item.RequestLoadItemDataByID` (`:1710`); events `GET_ITEM_INFO_RECEIVED` (`:1815`), `ITEM_DATA_LOAD_RESULT(itemID, success)` (`:1857`); `C_Item.DoesItemExistByID` (`:146`); `Item:CreateFromItemID` + `ContinueOnItemLoad` (`Blizzard_ObjectAPI/Mainline/Item.lua:40,330`) | ID integer; client name == token name (normalized); `DoesItemExistByID` false → never a link | escaped `Name`; while loading, `Name` then re-render on event | ✅ |
| **Spell link** | `{{spell:ID\|Name}}` (preferred) / `{{spell:Name}}` (name-only) | `C_Spell.GetSpellName(id)` (`SpellDocumentation.lua:518`), `C_Spell.GetSpellLink(id)` (`:449`), `C_Spell.DoesSpellExist(idOrName)` (`:46`), `C_Spell.GetSpellInfo(idOrName)` (`:416`, returns `SpellInfo { name, iconID, originalIconID, castTime, minRange, maxRange, spellID }`), `C_Spell.RequestLoadSpellData` (`:1012`) + `SPELL_DATA_LOAD_RESULT(spellID, success)` (`:1120`) | ID form: `GetSpellName(id)` == Name. Name form: `GetSpellInfo(Name)` returns `info.spellID` → then `GetSpellLink(info.spellID)` | escaped `Name` | ✅ APIs. ❓ whether name lookup resolves *unlearned* spells (retail historically only resolves spellbook names). Global `GetSpellInfo`/`GetSpellLink` **not** shimmed in `Blizzard_DeprecatedSpellScript` — use `C_Spell` only. |
| **Quest link** | `{{quest:ID\|Title}}` | `GetQuestLink(questID)` (C global, called unguarded by `Blizzard_ChatFrameBase/Shared/ChatFrameUtil.lua:632`; wiki: "nil … if not currently in the player's quest log"); `C_QuestLog.GetTitleForQuestID` (`QuestLogDocumentation.lua:668`); `C_QuestLog.RequestLoadQuestByID` (`:1219`) + `QUEST_DATA_LOAD_RESULT(questID, success)` (`:1338`); `QuestEventListener` (`Blizzard_ObjectAPI/Mainline/AsyncCallbackSystem.lua:112`) | `GetTitleForQuestID(id)` == Title (normalized) | escaped `Title`; while loading, `Title` then re-render | ✅ APIs. ❓ Tooltip/click for a **hand-built** `|Hquest:ID:-1|h` link of a quest *not* in the log (only `GetQuestLink` output is source-backed, and it is nil off-log). |
| **Coordinates / map pin** | `{{way:MAP\|X,Y}}` or `{{way:MAP\|X,Y\|Label}}` (`MAP` = uiMapID or zone name; `X,Y` = 0–100) | `UiMapPoint.CreateFromCoordinates(mapID, x01, y01)` (`Blizzard_ObjectAPI/Mainline/UiMapPoint.lua:3`, toc line 14 `[AllowLoadGameType mainline]`); `C_Map.CanSetUserWaypointOnMap` (`MapDocumentation.lua:11`), `C_Map.SetUserWaypoint → wasSet` (`:599`), `C_Map.ClearUserWaypoint`, `HasUserWaypoint`, `GetUserWaypointHyperlink` (`:480`); `C_SuperTrack.SetSuperTrackedUserWaypoint(bool)` (`SuperTrackManagerDocumentation.lua:169`); in-world marker `SuperTrackedFrame` supports `Enum.SuperTrackingType.UserWaypoint` (`Blizzard_QuestNavigation/SuperTrackedFrame.lua:221-226`); `OpenMapToUserWaypoint()` (`Blizzard_WorldMap/Blizzard_WorldMap.lua:1482`); map resolution via `C_Map.GetMapInfo` (`:312`), `C_Map.GetMapChildrenInfo` (`:198`) | MAP resolves to exactly one uiMapID; `0 < X,Y ≤ 100`; `CanSetUserWaypointOnMap(id)`; `SetUserWaypoint` returned `true` | escaped `"Zone X, Y"` text (no link) | ✅ APIs (wiki infobox also lists `+ 1.60.1` for forever). 🟡 Behaviour: EnhanceQoL (`16001`-only TOC) calls `CanSetUserWaypointOnMap`/`UiMapPoint.CreateFromCoordinates`/`SetUserWaypoint`/`SetSuperTrackedUserWaypoint(true)` unguarded (`EnhanceQoL\General\functions.lua:2700-2710`); `DaylightUI_Quests\Route.lua:149-154` & `Arrow.lua:142-143` also drive DaylightUI's directional arrow from `SetUserWaypoint` + `SetSuperTrackedUserWaypoint(true)` (note `USER_WAYPOINT_UPDATED` taint when `WorldMapFrame` is open). ❓ Which Forever maps reject waypoints (instances, cities?). |
| **TomTom waypoint** | (same `{{way:…}}` token; click-time choice) | `TomTom:AddWaypoint(uiMapID, x01, y01, { title=, from=, persistent=false, minimap=true, world=true, crazy=true })` | `_G.TomTom` and `TomTom.AddWaypoint` are functions | native pin (row above) | 🟡 TomTom `v4.5.0-release` (2026-12-02) lists "WoW Forever (1.60.1)" ([WoWInterface](https://www.wowinterface.com/downloads/info7032-TomTom.html), [CurseForge](https://www.curseforge.com/wow/addons/tomtom)). ❓ Signature not read from TomTom source (repo unreachable); call shape above is from `WhatsTraining\Waypoint.lua:85-98` (TOC `20506, 16001, 11509`), x/y passed as `/100` fractions. |
| **Macro block** | `{{macro\|Label}}` … `{{/macro}}` (block, own lines) | **None at runtime** beyond our own copy box `UI:ShowCopy`. Never `CreateMacro`/`EditMacro`. `CopyToClipboard()` is `ADDON_ACTION_FORBIDDEN` for third-party addons on this client ([ADR-0005](../adr/0005-windows-uplink-transport-strategy.md)); `C_Clipboard = nil` (probe dump) | Body ≤ 255 chars (client macro editor `letters="255"`, `FX:Blizzard_MacroUI/Blizzard_MacroUI.xml:123`); every line starts with `/` or `#`; **no `\|` in body**; ≤ 3 blocks per reply | body lines as plain escaped text, no Copy link | ✅ (copy-box path is existing, shipped code) |
| **Bold-as-gold** | `{{b:text}}` (inline) | FontString colour escape `\|cffffd200…\|r` (`NORMAL_FONT_COLOR` = `ffd200`, `ItemRef.lua:57`) | `text` non-empty, no `{{`, ≤ 80 chars | escaped `text` uncoloured | ✅ (`\|c…\|r` is engine-level) |
| **Heading** | `{{h:text}}` alone on a line | Same gold escape (optionally a blank line before) — one FontString can't change font size per span | own line; ≤ 60 chars | escaped `text` | ✅ |
| **Bullets / numbered steps** | Line prefix `- ` / `1. ` (unchanged plain text) | Plain text; optional `•` substitution and gold step number (`\|cffffd200 1.\|r`) | Line-start only | literal `- ` / `1. ` | ✅ plain text. ❓ hanging indent: `FontString:SetIndentedWordWrap` exists (`SimpleFontStringAPIDocumentation.lua:550`) but applies to the whole FontString, not per line. ❓ `•` glyph coverage in every locale font (keep `- ` as fallback). |

Line references in the table are relative to `FX:Blizzard_APIDocumentationGenerated/` unless another path is given.

---

## 5. Proposed token grammar

One family, `{{kind:…}}`, consistent with today's `{{item:ID|Name}}`: **machine key first, human text last**, `|` as the field separator (never rendered — the whole token is consumed before escaping).

```ebnf
answer      = { line , "\n" } ;
line        = macro-block | heading | text-line ;
text-line   = [ list-prefix ] , { inline | plain-char } ;
list-prefix = "- " | digit , { digit } , ". " ;              (* line start only *)

inline      = item | spell | quest | way | bold ;
item        = "{{item:" , id , "|" , name , "}}" ;           (* existing, unchanged *)
spell       = "{{spell:" , [ id , "|" ] , name , "}}" ;
quest       = "{{quest:" , id , "|" , name , "}}" ;
way         = "{{way:" , map , "|" , coord , "," , coord , [ "|" , name ] , "}}" ;
bold        = "{{b:" , short-text , "}}" ;

heading     = "{{h:" , short-text , "}}" ;                   (* whole line *)
macro-block = "{{macro" , [ "|" , name ] , "}}" , "\n" ,
              macro-line , { "\n" , macro-line } , "\n" ,
              "{{/macro}}" ;                                  (* open/close on own lines *)
macro-line  = ( "/" | "#" ) , { char - "|" } ;

id          = digit , { digit } ;                            (* 1..10 digits *)
map         = id | zone-name ;
coord       = digit , { digit } , [ "." , digit ] ;           (* 0 < v <= 100, ≤1 decimal *)
name        = { char - ( "|" | "{" | "}" | "\n" ) } ;          (* 1..80 chars *)
zone-name   = name ;
short-text  = name ;
```

Rules that keep it safe and cheap in Lua 5.1:
- **No nesting.** `{{b:{{item:…}}}}` is invalid; inner `{{` makes the outer token malformed → plain text. (Lua patterns can't balance; a single non-greedy `{{(%a+):?(.-)}}` scan with a `[^{}\n]` body is enough.)
- **Tokens never span lines** except the explicit macro block (its open/close markers are themselves single-line tokens).
- **`|` inside a token is a separator only.** Any `|` outside tokens is model text and goes through `escape()` (`|` → `||`).
- **Render escapes are addon-built only:** item/spell/quest links come verbatim from `C_Item.GetItemInfo` / `C_Spell.GetSpellLink` / `GetQuestLink` (or are assembled from IDs the client just validated); colours are constants. Nothing from the token body is concatenated into an escape except validated digits and the escaped display name.
- **Coordinates link** (addon-built, local-only): `|cffffff00|Haddon:<ADDON_ID>:way:<uiMapID>:<x×10000>:<y×10000>|h[<escaped label>]|h|r`, where `<ADDON_ID>` is the centralized fork identity (ADR-0006 — `ForeverAICompanionNext` at install time, never hard-coded). Our bubble's `OnHyperlinkClick` handles `addon:<ADDON_ID>:` links itself **before** falling back to `SetItemRef`, so other addons' `SetItemRef` listeners never see them; `OnHyperlinkEnter` shows our own tooltip ("Click: map pin · TomTom arrow if installed") instead of `GameTooltip:SetHyperlink`, which cannot render `addon:` links.
- **Click behaviour for `way`:** if `TomTom.AddWaypoint` exists → TomTom (arrow); else `CanSetUserWaypointOnMap` → `SetUserWaypoint(UiMapPoint.CreateFromCoordinates(id, x/100, y/100))` → `C_SuperTrack.SetSuperTrackedUserWaypoint(true)` (which drives both Blizzard's `SuperTrackedFrame` marker and `DaylightUI_Quests`'s directional arrow). Shift-click can additionally insert a *native* pin link via `ChatFrameUtil.InsertLink(C_Map.GetUserWaypointHyperlink())`, **only when a chat editbox is already active** — never call `ChatFrame_OpenChat` from addon code (`DaylightUI_Quests\Clicks.lua:87-96` notes that opening chat from addon code taints the editbox). Opening the map (`OpenMapToUserWaypoint`) should be optional/out-of-combat (`C_Map.OpenWorldMap` is `HasRestrictions = true`, `MapDocumentation.lua`).
- **Macro "Copy":** an inline `|Haddon:<ADDON_ID>:copy:<n>|h[Copy]|h` after the label (or a real button if blocks get their own FontString later) → `UI:ShowCopy(body, label)`. The bubble's existing whole-answer Copy stays.
- **Dual-Theme styling (`ns.Theme` seam, ADR-0010 / #26):**
  - Keep inline color hexes behind `ns.Theme` tokens rather than hard-coding them in `UI.lua`, and obey #26's finding that **persona colour stays off reply text**.
  - Bold/heading gold (`#ffd200`) harmonizes with both Blizzard's `NORMAL_FONT_COLOR` (`ItemRef.lua:57`) and DaylightUI's `Style.INK.MONEY` (`{ 1, 0.82, 0 }`, `DaylightUI\Style.lua:557`).
  - Local action links (`[Copy]`): `#7fb4e6` soft blue in `daylight` mode (matching `DaylightUI_Chat\Links.lua:20`) and `#ffd200` / `#7fb4e6` in `blizzard` mode; coordinates stay `#ffff00` (`|cffffff00`) to match native map pins (`GetFixedLink`, `ItemRef.lua:71`).
  - Bullet glyph `•` (`U+2022`) and `·` (`U+00B7`) are verified present in `DaylightUI`'s shipped fonts (`ExpresswayFree.ttf`, `Inter-Medium.ttf`, `FiraSans-Medium.ttf`, `Lato-Regular.ttf`, `AtkinsonHyperlegible-Regular.ttf`) via direct TTF `cmap` check; keeping `- ` on the wire and optionally rendering `• ` (with `- ` fallback) is safe in English/Latin clients.

---

## 6. Degradation rules

| Situation | Bubble render | `PlainAnswer` / companion `plainAnswer` |
|---|---|---|
| Unknown `kind` (`{{foo:…}}`) | Last `\|`-field if any, else body, escaped; braces dropped | same text |
| Malformed / unclosed `{{…` (incl. 3,500-char truncation mid-token) | Literal, escaped | literal |
| item/spell/quest ID ≠ client name | Escaped name, no link (never "wrong item") | `[Name]` |
| item/spell/quest not yet cached | Escaped name now; request load; re-render on `GET_ITEM_INFO_RECEIVED`/`ITEM_DATA_LOAD_RESULT`/`SPELL_DATA_LOAD_RESULT`/`QUEST_DATA_LOAD_RESULT` (one shared debounced watcher, like today's) | `[Name]` |
| load result `success = false` / `DoesItemExistByID` false | Escaped name, stop retrying | `[Name]` |
| `way` map unresolved/ambiguous, coord out of range, `CanSetUserWaypointOnMap` false | `Zone X, Y` plain (no link) | `Zone X, Y` |
| `way` click: `SetUserWaypoint` returns false | Status line "Can't pin that here" | — |
| Macro invalid (> 255, contains `\|`, line not `/`/`#`, > 3 blocks) | Body lines as plain text, no Copy | body lines |
| `{{b:}}`/`{{h:}}` invalid | Escaped text, uncoloured | text |
| Raw `\|H`, `\|T`, `\|c`, `\|K`, `\|n` from the model | Shown literally (doubled by `escape()`) | literal |

Both projections must stay in lock-step: `UI.PlainAnswer` (Lua) and `plainAnswer()` (JS, used by the app window, logs and `watcher.js` events) need the same table, with a shared fixture in `companion/test/` (the existing `send.test.js:1114` harness already runs `RenderAnswer`/`PlainAnswer` through fengari).

---

## 7. TomTom API surface

- **Official source:** CurseForge says "The project's source code is available using Git" with `git clone https://repos.curseforge.com/wow/tomtom tomtom` ([source page](https://www.curseforge.com/wow/addons/tomtom/source)); that host returned **HTTP 404**, and the former GitHub repo is gone. **TomTom.lua was not read.**
- **Release & Forever support:** `v4.5.0-release`, 2026-12-02; WoWInterface "Compatibility … WoW Forever (1.60.1)"; CurseForge lists a Forever flavor file ([WoWInterface](https://www.wowinterface.com/downloads/info7032-TomTom.html), [CurseForge](https://www.curseforge.com/wow/addons/tomtom)).
- **Documented on those pages:** `/way` (alias `/tway`, since `/way` collides with Cartographer) with `/tway [zone] x y [desc]`, coordinates in 0–100; `AddWaypoint` "accepts `source` as another name for `from`" (v4.4.0-beta changelog); public callbacks `TomTom.RegisterCallback(owner, event, handler)` for `WaypointAdded`, `WaypointRemoved`, `ArrowTargetChanged`, …; `TomTom:SuppressFeature(owner, feature)`.
- **Corroborated call shape** (Forever addon `WhatsTraining\Waypoint.lua:85-98`): `TomTom:AddWaypoint(uiMapId, x/100, y/100, { title, from = addonName, persistent = false, minimap = true, world = true, crazy = true })`, availability check `_G.TomTom and TomTom.AddWaypoint`.
- **Recommendation:** use exactly that shape, behind `type(TomTom) == "table" and type(TomTom.AddWaypoint) == "function"` and a `pcall`; fall back to the native pin on error. Do **not** use `SlashCmdList` to drive `/way` (fragile, and EnhanceQoL registers its own `/way` when TomTom is absent — `EnhanceQoL\General\functions.lua:2715-2719`).

---

## 8. Prompt guidance (what `prompt.js` must say)

Replace the current "Plain text: no markdown…" / item bullets in `FORMAT` with a compact, example-led block. Recommended wording (English-first per AGENTS.md; `es`/`de` on upstream extraction):

1. **Links (only with IDs from the JSON):** "Items `{{item:ITEMID|Name}}`, spells `{{spell:SPELLID|Name}}`, quests `{{quest:QUESTID|Title}}` — id and name exactly as in the JSON. Never invent or guess an id; if it is not in the JSON write the plain name. At most once per thing." (Keeps today's proven rule; the existing item instruction already works.)
2. **Coordinates:** "Give every coordinate as `{{way:ZONE|X,Y}}` or `{{way:ZONE|X,Y|Label}}` with X,Y from 0 to 100 (one decimal), e.g. `{{way:Elwynn Forest|42.1,65.9|Goldshire}}`. Use the zone's in-game name in the player's language, or a `mapId` from the JSON." — This also replaces today's prose instruction to include coordinates.
3. **Macros:** "Only when the player asks for a macro: put it between `{{macro|Name}}` and `{{/macro}}` lines, each line starting with `/` or `#`, at most 255 characters, no `|` characters."
4. **Structure:** allow markdown-lite (`- ` bullets, `1. ` steps, `**bold**` for a few key names, one `## Heading` line for long route answers). The **companion** then converts `**x**` → `{{b:x}}` and `## x` → `{{h:x}}` inside `cleanAnswer()` (instead of stripping them), so the wire carries tokens only and the addon never parses markdown. Models emit markdown reliably; asking them to emit `{{b:}}` fights training and is unnecessary.
   - **Critical `cleanAnswer()` ordering & edge-case guards:**
     1. **Extract and shield `{{macro...}}...{{/macro}}` blocks FIRST** before any markdown/prose regex runs — today's `.replace(/^#{1,6}\s*/gm, '')` and whitespace/punctuation rules in [`prompt.js:212-231`](../../companion/src/prompt.js#L212-L231) would otherwise strip `#showtooltip` (or convert it into `{{h:showtooltip}}`) and mangle macro spacing. Also require whitespace after `#` (`^#{1,3}\s+`) for headings so `#showtooltip` outside a macro can never become a heading.
     2. **Never nest tokens:** only convert `**([^{}\n*]+)**` → `{{b:$1}}` and `^#{1,3}\s+([^{}\n]+)$` → `{{h:$1}}` when the span contains no `{{`/`}}`. If the model writes `**{{item:1234|Sword}}**`, strip the `**` and preserve `{{item:1234|Sword}}` intact instead of emitting malformed nested `{{b:{{item:...}}}}`.
     3. **Token-boundary truncation:** when enforcing the 3,500-char cap, cut *before* any open `{{...` or `{{macro}}...{{/macro}}` block so truncation never leaves half a token or an unclosed macro on the wire.
5. **Never** emit raw `|` escape codes, URLs or real WoW link strings (they will be shown literally).
6. Keep a short "self-check" sentence: "Every `{{` must close with `}}` on the same line."

Snapshot changes that make the tokens usable (code follow-ups, not done here):
- `Collect.lua` `spot()` should add `mapId` to quest `waypoint`/`where` spots ([`Collect.lua:825-829`](../../addon/ForeverAICompanion/Collect.lua#L825-L829)); `position()` already has `mapId` ([`:732-760`](../../addon/ForeverAICompanion/Collect.lua#L732-L760)).
- Spellbook/talents/pet abilities are emitted as **names only** ([`Collect.lua:583, 602`](../../addon/ForeverAICompanion/Collect.lua#L583)); add `spellId` where cheap, otherwise only `{{spell:Name}}` is possible.
- Quests already carry `id` ([`:904`](../../addon/ForeverAICompanion/Collect.lua#L904)).
- Companion `cleanAnswer()` must apply the three guards above, and `plainAnswer()` must learn every kind (matching `UI.PlainAnswer` via a shared test fixture).

---

## 9. Zone-name → uiMapID resolution (for `{{way:Zone|…}}`)

There is no `C_Map` "lookup by name" in this build's `MapDocumentation.lua`. Build an index once per session: derive the root map at runtime by walking `parentMapID` up from `C_Map.GetBestMapForUnit("player")` to `Enum.UIMapType.World (1)` / `Cosmic (0)` (corroborated by `DaylightUI_Quests\Data.lua:335-360` and matching `Collect.lua`'s existing continent walk), then call `C_Map.GetMapChildrenInfo(rootMapID, nil, true)` and index by normalized `C_Map.GetMapInfo(id).name` (localized — matches the player's client language, which is also what the prompt asks the model to write). Passing `nil` for `mapType` ensures cities and sub-areas are captured alongside open zones; when multiple maps share a name, prefer `Enum.UIMapType.Zone (3)` and the player's current continent, and degrade to plain text if still ambiguous. A numeric `MAP` skips the index (`C_Map.GetMapInfo(id) ~= nil`).

---

## 10. Open questions / unverified

1. **TomTom source** — `AddWaypoint` signature, `opts` keys, return value (uid) and coordinate units are corroborated by `WhatsTraining\Waypoint.lua:85-98` and TomTom's CurseForge/WoWInterface changelogs, not read directly from `TomTom.lua` (`repos.curseforge.com/wow/tomtom` 404; official v4.x source is not mirrored on GitHub).
2. **`SetHyperlinksEnabled` protection** — documented `IsProtectedFunction = true`; works today on our insecure frame, but in-combat behaviour on first creation is unobserved.
3. **Quest links off the quest log** — does `GameTooltip:SetHyperlink("quest:ID:-1")` / `ItemRefTooltip` show a useful tooltip for a quest the player doesn't have, on Forever? Only `GetQuestLink` output (nil off-log) is source-backed.
4. **Spell name lookup** — does `C_Spell.GetSpellInfo(name)` resolve spells the character hasn't learned on Forever? Determines whether `{{spell:Name}}` is viable without IDs.
5. **`CanSetUserWaypointOnMap` coverage** — which Forever uiMaps (cities, dungeons, Camelot-specific maps) reject user waypoints.
6. **`worldmap:` payload format** — wiki-sourced (`x×10000`), not source-verified; only matters if we ever hand-build native links (recommended against).
7. **Non-Latin locale glyph coverage & `|cn` named colours** — `•` (`U+2022`) is verified present in DaylightUI's fonts (`ExpresswayFree.ttf`, etc.), but non-Latin Blizzard locale fonts and `|cn` named color support are unchecked — keep `|cffffd200` (via `ns.Theme`) and `- ` as the wire prefix until verified.
8. **Hanging indents for bullets** — needs one FontString per block (layout cost in `PlaceBubble`) or accepting flush wrap.
9. **Live probe recommended:** a `/ai probe links` dev command that, on Forever, sets/clears a user waypoint (with `WorldMapFrame` closed vs. open), super-tracks it, calls `GetQuestLink` for a logged and an unlogged quest, calls `C_Spell.GetSpellInfo` by name for learned/unlearned spells, and records results to SavedVariables — the same pattern as `probe-lab/`.
