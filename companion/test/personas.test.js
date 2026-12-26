// Structural & behavioral tests for Persona registry extraction, shared system
// prompt invariants, optional faction allegiance hook, and eval-personas helpers.
// Intentionally omits hardcoded prompt char/token ceiling assertions.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLEGIANCES,
  DEFAULT_PERSONA,
  PERSONAS,
  PERSONA_IDS,
  getPersona,
  isKnownPersona,
  normalizeAllegiance,
  personaIntro,
  renderPersonaIntro,
  resolveLocalized,
} from '../src/context/personas.js';
import {
  DEFAULT_PERSONA as PROMPT_DEFAULT_PERSONA,
  buildAcpSystem,
  buildSystem,
  personaIntro as promptPersonaIntro,
} from '../src/context/prompt.js';
import { PALETTES } from '../src/uplink/rune-halo.js';
import { createTranscriptStore } from '../src/context/transcripts.js';
import { hashAnchoredPrefix } from '../src/acp/engine.js';
import { runHybridAcpTurn } from '../src/acp/turn.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { DEFAULTS } from '../src/config.js';
import { runLua } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeConversation,
  analyzeTurn,
  parseEvalArgs,
} from '../scripts/eval-personas.js';

const EXPECTED_IDS = ['fizzi', 'rizzik', 'bram', 'sylvara', 'veyra', 'korgath', 'vespera', 'torga'];

test('prompt.js re-exports DEFAULT_PERSONA and personaIntro from personas.js', () => {
  assert.equal(PROMPT_DEFAULT_PERSONA, DEFAULT_PERSONA);
  assert.equal(DEFAULT_PERSONA, 'fizzi');
  assert.equal(promptPersonaIntro, personaIntro);
  assert.deepEqual(PERSONA_IDS, EXPECTED_IDS);
  assert.deepEqual(ALLEGIANCES, ['Alliance', 'Horde', 'Neutral']);
  for (const id of EXPECTED_IDS) assert.equal(isKnownPersona(id), true, id);
  assert.equal(isKnownPersona('unknown'), false);
  assert.equal(isKnownPersona('__proto__'), false);
});

test('built-in personas expose the lean schema with en/es/de for Fizzi & Rizzik, English-first for new presets, and safe fallback', () => {
  for (const id of PERSONA_IDS) {
    const def = PERSONAS[id];
    assert.equal(def.id, id);
    assert.equal(typeof def.role, 'string');
    assert.equal(typeof def.voice, 'string');
    assert.ok(def.role.includes('{name}') && def.role.includes('{device}'));
    assert.ok(Object.hasOwn(PALETTES, def.palette), `${id} references valid palette ${def.palette}`);
    assert.ok(def.names.en, `${id} has en name`);
    assert.ok(def.devices.en, `${id} has en device`);
    if (id === 'fizzi' || id === 'rizzik') {
      for (const lang of ['en', 'es', 'de']) {
        assert.ok(def.names[lang], `${id} has ${lang} name`);
        assert.ok(def.devices[lang], `${id} has ${lang} device`);
      }
    } else {
      // New fork presets fall back cleanly to en on es/de.
      assert.equal(resolveLocalized(def.names, 'es'), def.names.en);
      assert.equal(resolveLocalized(def.devices, 'de'), def.devices.en);
    }
  }

  // Localized names & devices preserved across en/es/de for Fizzi & Rizzik.
  assert.match(personaIntro('fizzi', 'en'), /Fizzi Sparkwrench.*Pocket Gnomish Communicator/);
  assert.match(personaIntro('fizzi', 'es'), /Fizzi Chispatuerca.*Comunicador Gnómico de Bolsillo/);
  assert.match(personaIntro('fizzi', 'de'), /Fizzi Funkenschlüssel.*Gnomischer Taschenkommunikator/);
  assert.match(personaIntro('rizzik', 'en'), /Rizzik Fastfuse.*Goblin Deluxe Transmitter/);
  assert.match(personaIntro('rizzik', 'es'), /Rizzik Bujíaveloz.*Transmisor Goblin Deluxe/);
  assert.match(personaIntro('rizzik', 'de'), /Rizzik Schnellzünder.*Goblin-Deluxe-Sender/);

  // Skyborne (veyra) adapts allegiance between High Order (Alliance), Windshaper (Horde), and Neutral.
  assert.match(personaIntro('veyra', 'en', { allegiance: 'Alliance' }), /High Order/);
  assert.match(personaIntro('veyra', 'en', { allegiance: 'Horde' }), /Windshaper/);
  assert.match(personaIntro('veyra', 'en', { allegiance: 'Neutral' }), /High Order.*Windshaper/i);

  // Missing locale falls back to en.
  assert.equal(resolveLocalized({ en: 'Only English' }, 'de'), 'Only English');
  assert.equal(resolveLocalized({ en: 'Only English', es: 'Solo Español' }, 'fr'), 'Only English');
  assert.equal(personaIntro('fizzi', 'fr'), personaIntro('fizzi', 'en'));

  // Unknown & prototype-key persona IDs fall back safely to fizzi.
  for (const bad of [undefined, null, '', 'unknown', '<script>', 'constructor', '__proto__', 'toString']) {
    assert.equal(getPersona(bad).id, DEFAULT_PERSONA, `fallback for ${String(bad)}`);
    assert.equal(personaIntro(bad, 'en'), personaIntro('fizzi', 'en'));
  }
});

test('single-source-of-truth voice rules: no catchphrase pool, no inline nickname tables, no Rizzik leak in LANGUAGE.de', () => {
  const fizziDe = buildSystem('', 'fizzi', { lang: 'de' });
  const fizziAcpDe = buildAcpSystem('', 'fizzi', { lang: 'de' });
  for (const sys of [fizziDe, fizziAcpDe]) {
    assert.ok(!sys.includes('Rizzik'), 'German language section must not leak Rizzik');
    assert.ok(!/\b(?:Chef|Kumpel)\b/.test(sys), 'German language section must not carry Rizzik nickname table');
    assert.match(sys, /Stay strictly in German/i);
  }

  const rizzikIntro = personaIntro('rizzik', 'en');
  assert.ok(!rizzikIntro.includes('socio'), 'no inline Spanish nickname table in Rizzik brief');
  assert.ok(!rizzikIntro.includes('Kumpel'), 'no inline German nickname table in Rizzik brief');
  assert.ok(!rizzikIntro.includes('now that\'s a bargain'), 'no legacy 8-quote catchphrase pool');
  assert.ok(!/time is money/i.test(rizzikIntro), 'no "time is money" elephant-priming rule');

  // Shared diegetic discipline and advice-first framing live in personaIntro for every persona.
  for (const id of PERSONA_IDS) {
    const intro = personaIntro(id, 'en');
    assert.match(intro, /never break character or claim to be an AI/i);
    assert.match(intro, /accurate, actionable advice always comes first/i);
  }
});

test('optional faction allegiance hook is a strict no-op when omitted and mutates anchoredPrefix cleanly when set', () => {
  assert.equal(normalizeAllegiance(null), null);
  assert.equal(normalizeAllegiance(undefined), null);
  assert.equal(normalizeAllegiance(''), null);
  assert.equal(normalizeAllegiance('auto'), null);
  assert.equal(normalizeAllegiance('scourge'), null);
  assert.equal(normalizeAllegiance('alliance'), 'Alliance');
  assert.equal(normalizeAllegiance('HORDE'), 'Horde');
  assert.equal(normalizeAllegiance('Neutral'), 'Neutral');

  // Omitted / null / unknown allegiance produces byte-identical output.
  const baseIntro = personaIntro('fizzi', 'en');
  assert.equal(personaIntro('fizzi', 'en', { allegiance: null }), baseIntro);
  assert.equal(personaIntro('fizzi', 'en', { allegiance: undefined }), baseIntro);
  assert.equal(personaIntro('fizzi', 'en', { allegiance: 'auto' }), baseIntro);
  assert.ok(!baseIntro.includes('Allegiance:'));

  const baseAcp = buildAcpSystem('', 'fizzi', { canSearch: true, guide: null });
  assert.equal(buildAcpSystem('', 'fizzi', { canSearch: true, guide: null, allegiance: null }), baseAcp);
  assert.equal(hashAnchoredPrefix(buildAcpSystem('', 'fizzi', { canSearch: true, guide: null, allegiance: null })), hashAnchoredPrefix(baseAcp));

  const baseLegacy = buildSystem('', 'fizzi', { canSearch: true, guide: null, topics: null, includeFreshness: false });
  assert.equal(buildSystem('', 'fizzi', { canSearch: true, guide: null, topics: null, includeFreshness: false, allegiance: null }), baseLegacy);

  // Each valid allegiance produces a distinct prefix and distinct anchoredPrefixHash.
  const prefixes = ALLEGIANCES.map((a) => buildAcpSystem('', 'fizzi', { canSearch: true, guide: null, allegiance: a }));
  const hashes = new Set([hashAnchoredPrefix(baseAcp), ...prefixes.map(hashAnchoredPrefix)]);
  assert.equal(hashes.size, 4, 'none + Alliance + Horde + Neutral produce 4 distinct anchoredPrefixHash values');
  assert.match(prefixes[0], /Allegiance: Alliance/);
  assert.match(prefixes[1], /Allegiance: Horde/);
  assert.match(prefixes[2], /Allegiance: Neutral/);

  // Optional per-persona allegianceNote supports map, string template, and function forms.
  const mapDef = { ...PERSONAS.fizzi, allegianceNote: { Horde: 'Custom Horde oath.' } };
  assert.match(renderPersonaIntro(mapDef, 'en', { allegiance: 'Horde' }), /Custom Horde oath\./);
  assert.match(renderPersonaIntro(mapDef, 'en', { allegiance: 'Alliance' }), /Allegiance: Alliance/);

  const strDef = { ...PERSONAS.fizzi, allegianceNote: 'Sworn to {allegiance} banner.' };
  assert.match(renderPersonaIntro(strDef, 'en', { allegiance: 'Neutral' }), /Sworn to Neutral banner\./);

  const fnDef = { ...PERSONAS.fizzi, allegianceNote: (a) => `Stance=${a}.` };
  assert.match(renderPersonaIntro(fnDef, 'en', { allegiance: 'Alliance' }), /Stance=Alliance\./);
});

test('all shared system prompt behavioral invariants survive deduplication and tightening', () => {
  const acp = buildAcpSystem('Server note.', 'rizzik', { canSearch: true, knowledgeOverflow: true });
  const legacy = buildSystem('Server note.', 'rizzik', { canSearch: true });

  for (const sys of [acp, legacy]) {
    // 5-tier source authority ranking.
    assert.match(sys, /1\. Live character state/);
    assert.match(sys, /2\. Server knowledge/);
    assert.match(sys, /3\. Verified World of Warcraft: Forever web search/);
    assert.match(sys, /4\. Forever Almanac/);
    assert.match(sys, /5\. Classic 2004 memory/);

    // Anti-contamination list.
    for (const banned of ['Classic Era', 'Season of Discovery (SoD)', 'Classic 20th Anniversary', 'Turtle WoW', 'Retail']) {
      assert.ok(sys.includes(banned), `anti-contamination includes ${banned}`);
    }

    // Search provenance and blocked domains.
    assert.ok(sys.includes('foreverdb.net'));
    assert.ok(sys.includes('Seen in WoW Forever'));
    assert.ok(sys.includes('403 CloudFront'));
    assert.ok(sys.includes('warcraft.wiki.gg'));
    assert.ok(sys.includes('metaforge.app/wow-forever'));

    // Waypoints, fenced macros, automatic entity linking, summary tag, and strict diegetic voice.
    assert.ok(sys.includes('{{way:ZONE|X,Y|Label}}'), 'format includes waypoint syntax');
    assert.match(sys, /linked automatically/i);
    assert.match(sys, /fenced code block/i);
    assert.match(sys, /<summary>.*<\/summary>/);
    assert.match(sys, /Diegetic voice \(strict\)/);
    assert.ok(sys.includes('según los datos'));
  }

  // Progressive disclosure: ACP with MCP points to search_forever_guide instead of inlining the 10 KB base guide.
  assert.ok(acp.includes('forever_ai_companion_wow'));
  assert.ok(acp.includes('search_forever_guide'));
  assert.ok(!acp.includes('<forever-guide>'), 'MCP-enabled ACP discloses base guide via search_forever_guide');
  assert.match(acp, /seenAt.*live.*cached.*not yet scanned/i);
  assert.match(acp, /Live character state overrides Companion Memory/i);

  // Without MCP, ACP falls back to inlining the fenced base guide.
  const acpNoMcp = buildAcpSystem('Server note.', 'rizzik', { canSearch: true, hasMcp: false });
  assert.ok(acpNoMcp.includes('<forever-guide>'));
  assert.ok(acpNoMcp.includes('</forever-guide>'));

  // Legacy DATA JSON schema and fenced base guide remain intact in buildSystem and omitted in ACP+MCP.
  assert.ok(legacy.includes('## The data you receive'));
  assert.ok(legacy.includes('<forever-guide>'));
  assert.ok(legacy.includes('</forever-guide>'));
  assert.ok(!acp.includes('## The data you receive'));
});

test('turn.js and dispatcher.js forward req.allegiance into buildAcpSystem and buildSystem', async () => {
  // 1. runHybridAcpTurn forwards req.allegiance into anchoredPrefix.
  const seenPrefixes = [];
  const fakeEngine = {
    prompt: async (opts) => {
      seenPrefixes.push(opts.anchoredPrefix);
      return { text: 'Ok.\n<summary>Ok.</summary>', model: 'fake', usage: null };
    },
  };
  const baseArgs = {
    engine: fakeEngine,
    provider: 'claude-code',
    cfg: { ...DEFAULTS, provider: 'claude-code', webSearch: false },
    messages: [],
    buildBaseEngineOpts: ({ anchoredPrefix }) => ({ anchoredPrefix, buildSessionParams: () => ({}) }),
    formatAnswer: (r) => ({ text: r.text, model: r.model }),
  };

  await runHybridAcpTurn({ ...baseArgs, req: { id: 't1', assistant: 'fizzi', question: 'Hi' } });
  await runHybridAcpTurn({ ...baseArgs, req: { id: 't2', assistant: 'fizzi', allegiance: 'Horde', question: 'Hi' } });
  assert.ok(!seenPrefixes[0].includes('Allegiance:'), 'omitted allegiance emits nothing in ACP prefix');
  assert.match(seenPrefixes[1], /Allegiance: Horde/, 'req.allegiance propagates to ACP prefix');
  assert.notEqual(hashAnchoredPrefix(seenPrefixes[0]), hashAnchoredPrefix(seenPrefixes[1]));

  // 2. createTurnDispatcher forwards req.allegiance into buildSystem.
  const capturedSystems = [];
  const processed = new Set();
  const mockDownlink = {
    isProcessed: (id) => processed.has(id),
    markProcessed: (id) => processed.add(id),
    syncCursor: () => {},
    sendControl: () => ({ ok: true }),
    sendReply: () => ({ ok: true }),
    getBudgetTier: () => 'full',
  };
  const dispatcher = createTurnDispatcher({
    cfg: { ...DEFAULTS, provider: 'openai', webSearch: false },
    downlink: mockDownlink,
    contextCache: {},
    transcripts: null,
    usageLedger: null,
    askFn: async (_cfg, sys) => {
      capturedSystems.push(sys);
      return { text: 'Done.\n<summary>Done.</summary>', model: 'mock' };
    },
    log: () => {},
  });

  await dispatcher.submit({ id: 'd1', assistant: 'rizzik', question: 'Hello', context: {} });
  await dispatcher.submit({ id: 'd2', assistant: 'rizzik', allegiance: 'Alliance', question: 'Hello', context: {} });
  assert.ok(!capturedSystems[0].includes('Allegiance:'), 'omitted allegiance emits nothing in legacy system prompt');
  assert.match(capturedSystems[1], /Allegiance: Alliance/, 'req.allegiance propagates to legacy system prompt');
});

test('eval-personas CLI argument parser and conversation analyzer catch summary & repetition issues', () => {
  const defaults = parseEvalArgs([]);
  assert.deepEqual(defaults.personas, EXPECTED_IDS);
  assert.equal(defaults.lang, 'en');
  assert.equal(defaults.allegiance, null);
  assert.equal(defaults.turns, 5);

  const custom = parseEvalArgs(['--persona', 'rizzik', '--lang', 'de', '--allegiance', 'horde', '--turns', '3', '--dry-run']);
  assert.deepEqual(custom.personas, ['rizzik']);
  assert.equal(custom.lang, 'de');
  assert.equal(custom.allegiance, 'Horde');
  assert.equal(custom.turns, 3);
  assert.equal(custom.dryRun, true);

  assert.throws(() => parseEvalArgs(['--persona', 'nobody']), /Unknown persona/);
  assert.throws(() => parseEvalArgs(['--allegiance', 'scourge']), /Unknown --allegiance/);

  const t1 = analyzeTurn({
    rawText: 'Time is money! Head north to finish the quest.\n<summary>Finish the quest north.</summary>',
    cleanText: 'Time is money! Head north to finish the quest.',
    split: { text: 'Time is money! Head north to finish the quest.', summary: 'Finish the quest north.' },
  });
  const t2 = analyzeTurn({
    rawText: 'Time is money! Repair your gear before leaving.\n<summary>According to the data, repair first.</summary>',
    cleanText: 'Time is money! Repair your gear before leaving.',
    split: { text: 'Time is money! Repair your gear before leaving.', summary: 'According to the data, repair first.' },
  });
  const report = analyzeConversation([
    { ...t1, cleanText: 'Time is money! Head north to finish the quest.' },
    { ...t2, cleanText: 'Time is money! Repair your gear before leaving.' },
  ]);
  assert.equal(report.passed, false);
  assert.equal(report.explicitSummaries, 2);
  assert.equal(report.leaks.length, 1, 'catches diegetic leak inside <summary>');
  assert.equal(report.trademarkTotal, 2, 'reports trademark count as diagnostic metric');
  assert.equal(report.repeatedOpeners.length, 1, 'reports repeated openers as diagnostic metric');
});

test('cross-runtime parity: addon Personas.lua and companion personas.js match on ordered IDs, names, devices, and valid palettes', () => {
  for (const [wowLocale, lang] of [['enUS', 'en'], ['esES', 'es'], ['deDE', 'de']]) {
    const raw = runLua(`
      local out = { order = {}, list = {}, palettes = {} }
      for i, id in ipairs(ns.Personas.ORDER) do
        local p = ns.Personas.list[id]
        out.order[i] = id
        out.list[id] = {
          id = p.id,
          name = p.name,
          fullName = p.fullName,
          role = p.role,
          device = p.device,
          palette = p.palette,
          gadget = p.gadget,
          portraits = #(p.portraits or {}),
        }
      end
      for palId, pal in pairs(ns.RuneHalo.PALETTES) do
        out.palettes[palId] = pal
      end
      RESULT = ns.Json.Encode(out)
    `, {}, ['core/Locale.lua', 'core/Json.lua', 'core/CharKey.lua', 'core/Personas.lua', 'transport/RuneHalo.lua'], `GetLocale = function() return "${wowLocale}" end`);

    const lua = JSON.parse(raw);
    assert.deepEqual(lua.order, [...PERSONA_IDS], `${lang}: ordered IDs match`);
    for (const id of PERSONA_IDS) {
      const js = PERSONAS[id];
      const lp = lua.list[id];
      assert.ok(lp, `${lang}: addon defines ${id}`);
      assert.equal(lp.id, js.id, `${lang}: ${id} id`);
      assert.equal(lp.fullName, resolveLocalized(js.names, lang), `${lang}: ${id} fullName`);
      assert.equal(lp.device, resolveLocalized(js.devices, lang), `${lang}: ${id} device`);
      assert.equal(lp.palette, js.palette, `${lang}: ${id} palette`);
      assert.ok(Object.hasOwn(PALETTES, lp.palette), `${lang}: ${id} palette exists in companion PALETTES`);
      assert.ok(Object.hasOwn(lua.palettes, lp.palette), `${lang}: ${id} palette exists in addon PALETTES`);
      assert.ok(lp.portraits >= 1, `${lang}: ${id} has portraits fallback chain`);
      assert.match(lp.gadget, /^Interface\\Icons\\/, `${lang}: ${id} gadget is a WoW icon path`);
    }
    if (lang === 'en') {
      assert.deepEqual(lua.palettes, { ...PALETTES }, 'addon and companion expose identical palettes');
      const ids = PERSONA_IDS.map((id) => PERSONAS[id].palette);
      assert.equal(new Set(ids).size, PERSONA_IDS.length, 'no two Personas share a palette');
      assert.equal(new Set(ids.map((id) => JSON.stringify(PALETTES[id].swatches))).size, PERSONA_IDS.length, 'nor its colours');
      assert.equal(lua.list.korgath.gadget, 'Interface\\Icons\\INV_Misc_Horn_03');
      assert.equal(lua.list.torga.gadget, 'Interface\\Icons\\INV_Relics_TotemofRebirth');
    }
  }
});

test('addon Personas: per-character persistence, unknown ID fallback, allegiance resolution/migration, and /ai assistant <id>', () => {
  const out = runLua(`
    local faction = "Alliance"
    UnitFactionGroup = function() return faction end
    UnitName = function() return "Alden" end
    UnitFullName = function() return "Alden", "Storm" end
    GetRealmName = function() return "" end
    ns.db = {}

    -- Suggested returns Fizzi for Alliance, Rizzik for Horde, Fizzi otherwise.
    local sugA = ns.Personas:Suggested().id
    faction = "Horde"
    local sugH = ns.Personas:Suggested().id
    faction = "Neutral"
    local sugN = ns.Personas:Suggested().id

    -- Unknown stored persona ID falls back safely to Suggested() and Chosen() is false.
    faction = "Alliance"
    ns.db.personas = { ["Alden-Storm"] = "future_custom_id" }
    local unknownChosen = tostring(ns.Personas:Chosen())
    local unknownCurrent = ns.Personas:Current().id

    -- Selecting any of the 8 personas persists per character.
    ns.Personas:Set("veyra")
    local chosenVeyra = tostring(ns.Personas:Chosen()) .. ":" .. ns.Personas:Current().id .. ":" .. ns.db.personas["Alden-Storm"]

    -- Allegiance defaults to auto -> resolves from UnitFactionGroup, overrides cleanly, migrates with CharKey.
    local defaultMode = ns.Personas:Allegiance()
    local resolvedA = ns.Personas:ResolvedAllegiance()
    faction = "Horde"
    local resolvedH = ns.Personas:ResolvedAllegiance()
    faction = "Neutral"
    local resolvedN = ns.Personas:ResolvedAllegiance()
    ns.Personas:SetAllegiance("Alliance")
    local overrideA = ns.Personas:Allegiance() .. ":" .. ns.Personas:ResolvedAllegiance()
    ns.Personas:SetAllegiance("Neutral")
    local overrideN = ns.Personas:Allegiance() .. ":" .. ns.Personas:ResolvedAllegiance()
    ns.Personas:SetAllegiance("auto")
    local backAuto = ns.Personas:Allegiance() .. ":" .. tostring(ns.db.allegiances["Alden-Storm"])

    -- CharKey migration moves db.allegiances[legacy] alongside db.personas[legacy].
    local migDb = { personas = { ["Old-"] = "torga" }, allegiances = { ["Old-"] = "Horde" }, chats = {} }
    local moved = ns.CharKey.Migrate(migDb, "Old-Surname", "Old-")
    local migOut = tostring(moved) .. ":" .. tostring(migDb.personas["Old-Surname"]) .. ":" .. tostring(migDb.allegiances["Old-Surname"]) .. ":" .. tostring(migDb.allegiances["Old-"])

    -- Skyborne portrait fallback resolves safely to a WoW icon file when Skyborne atlases do not exist.
    C_Texture = { GetAtlasInfo = function() return nil end }
    GetFileIDFromPath = function(p) return p == "Interface\\\\Icons\\\\Spell_Nature_Lightning" and 136048 or nil end
    ns.Personas.list.veyra.resolved = nil
    local veyraPortrait = ns.Personas.Portrait(ns.Personas.list.veyra).file or ""

    RESULT = table.concat({
      sugA, sugH, sugN, unknownChosen, unknownCurrent, chosenVeyra,
      defaultMode, resolvedA, resolvedH, resolvedN, overrideA, overrideN, backAuto,
      migOut, veyraPortrait,
    }, "|")
  `, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Personas.lua'], 'GetLocale = function() return "enUS" end');

  assert.deepEqual(out.split('|'), [
    'fizzi', 'rizzik', 'fizzi',
    'false', 'fizzi',
    'true:veyra:veyra',
    'auto', 'Alliance', 'Horde', 'Neutral',
    'Alliance:Alliance', 'Neutral:Neutral', 'auto:nil',
    'true:torga:Horde:nil',
    'Interface\\Icons\\Spell_Nature_Lightning',
  ]);
});

test('transcript store preserves all 8 built-in personas and rejects unknown IDs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-persona-tx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcripts.json');
  const store = createTranscriptStore({ file });

  for (const id of EXPECTED_IDS) {
    store.recordTurn({
      charKey: `Hero-${id}`,
      chatId: `c-${id}`,
      assistant: id,
      message: { id: `m-${id}`, question: 'Hi', answer: 'Hello', status: 'done', t: 1700000000 },
    });
    const b = store.getRestoreBundle(`Hero-${id}`, null);
    assert.equal(b.assistant, id, `persists ${id}`);
  }
  store.recordTurn({
    charKey: 'Hero-unknown',
    chatId: 'c-unk',
    assistant: 'not_a_persona',
    message: { id: 'm-unk', question: 'Hi', answer: 'Hello', status: 'done', t: 1700000000 },
  });
  assert.equal(store.getRestoreBundle('Hero-unknown', null).assistant, null);

  // Reload from disk verifies normalizeCharBucket accepts all 8 personas too.
  store.clearCache();
  for (const id of EXPECTED_IDS) {
    assert.equal(store.getRestoreBundle(`Hero-${id}`, null).assistant, id, `reloads ${id}`);
  }
});

test('changing req.allegiance changes anchoredPrefixHash and rolls over ACP Session cleanly', async () => {
  let seq = 0;
  let storedPrefixHash = null;
  let currentSessionId = null;
  const sessionEvents = [];

  const mockEngine = {
    prompt: async ({ anchoredPrefix, buildPrompt }) => {
      const h = hashAnchoredPrefix(anchoredPrefix);
      const isNewSession = storedPrefixHash === null || storedPrefixHash !== h;
      if (isNewSession) {
        currentSessionId = `sess-${++seq}`;
        storedPrefixHash = h;
      }
      sessionEvents.push({ sessionId: currentSessionId, isNewSession, anchoredPrefix });
      const state = {};
      buildPrompt({ isNewSession, sessionId: currentSessionId, state, capabilities: {} });
      return {
        text: 'Guidance.\n<summary>Guidance.</summary>',
        model: 'fake',
        sessionId: currentSessionId,
        isNewSession,
        reusedSession: !isNewSession,
        turnCount: seq,
      };
    },
  };
  const baseArgs = {
    engine: mockEngine,
    provider: 'claude-code',
    cfg: { ...DEFAULTS, provider: 'claude-code', webSearch: false },
    messages: [],
    buildBaseEngineOpts: ({ anchoredPrefix }) => ({ anchoredPrefix, buildSessionParams: () => ({}) }),
    formatAnswer: (r) => ({ text: r.text, model: r.model }),
  };

  await runHybridAcpTurn({ ...baseArgs, req: { id: 'a1', chat: { id: 'c1' }, assistant: 'veyra', allegiance: 'Alliance', question: 'Route?' } });
  await runHybridAcpTurn({ ...baseArgs, req: { id: 'a2', chat: { id: 'c1' }, assistant: 'veyra', allegiance: 'Alliance', question: 'Next?' } });
  await runHybridAcpTurn({ ...baseArgs, req: { id: 'a3', chat: { id: 'c1' }, assistant: 'veyra', allegiance: 'Horde', question: 'Switched?' } });

  assert.equal(sessionEvents[0].isNewSession, true);
  assert.equal(sessionEvents[1].isNewSession, false, 'same persona + allegiance reuses ACP Session');
  assert.equal(sessionEvents[1].sessionId, sessionEvents[0].sessionId);
  assert.equal(sessionEvents[2].isNewSession, true, 'allegiance change rolls over to fresh ACP Session');
  assert.notEqual(sessionEvents[2].sessionId, sessionEvents[0].sessionId);
  assert.match(sessionEvents[0].anchoredPrefix, /High Order/);
  assert.match(sessionEvents[2].anchoredPrefix, /Windshaper/);
});

test('addon Core:Ask attaches req.assistant (any registered persona) and req.allegiance (auto or override) on Uplink requests', () => {
  const prelude = `
    local function noop() end
    local function mkFrame()
      local f = { scripts = {} }
      return setmetatable(f, { __index = function(t, k)
        if k == "SetScript" then return function(s, e, fn) s.scripts[e] = fn end end
        if k == "HookScript" then return function(s, e, fn) s.scripts[e] = fn end end
        return noop
      end })
    end
    CreateFrame = mkFrame
    UIParent = mkFrame()
    WorldFrame = mkFrame()
    SlashCmdList = {}
    print = noop
    strtrim = function(s) return (s:gsub("^%s+", ""):gsub("%s+$", "")) end
    date = os.date
    time = function() return 1700000000 end
    GetTime = function() return 1000 end
    C_Timer = { After = noop, NewTicker = noop }
    GetLocale = function() return "enUS" end
    UnitName = function() return "Alden" end
    UnitFullName = function() return "Alden", "Storm" end
    GetRealmName = function() return "" end
    TEST_FACTION = "Alliance"
    UnitFactionGroup = function() return TEST_FACTION end
  `;
  const out = runLua(`
    local function noop() end
    ns.db = {}
    ns.Chats:Init()
    ns.UI = { Show = noop, Refresh = noop, SetStatus = noop }
    ns.Live = { RequestFields = function() return nil end }
    ns.Uplink = { PreemptBackground = noop, CanSend = function() return true end }
    ns.Collect = { Links = function() return nil end, Clean = function(s) return s end }

    local captured = {}
    ns.Core.Send = function(_, req)
      captured[#captured + 1] = tostring(req.assistant) .. ":" .. tostring(req.allegiance)
    end

    -- Auto allegiance resolves from UnitFactionGroup("player").
    ns.Personas:Set("veyra")
    ns.Core:Ask("Where to?")
    TEST_FACTION = "Horde"
    ns.Core:Ask("Now?")

    -- Explicit override beats UnitFactionGroup("player").
    ns.Personas:Set("bram")
    ns.Personas:SetAllegiance("Neutral")
    ns.Core:Ask("Neutral?")

    RESULT = table.concat(captured, "|")
  `, {}, ['core/Locale.lua', 'core/Json.lua', 'core/CharKey.lua', 'core/Chats.lua', 'core/Personas.lua', 'core/Core.lua'], prelude);

  assert.equal(out, 'veyra:Alliance|veyra:Horde|bram:Neutral');
});
