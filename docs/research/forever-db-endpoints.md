# Research Report: Structured WoW Forever Database Lookup Endpoints (Issue #31)

- **Parent Map:** #16 (*Forever AI Companion Next v2*)
- **Context / Prior ADRs:** [`docs/adr/0008-hybrid-context-delivery-and-auto-compaction.md`](../../docs/adr/0008-hybrid-context-delivery-and-auto-compaction.md), [`docs/adr/0012-diegetic-microcopy-and-semantic-cue-contract.md`](../../docs/adr/0012-diegetic-microcopy-and-semantic-cue-contract.md), [`docs/adr/0013-forever-almanac-and-live-search-knowledge.md`](../../docs/adr/0013-forever-almanac-and-live-search-knowledge.md) (inspected read-only on `next`)
- **Empirical Probe Date:** `2026-12-14` (`11:01Z`–`11:06Z` UTC), sequential Node.js `fetch` (`undici`) probes from Windows with polite delays and zero anti-bot bypasses
- **Live Game Build Observed:** `1.60.1.71346` (confirmed independently in Wowhead `nether` `ETag` headers and ForeverDB `llms.txt` extracted `2026-12-13`; compare `next:companion/knowledge-builtin/wow-forever.md` at `2026-11-15`, build `70938`)

---

## Executive Verdict: **NO-GO** on a Dedicated Forever DB MCP Tool for v2

**Recommendation:** **Do not add a structured WoW Forever database MCP tool to `forever_ai_companion_wow` in v2.** Keep ADR-0013's **Hybrid Live-Search-First** architecture (`ForeverAlmanac` + native `WebSearch`/`WebFetch` or `search_web`/`read_url`), and harvest the highest-leverage win immediately via **targeted prompt-steering & Almanac source updates** (zero new MCP tools, zero new runtime network dependencies, zero ToS/WAF breakage surface).

### Why No-Go (Summary of Empirical Evidence)

1. **Name-to-ID discovery is blocked by `robots.txt` and noisy with SoD leftovers.**
   - `nether.wowhead.com` is **strictly ID-only** (`/forever/search/...` returns `404`).
   - `www.wowhead.com/forever/search/suggestions-template?q=...` works with default Node `fetch` headers (`200 OK`, `nginx`) and isolates Forever cleanly from Retail/Classic, **but** (a) returns **`403 CloudFront`** with a standard Chrome User-Agent, (b) is **explicitly disallowed in `www.wowhead.com/robots.txt`** (`Disallow: /forever/search` and `Disallow: /forever/search/` under both `User-agent: *` and `User-agent: Claude-SearchBot`, while `ClaudeBot`/`Claude-Web`/`anthropic-ai`/`GPTBot` are `Disallow: /`), and (c) leaks Season of Discovery client leftovers (e.g., `Steady Shot` returns `Rune of Steady Shot` `213122` and `Engrave Belt - Steady Shot` `410109`; `Crusader Strike` ranks 4 NPC abilities and SoD stubs at the top).
2. **`nether.wowhead.com/forever/tooltip/{type}/{id}` is fast and truly Forever-isolated, but cannot answer the hardest player questions.**
   - While `nether` cleanly isolates Forever (`dataEnv=16`, `CLASSICPLUS`) at `14–20 ms` edge-cache hits (`230–300 ms` cold) and includes exact outdoor NPC/object coordinates (`map.zone` + `coords`) plus occasional single-boss `Dropped by:` lines (`Fang of Magmatus` -> `Magmatus, 35.32%`), it has **zero** quest givers/rewards/walkthroughs, **zero** vendor inventories/prices, **zero** trainer gold costs, **zero** raid/dungeon boss mechanics or loot tables (`Sonya Darkhallow` and `The Wild King` return `map: {}`), and **missing** drop sources on newer raid items (`Thaloruun, Crown of the Wild King`), quest keys, and vendor items.
   - Meanwhile, items the player already owns or shift-clicks (`gear`, `inventory`, `linkedItems`, `screen.merchant`) **already arrive with live in-game tooltips** in character JSON (`companion/src/prompt.js` lines 63–77).
3. **Every alternative public Forever database has a fatal operational blocker for a zero-config MCP adapter.**
   - **ForeverDB (`foreverdb.net`)** explicitly welcomes AI assistants in `robots.txt` and serves rich SSR entity pages (including vendor inventories, coordinates, quest givers, and explicit `Seen in WoW Forever` vs `Classic data` tags), **but** its JSON API (`/api/v1`) is paid ($5.99–$14.99/mo, `Disallow: /api/`), its advertised `/.well-known/search?q=...` agent search endpoint returned **`HTTP 429 Too many requests`** after `6.5 s` on our very first request, and crowdsourced drop sources still lag behind Wowhead (`Fang of Magmatus` dropper listed as unknown).
   - **WoW Forever Codex (`wowforevercodex.com`)** serves clean `200 OK` SSR dungeon loot tables and item cards, **but** has no public JSON API and shows ~26-day cache/sitemap staleness (`lastmod: 2026-10-16`, `age: 2,233,417 s`).
   - **Blizzard Battle.net Game Data API** (`static-forever-{region}`) requires OAuth 2.0 Client Credentials (`404` unauthenticated) and lacks drop rates, NPC coordinates, and walkthroughs.
   - **`warcraft.wiki.gg`** (`403` Cloudflare challenge), **`metaforge.app/wow-forever`** (`403` Cloudflare challenge), and **`wowdb.dev`** (`403` Cloudflare Access) are bot-walled.
   - **`maxroll.gg`** (Ziff Davis) and **`wowforever.wiki.fextralife.com`** (Valnet) explicitly prohibit automated scraping / AI retrieval in `robots.txt`.
   - **`wclbox.com`** is a `zh-CN` addon hub with `Disallow: /api/` in `robots.txt`.
4. **High-leverage immediate win with zero new tools:** Native `WebSearch` + `WebFetch` becomes significantly more reliable simply by updating `companion/src/prompt.js` (`SEARCH_ON`) and `wow-forever.md` with what we empirically proved:
   - Never waste `WebFetch` on `wowhead.com/forever/{item,npc,quest,spell}=...` (**`403 CloudFront`**), `warcraft.wiki.gg` (**`403 CF`**), or `metaforge.app` (**`403 CF`**).
   - Prefer reading **`foreverdb.net/{item,npc,quest,spell}/...`** (`200 OK` SSR, AI-welcoming, build `71346`), **`wowhead.com/forever/guide/...`** (`200 OK`, readable article prose), **`warcrafttavern.com/forever/guides/...`** (`200 OK`), and **`method.gg/wow-forever`** (`200 OK`).

*(A concrete, fail-closed deferred MCP contract + revisit triggers are documented in Section 5 if post-v2 telemetry ever justifies revisiting an ID-only tooltip adapter.)*

---

## 1. Entity Coverage & Forever Isolation (`nether.wowhead.com`)

### 1.1 Official `dataEnv` Mapping (Primary Source)

Inspected directly from Wowhead's public embeddable tooltip script (`https://wow.zamimg.com/js/tooltips.js`, `200 OK`, `207,774 B`, `88 ms`):

```js
WH.dataEnv = {
  MAIN: 1, PTR: 2, BETA: 3, CLASSIC: 4, TBC: 5, D2: 6, DI: 7, WRATH: 8, D4: 9,
  PTR2: 10, CATA: 11, D4PTR: 12, D4BETA: 13, CLASSICPTR: 14, MISTS: 15,
  CLASSICPLUS: 16, CLASSICPLUSPTR: 17
};
WH.dataEnvKey = { ..., 16: "classicplus", 17: "classicplusptr" };
// Path prefix map:
[WH.dataEnv.CLASSICPLUS]: "forever", [WH.dataEnv.CLASSICPLUSPTR]: "forever-ptr"
```

### 1.2 Empirical Isolation Test: `/forever/` vs `/classic/` vs Retail vs `?dataEnv=`

| Entity | ID | `/forever/tooltip/...` | `/classic/tooltip/...` | Retail `/tooltip/...` | Verdict |
|---|---:|---|---|---|---|
| **Dalaran Sewer Key** (item) | `277507` | `200` (`489 B`, iLvl 1, BoP, Unique, build `71346`) | `404` (`Entity not found`) | `404` (`Entity not found`) | **True Forever isolation** |
| **A Paladin's Steed** (quest) | `94971` | `200` (`206 B`, Danitha Morr Warhorse) | `404` | `404` | **True Forever isolation** |
| **Mister Graphed** (npc) | `263384` | `200` (`302 B`, `zone: 16591`, `[78.2, 51.8]`) | `404` | `404` | **True Forever isolation** |
| **Apprentice Riding** (spell) | `33388` | `200` (`1,364 B`, Rank 1, skill 75, includes `1285849: Galestrider Riding`) | `404` | `200` (`530 B`, `Requires level 10`, `"You can now ride ground mounts."`) | **True Forever isolation** (Skyborne riding present only in Forever) |
| **Blessing of Kings** (spell) | `20217` | `200` (`1,024 B`, ETag `71346`, **base Paladin spell**, Req lvl 20, **1 hour**) | `200` (`982 B`, ETag `64057`, **Talent**, **5 min**) | `404` | **True Forever isolation** (reflects Forever baseline buff & 1h duration) |
| **Thunderfury** (item) | `19019` | `200` (`1,670 B`, iLvl 80, `44–115 Dmg`, `41.84 dps`, no Nature dmg line) | `200` (`1,725 B`, iLvl 80, `+16–30 Nature Damage`, `53.95 dps`) | `200` (`1,722 B`, iLvl 40, `9–16 Dmg`, `4.8 dps`, Req lvl 30) | **True Forever isolation** (3 distinct tooltips across 3 envs) |
| **Cozy Sleeping Bag** (item) | `211527` | `200` (`1,022 B`, no SoD badge, `/forever/spell=429961`) | `200` (`1,190 B`, `SoD Phase 2` badge, `/classic/spell=429961`) | `404` | **True Forever isolation** |

**`?dataEnv=` Query Parameter Precedence (Empirically Verified):**
- `https://nether.wowhead.com/tooltip/item/277507?dataEnv=16` -> `200 OK` (`Dalaran Sewer Key`, identical `489 B` payload to `/forever/tooltip/item/277507`).
- `https://nether.wowhead.com/tooltip/item/277507?dataEnv=4` -> `404` (`Entity not found`).
- `https://nether.wowhead.com/forever/tooltip/item/277507?dataEnv=1` -> `404` (**query param overrides `/forever/` path prefix!**).
- `https://nether.wowhead.com/forever/tooltip/spell/20217?dataEnv=4` -> `200 OK` returning **Classic Era** `Talent` / `5 min` / ETag build `64057` (confirms `?dataEnv=` takes precedence over path prefix — a subtle footgun if query params are ever forwarded).
- **Locale Support:** `https://nether.wowhead.com/forever/tooltip/item/277507?locale=esES` -> `200 OK` (`526 B`, `"name": "Llave de las cloacas de Dalaran"`, Spanish tooltip HTML).

### 1.3 Entity Type Coverage & Returned Fields on `nether.wowhead.com/forever/tooltip/{type}/{id}`

All successful probes returned `server: nginx`, `content-type: application/json; charset=utf-8`, `cache-control: max-age=0, s-maxage=43200` (12h edge cache), and build-stamped weak ETags ending in `:71346`. Latencies were `231–304 ms` on cache miss and `14–20 ms` on cache hit.

| Entity Type | Probed Forever Examples | HTTP | Size (B) | JSON Keys | Included Data | Missing Data (Critical Gaps) |
|---|---|---:|---:|---|---|---|
| `item` | `277507` Dalaran Sewer Key, `271871` Gift of Galloping, `279961` Journeyman Campfire Kit, `248549` Waylaid Crate, `271095` Fang of Magmatus, `278488` Thaloruun (Hyjal Summit) | `200` | `489–1,670` | `name, quality, icon, tooltip, spells` | Stats, iLvl, req level/skill, BoP/Unique, Use/Equip/Proc text + spell link, sell price, max stack. **Sometimes** single-boss `Dropped by:` + `Drop Chance:` (`271095`: `Dropped by: Magmatus`, `35.32%`). | **No** drop source on newer raid items (`278488`), quest items (`277507`), or world drops (`248549`); **no** multi-source drop tables; **no** vendor sellers or buy prices (`271871` omits Mister Graphed / 150g); **no** crafting reagents or quest sources. |
| `spell` | `33388` Apprentice Riding, `33391` Journeyman Riding, `63644` Activate Secondary Spec, `1259416` Walk on Air, `1259686` Skysight, `1259705` Read Leyline, `1285849` Galestrider Riding, `1289654`, `1307252` | `200` | `366–1,365` | `name, icon, tooltip, tooltip2, buff, quality, spells, buffspells, completion_category` | Exact Forever description, cast time, cooldown, mana cost, range, req level/class, buff text, sub-spells (`33388` lists all racial riding skills incl. `Galestrider Riding`). | **No** trainer gold cost (e.g., 100g / 1,000g), **no** trainer NPC or location, **no** talent tree coordinates/prereqs. |
| `quest` | `94971` A Paladin's Steed, `96265` Secret of the Barrow Deeps, `99602` The Wild King Must Die, `92598` The Gift of Skysight, `6624` Triage | `200` | `206–593` | `name, tooltip` | Title + 1–2 line objective summary (occasionally level header, e.g., `Level 60` on `99602`). | **No** quest giver, **no** turn-in NPC, **no** coordinates, **no** rewards (XP/gold/items), **no** faction/class/race reqs, **no** chain prerequisites, **no** walkthrough. |
| `npc` | `263384` Mister Graphed, `247264` Emissary Jacques, `265756` Genn Fairweather, `247234` Varrox Bleakhoof, `259912` Sonya Darkhallow, `256466` The Wild King | `200` | `179–302` | `name, tooltip, map, completion_category` | Title/sub-title, level, creature type, elite/normal tag, and **exact `map.zone` + `coords` for outdoor NPCs**: Jacques `zone 267 [48.2, 60]`, Fairweather `zone 16593 [53.8, 81.2]`, Graphed `zone 16591 [78.2, 51.8]`. | **Empty `map: {}`** for raid bosses (`Sonya Darkhallow`, `The Wild King`) and empty `coords: {}` for dungeon boss (`Varrox Bleakhoof`, `zone 16554`); **no** loot table, **no** vendor wares/prices, **no** boss abilities/mechanics, **no** quests started/ended. |
| `object` | `19019` Box of Assorted Parts, `176213` Blood of Heroes | `200` | `366–2,049` | `name, tooltip, map` | Name, `Container` tag, and full spawn coordinate arrays (`map.zone` + `coords`). | No loot contents or quest linkage. |
| `zone` | `16591` Riverglades, `16593` Zephras Isle, `267` Hillsbrad Foothills, `16919` The Hall of Thanes | `200` | `180–267` | `name, tooltip, icon` | Zone name, level range (`36-44`, `1-12`, `20-31`), type (`Zone`/`Dungeon`), territory (`Contested`). Useful to resolve numeric `map.zone` IDs returned by `npc`/`object`. | No entrances, subzones, flight masters, or bosses. |
| `currency` | `3402` Merchant's Favor | `200` | `424` | `icon, name, tooltip, tooltip2` | Exact Forever currency description. | No earn rates, vendors, or item costs. |
| `achievement` | `63581` Sonya Darkhallow Kills, `63580` The Wild King kills | `200` | `289–297` | `icon, name, tooltip, tooltip2` | Name and brief description. | No criteria breakdown. |
| `faction`, `skill` | `faction/72`, `skill/185` | `404` | `34` | `error` | `{"error":"Entity type is invalid"}` | Unsupported by `nether`. |

---

## 2. Name-to-ID Discovery & Raw Wowhead HTML Pages

### 2.1 `suggestions-template` Behavior, WAF Sensitivity & `robots.txt` Block

| Probe | User-Agent | HTTP | Server | Latency | Size | Outcome |
|---|---|---:|---|---:|---:|---|
| `www.wowhead.com/forever/search/suggestions-template?q=Dalaran+Sewer+Key` | Chrome-like UA | `403` | `CloudFront` | `58 ms` | `919 B` | `"403 ERROR — Request blocked. Generated by cloudfront"` (all 16/16 queries blocked) |
| `www.wowhead.com/forever/search/suggestions-template?q=Dalaran+Sewer+Key` | Default Node `fetch` | `200` | `nginx` | `280 ms` | `613 B` | `1 hit`: Item `277507` (`Dalaran Sewer Key`), `s-maxage=604800` (7d edge cache) |
| `www.wowhead.com/classic/search/suggestions-template?q=Dalaran+Sewer+Key` | Default Node `fetch` | `200` | `nginx` | `432 ms` | `116 B` | `0 hits` (confirms Forever isolation) |
| `www.wowhead.com/search/suggestions-template?q=Dalaran+Sewer+Key` | Default Node `fetch` | `200` | `nginx` | `443 ms` | `116 B` | `0 hits` (confirms Retail isolation) |
| `es.wowhead.com/forever/search/suggestions-template?q=Llave+de+las+cloacas` | Default Node `fetch` | `200` | `nginx` | `1,727 ms` | `698 B` | `1 hit`: Item `277507` (`Llave de las cloacas de Dalaran`); `www` returned `0 hits` for Spanish |
| `de.wowhead.com/forever/search/suggestions-template?q=Dalaran` | Default Node `fetch` | `200` | `nginx` | `1,646 ms` | `14,443 B` | `10 hits` (localized German names, incl. `1297659` `Teleportieren: Dalaran`) |
| `nether.wowhead.com/forever/search/suggestions-template?q=Dalaran` | Default Node `fetch` | `404` | `nginx` | `286 ms` | `2,152 B` | `404 - The Twisting Nether` (confirming `nether` has no search endpoint) |

**Critical Operational & Policy Findings on `suggestions-template`:**

1. **Explicitly disallowed by `www.wowhead.com/robots.txt`** (`200 OK`, `119,463 B`, `3,851` lines):
   - Under `User-agent: ClaudeBot`, `Claude-Web`, `anthropic-ai`, `GPTBot`, `CCBot`, `Google-Extended`, etc.: **`Disallow: /`**.
   - Under `User-agent: *` **and** `User-agent: Claude-SearchBot`:
     ```text
     Disallow: /search
     Disallow: /search/
     Disallow: /forever/search
     Disallow: /forever/search/
     ```
2. **Severe disambiguation noise and Season of Discovery client-file contamination** even inside `/forever/`:
   - `Steady Shot` (`7 hits`, `4,269 B`): returns `Rune of Steady Shot` (Item `213122`), `Engrave Belt - Steady Shot` (Spell `410109`), and `Poultry Precision (Guns) - Steady Shot` (`1234980`) — SoD leftovers embedded in the Forever client files.
   - `Crusader Strike` (`10 hits`, `8,795 B`): hits `#0–#4` are NPC abilities (`14518`, `14517`, `17281`), an uncategorized rank 3 (`8824`), and a SoD `"Gain the Crusader Strike ability"` stub (`409914`).
   - `The Wild King` (`10 hits`, `9,075 B`): **4 duplicate NPC IDs** (`256466`, `256409`, `256412`, `256411`) before the helm drop (`278488`) and raid quest (`99602`). `Sonya Darkhallow` returns **2 duplicate NPC IDs** (`259912`, `278397`).
   - `Thunderfury` (`4 hits`): ranks two uncategorized spell IDs (`27648`, `468157`) above the legendary sword (`19019`).
   - **Strict tokenization / spelling fragility:** `"Read Ley Line"` -> `0 hits`, `"Ley Line"` -> `0 hits`, whereas `"Read Leyline"` -> `2 hits` (`1259705` Spell + `92597` Quest). `"Wind-Blessed"` -> `1 hit` (`Windblessed Faedragon` NPC, missing any hyphenated passive).
   - **Misleading `pinDescription`:** Returns `"The location of this NPC is unknown."` for both Emissary Jacques (`247264`) and Genn Fairweather (`265756`), even though `nether.wowhead.com/forever/tooltip/npc/{id}` has their exact coordinates (`[48.2, 60]` and `[53.8, 81.2]`).
   - **Un-evaluated spell formulas:** `Frostbolt` returns `(470.043 * 1) to (505.557 * 1)` raw formula text.

### 2.2 Raw HTTP `fetch` on Full Wowhead Forever HTML Pages (Verifying `prompt.js` Line 101)

`companion/src/prompt.js` line 101 currently warns: *"Wowhead's item and NPC pages (`wowhead.com/forever/item=...`, `npc=...`) often come back nearly empty when opened"*. Empirical probing reveals something **even sharper**:

| URL | UA | HTTP | Server | Raw Bytes | Visible Text Bytes | Structured Data Present |
|---|---|---:|---|---:|---:|---|
| `www.wowhead.com/forever/item=277507` (and `/dalaran-sewer-key`) | Default & Chrome | **`403`** | `CloudFront` | `919 B` | `553 B` (error page) | None — CloudFront WAF `Request blocked.` |
| `www.wowhead.com/forever/npc=263384/mister-graphed` | Default & Chrome | **`403`** | `CloudFront` | `919 B` | `553 B` (error page) | None — CloudFront WAF `Request blocked.` |
| `www.wowhead.com/forever/quest=94971/a-paladins-steed` | Default & Chrome | **`403`** | `CloudFront` | `919 B` | `553 B` (error page) | None — CloudFront WAF `Request blocked.` |
| `www.wowhead.com/forever/spell=33388/apprentice-riding` | Default & Chrome | **`403`** | `CloudFront` | `919 B` | `553 B` (error page) | None — CloudFront WAF `Request blocked.` |
| `www.wowhead.com/forever` (hub) | Default Node | `200` | `nginx` | `132,985 B` | — | Landing HTML (`s-maxage=30`) |
| `www.wowhead.com/forever/guides` (guide index) | Default Node | `200` | `nginx` | `339,594 B` | **`231 B`** | Entire directory is JS-rendered |
| `www.wowhead.com/forever/guide/overview-features-zones-raids` | Default Node | **`200`** | `nginx` | `138,283 B` | **`14,356 B`** | Readable SSR guide prose + `WH.markup.printHtml` |

**Takeaway:** Direct HTTP fetches (such as `WebFetch` / `read_url`) against Wowhead Forever **database entity pages** (`item=`, `npc=`, `quest=`, `spell=`) hit an immediate **CloudFront WAF `403`** regardless of User-Agent, whereas **individual Wowhead Forever guide articles** (`/forever/guide/...`) return `200 OK` with ~14 KB of readable prose (when fetched with a non-spoofed client UA).

---

## 3. Survey of Alternative WoW Forever Databases & APIs

| Source | Probed Endpoints | HTTP | Latency | Size | `robots.txt` / AI Policy | Structured Data & Freshness | Fit for Companion |
|---|---|---:|---:|---:|---|---|---|
| **ForeverDB** (`foreverdb.net`) | `/robots.txt`, `/llms.txt`, `/llms-full.txt`, `/.well-known/search?q=...`, `/item/277507`, `/item/271095`, `/npc/263384`, `/quest/94971`, `/spell/1259416` | `200` on SSR pages & `llms*.txt`; **`429`** on `/.well-known/search` | `435–1,793 ms` (SSR); `6,496 ms` (`429`) | `74–78 KB` SSR (`455–2,598 B` `<main>`); `235 KB` `llms-full.txt` | **Explicitly AI-welcoming:** `Allow: /` for `ClaudeBot`, `Claude-User`, `Claude-SearchBot`, `GPTBot`, `*`; `Disallow: /api/`. | **Build `1.60.1.71346` (extracted `2026-12-13`).** SSR pages include stats, Classic diffs, **vendor inventories & gold prices** (`Mister Graphed`: 15 items), **quest givers** (`Danitha Morr`), and explicit `Seen in WoW Forever` vs `Classic data` tags. **Gaps:** JSON API (`/api/v1`) is paid ($5.99–$14.99/mo); `/.well-known/search` rate-limited (`429`) on 1st call; crowdsourced drop tables lag (`Fang of Magmatus` dropper unknown). | **No-Go for MCP adapter** (paid API, `429` on search, HTML scraping). **Strong YES as a priority `WebSearch`/`WebFetch` source** and Almanac curator reference (`/llms-full.txt`). |
| **WoW Forever Codex** (`wowforevercodex.com`) | `/robots.txt`, `/`, `/dungeons/hall-of-thanes`, `/item/271095-fang-of-magmatus`, `/sitemap.xml` | `200` (`/llms.txt` `404`) | `337–548 ms` | `175–267 KB` (Vercel Next.js SSR) | `Allow: /` (`User-Agent: *`). | Clean SSR dungeon boss loot tables and item cards (`Fang of Magmatus` -> Magmatus / Hall of Thanes). **Caveats:** no public JSON API, and `sitemap.xml` shows `<lastmod>2026-10-16</lastmod>` with `age: 2,233,417 s` (~26 days stale cache) — risk of pre-launch / beta numbers. | **No-Go for MCP.** Secondary `WebFetch` source only (verify freshness). |
| **Warcraft Tavern** (`warcrafttavern.com/forever/`) | `/robots.txt`, `/forever/`, `/wp-json/wp/v2/search?search=Dalaran+Sewer+Key&per_page=5` | `200` | `695–1,360 ms` | `220 KB` HTML; `2,482 B` WP-JSON | `Allow: /` on guides (`Disallow: /armory/*`, `/wp-admin/`). | Standard WordPress REST search returns Forever guide URLs (`City of Dalaran Dungeon Guide`, `City of Dalaran Quests`). Editorial guides only — no structured entity DB. | Keep as priority `WebSearch`/`WebFetch` guide source. |
| **Method** (`method.gg/wow-forever`) | `/robots.txt`, `/wow-forever` | `200` | `964–1,294 ms` | `315 KB` | `Allow: /` (`Disallow: /admin`, `/board`). | Editorial class/raid/dungeon guides only; no structured DB/API. | Keep as priority `WebSearch`/`WebFetch` guide source. |
| **Maxroll** (`maxroll.gg/wow-forever`) | `/robots.txt`, `/wow-forever` | `200` | `368–416 ms` | `288 KB` | **Ziff Davis ToS in `robots.txt`:** explicitly prohibits automated retrieval, text/data mining, and AI/ML software use. | Editorial guides only. | Do not build any direct scraper/adapter. |
| **Fextralife Wiki** (`wowforever.wiki.fextralife.com`) | `/robots.txt`, `/` | `200` | `611–663 ms` | `76 KB` | **Valnet ToS in `robots.txt`:** explicitly prohibits automated retrieval and AI/ML software use. | Editorial wiki prose; known launch-week inaccuracies in `wow-forever-topics.md`. | Do not build any direct scraper/adapter. |
| **Warcraft Wiki** (`warcraft.wiki.gg`) | `/robots.txt`, `/api.php?action=opensearch&search=WoW+Forever&format=json` | **`403`** (`api.php`) | `93 ms` | `407 KB` | `Content-Signal` policy in `robots.txt`; Cloudflare managed challenge (`cf-mitigated: challenge`, `"Just a second... - wiki.gg"`). | Blocked to direct HTTP clients (empirically confirms ADR-0013). | Unusable for direct fetch/adapter. |
| **Metaforge** (`metaforge.app/wow-forever`) | `/robots.txt`, `/wow-forever` | **`403`** | `20 ms` | `5,251 B` | `Allow: /` in `robots.txt`, but **Cloudflare Turnstile/JS challenge** (`cf-mitigated: challenge`, `"Just a moment..."`). | Blocked to direct HTTP clients. | Remove/downgrade from `WebFetch` recommendations (`wow-forever.md`). |
| **WCLBox** (`wclbox.com`) | `/robots.txt`, `/` | `200` | `543–2,011 ms` | `98 KB` | `Disallow: /api/` | Chinese-language (`zh-CN`) addon/mod manager platform (`Tengine`), not an English Forever DB API. | Not applicable. |
| **WoWDB Dev** (`wowdb.dev`) | `/` | **`403`** | `1,271 ms` | `61 KB` | Protected behind **Cloudflare Access** (`Error ・ Cloudflare Access`, `noindex`). | Community notes indexed by search mention Blizzard Forever API namespaces, but site itself is gated. | Unusable. |
| **Blizzard Battle.net Game Data API** (`us.api.blizzard.com`) | `/data/wow/item/{6948,277507}?namespace=static-{us,classic-us,forever-us}` | **`404`** (unauth) | `151–616 ms` | `0 B` | Official OAuth 2.0 Client Credentials API (`oauth.battle.net/token`). | Forever namespaces (`static-forever-{region}`, `dynamic-forever-{region}`, `profile-forever-{region}`) exist (no realms; hyphenated `first-last` character slugs; ruleset AH `/data/wow/ruleset/{id}/auctions/`). Requires developer app credentials; lacks drop sources, NPC coords, and quest walkthroughs. | **No-Go** for zero-config desktop companion. |

---

## 4. Operational Safety, Real Delta Over Native Web Search, & v2 Architecture Fit

### 4.1 Real Utility Delta Across the 5 Player Question Categories

| Player Question Category | Live Character JSON + `ForeverAlmanac` | Native `WebSearch` + `WebFetch` (with updated steering) | Hypothetical `nether.wowhead.com` MCP Tool (ID-only) | Net Delta of Adding an MCP Tool |
|---|---|---|---|---|
| **(a) Exact item stats / effects / drop source** | Owned, bagged, bank, vendor, & shift-clicked items **already include full live tooltips** in JSON. | `WebSearch` finds item by name; `WebFetch` reads `foreverdb.net/item/{id}` (`200 OK` SSR) or `wowforevercodex.com` + search snippets. | Fast (`14–250 ms`) exact tooltip & occasional single-boss `Dropped by:` — **only if ID is already known**. Missing vendor buy prices, quest sources, and new raid droppers. | **Low / negative net ROI** (narrow ID-only overlap; still needs web search for most sources). |
| **(b) Spell / racial / riding text, level & cost** | Linked spells include live description; base riding costs/racials in `ForeverAlmanac`. | `WebSearch` + `foreverdb.net/spell/{id}` or Warcraft Tavern / Wowhead guides returns both tooltip text **and** gold cost / trainer location. | Exact Forever spell text (truly isolated from Classic/Retail), **but** zero trainer costs/locations and cannot resolve by name without `robots.txt`-disallowed search. | **Low** (extra round-trip; misses cost/trainer half of the question). |
| **(c) Quest objectives, rewards, giver & coords** | Active quests in JSON already include `id`, objectives, `where` (x,y), `waypoint`, and rewards. | `WebSearch` + `foreverdb.net/quest/{id}` (quest giver, XP, level) + Warcraft Tavern / Wowhead guides (chain, coords, walkthrough). | **Nearly useless:** `nether` quest tooltip returns only title + 1–2 line summary (no giver, coords, rewards, or chain). | **Zero / Negative.** |
| **(d) NPC location, zone, coords, loot & vendor wares** | Targeted NPCs include live tooltip + `npcId`. | `WebSearch` + `foreverdb.net/npc/{id}` returns zone, subzone, exact coords, **and full vendor inventory + gold prices**. | Returns exact outdoor `map.zone` + `coords` (requires 2nd `zone/{id}` call), **but** ID-only, empty `map: {}` for raid bosses, and zero vendor wares/loot tables. | **Marginal** (only helps when `npcId` is already known for an unvisited outdoor NPC, which is rare). |
| **(e) Dungeon / raid bosses & mechanics** | Summary overview in `ForeverAlmanac` (once refreshed past Dec 9 raids). | `WebSearch` + `WebFetch` on `wowhead.com/forever/guide/...`, `warcrafttavern.com`, `method.gg`, `wowforevercodex.com`. | **Zero data:** `nether` boss tooltips contain only name/title/Elite tag and `map: {}`. | **Zero.** |

### 4.2 Interaction with v2 Architecture (ADR-0008, ADR-0012, ADR-0013)

- **ADR-0008 (`forever_ai_companion_wow` MCP surface):** Keeping the WoW MCP server strictly local-read-only (6 character/guide tools + ADR-0011 memory tools) preserves sub-millisecond local resolution, zero network failure modes inside the MCP server, and minimal tool-schema token overhead in the anchored system prefix.
- **ADR-0012 (Activity Cues & Consulted Drawer):** Zero wire-protocol or UI churn — `guide` (`Forever Almanac`) and `web_search` / `web_read` (`Web: <topic / site>`) already cover every live lookup cleanly.
- **ADR-0013 (`ForeverAlmanac` & Live-Search-First):** This probe directly validates ADR-0013's decision to gate any structured DB tool behind empirical verification. It also confirms that `next`'s built-in `wow-forever.md` / `wow-forever-topics.md` (currently `2026-11-15`, build `70938`) is behind live build `71346` (`2026-12-13`), reinforcing ADR-0013's dual-source refresh + stale-topic pre-injection suppression design.

---

## 5. Concrete Recommendations & Actionable Follow-Ups

### 5.1 Immediate Actions (No New MCP Tool — Prompt & Almanac Improvements)

Apply these small, empirically grounded updates inside the ADR-0013 / Almanac implementation work on `next`:

1. **Update `companion/src/prompt.js` (`SEARCH_ON`):**
   - **Add `foreverdb.net`** (`foreverdb.net/item/...`, `/npc/...`, `/quest/...`, `/spell/...`) to the preferred readable sources — explicitly noting that it labels `Seen in WoW Forever` vs `Classic data` (never treat `Classic data` as Forever-confirmed without cross-checking).
   - **Sharpen the Wowhead rule (line 101):** Specify that `wowhead.com/forever/guide/...` articles are readable when opened, whereas `wowhead.com/forever/{item,npc,quest,spell}=...` entity URLs return **`403`** on direct fetch — rely on search snippets for Wowhead entity hits or open the corresponding `foreverdb.net` / guide page instead.
   - **Avoid wasting `WebFetch` on bot-walled sites:** Warn not to fetch `warcraft.wiki.gg` or `metaforge.app` directly (both return Cloudflare `403` challenges); use search snippets only if they appear.
2. **Update `companion/knowledge-builtin/wow-forever.md` ("Where to look for WoW Forever information"):**
   - Add `foreverdb.net` (live build `71346`, AI-accessible) and `method.gg/wow-forever`.
   - Remove `metaforge.app/wow-forever` (Cloudflare-challenged) or mark snippet-only.
   - Note that `https://foreverdb.net/llms-full.txt` (`235 KB`, plain-text digest, updated daily to live build) is a clean curator reference when refreshing `wow-forever.md` / `wow-forever-topics.md` on `next`.

### 5.2 Revisit Triggers & Deferred Fail-Closed Adapter Contract (Only If Needed Post-v2)

Re-open a structured DB MCP tool **only if** one of the following occurs:
- Post-v2 user transcripts / evals show frequent failures where the model has a numeric `itemId`/`npcId`/`spellId` and native `WebSearch` + `foreverdb.net` fails to verify exact Forever tooltip stats or outdoor coordinates; **or**
- ForeverDB restores a reliable free/public search endpoint (resolving `/.well-known/search` `429`s) or Blizzard opens a credential-free public static Forever catalog.

If revisited for ID-only verification, use this minimal, decoupled, fail-closed seam (strictly separate from `ForeverAlmanac`):
- **Single read-only tool:** `lookup_forever_tooltip({ type: "item"|"spell"|"npc"|"quest"|"object"|"zone"|"currency", id: number, locale?: "enUS"|"esES"|"deDE" })`
- **Upstream endpoint ONLY:** `https://nether.wowhead.com/forever/tooltip/{type}/{id}` (never pass `?dataEnv=`; never scrape `www.wowhead.com/forever/search/suggestions-template` while `robots.txt` disallows it).
- **Guardrails:** Fail-closed on non-`200` / timeout (`4s` hard timeout) returning `{ ok: false, error, hint: "Use web search instead" }`; strip HTML tooltip to compact plain text + optional `map: { zone, zoneName?, coords }` capped at `2 KB`; in-memory short-TTL cache (`15 min`) keyed by `(gameBuild, type, id, locale)` and cleared on `gameBuild` change; no disk cache; map to existing ADR-0012 `web_read` cue (`Web: Wowhead tooltip`).
