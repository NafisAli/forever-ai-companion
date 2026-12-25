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
import { hashAnchoredPrefix } from '../src/acp/engine.js';
import { runHybridAcpTurn } from '../src/acp/turn.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { DEFAULTS } from '../src/config.js';
import {
  analyzeConversation,
  analyzeTurn,
  parseEvalArgs,
} from '../scripts/eval-personas.js';

test('prompt.js re-exports DEFAULT_PERSONA and personaIntro from personas.js', () => {
  assert.equal(PROMPT_DEFAULT_PERSONA, DEFAULT_PERSONA);
  assert.equal(DEFAULT_PERSONA, 'fizzi');
  assert.equal(promptPersonaIntro, personaIntro);
  assert.deepEqual(PERSONA_IDS, ['fizzi', 'rizzik']);
  assert.deepEqual(ALLEGIANCES, ['Alliance', 'Horde', 'Neutral']);
});

test('built-in personas expose the lean schema with en/es/de names, devices, and safe fallback', () => {
  for (const id of PERSONA_IDS) {
    const def = PERSONAS[id];
    assert.equal(def.id, id);
    assert.equal(typeof def.role, 'string');
    assert.equal(typeof def.voice, 'string');
    assert.ok(def.role.includes('{name}') && def.role.includes('{device}'));
    for (const lang of ['en', 'es', 'de']) {
      assert.ok(def.names[lang], `${id} has ${lang} name`);
      assert.ok(def.devices[lang], `${id} has ${lang} device`);
    }
  }

  // Localized names & devices preserved across en/es/de.
  assert.match(personaIntro('fizzi', 'en'), /Fizzi Sparkwrench.*Pocket Gnomish Communicator/);
  assert.match(personaIntro('fizzi', 'es'), /Fizzi Chispatuerca.*Comunicador Gnómico de Bolsillo/);
  assert.match(personaIntro('fizzi', 'de'), /Fizzi Funkenschlüssel.*Gnomischer Taschenkommunikator/);
  assert.match(personaIntro('rizzik', 'en'), /Rizzik Fastfuse.*Goblin Deluxe Transmitter/);
  assert.match(personaIntro('rizzik', 'es'), /Rizzik Bujíaveloz.*Transmisor Goblin Deluxe/);
  assert.match(personaIntro('rizzik', 'de'), /Rizzik Schnellzünder.*Goblin-Deluxe-Sender/);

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
  assert.deepEqual(defaults.personas, ['fizzi', 'rizzik']);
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
