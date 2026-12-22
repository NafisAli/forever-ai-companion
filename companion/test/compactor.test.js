// Compactor tests: 3-tier compact rendering + token-size reduction,
// buildAcpSystem rules (#31 + ADR-0012 + anti-contamination), transactional
// Context Deltas (+/-/~/rollback/alt-switch), dual-band companion-driven
// Auto-Compaction (soft background + preemption, hard inline + overflow retry,
// /compact rescue + req.history fallback, onCompactionSummary), and E2E
// Antigravity HTTP /mcp + Claude ACP type: "acp" hybrid turns.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env, loadConfig, applyPreset, wowPaths } from '../src/config.js';
import { createDownlink, ensurePool } from '../src/downlink/pool.js';
import { createAcpEngine } from '../src/acp/engine.js';
import { createTurnToolPolicy } from '../src/acp/tool-policy.js';
import { DEFAULT_CLAUDE_ACP_VERSION, claudeAcpEntrypoint, claudeAcpInstallDir } from '../src/acp/claude.js';
import { resetAntigravityAuthCache } from '../src/acp/antigravity.js';
import { createForeverAlmanac, parseGuide } from '../src/context/almanac.js';
import { buildAcpSystem } from '../src/context/prompt.js';
import { createWowMcpServer } from '../src/context/wow-mcp.js';
import {
  SOFT_CONTEXT_CAP, HARD_CONTEXT_CAP, SOFT_TURN_BACKSTOP, SOFT_TURN_BACKSTOP_NO_USAGE,
  buildContextTurn, buildHistoryFallbackSummary, createCompactionCoordinator,
  evaluateCompaction, isContextOverflowError, renderCompactContext,
} from '../src/context/compactor.js';
import { ask, closeProviderSessions, setCompactionSummaryHook } from '../src/providers/index.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { runInLang } from '../src/i18n.js';

function heavyLevel60Context() {
  const knownRecipes = ['Engineering', 'Leatherworking', 'Cooking'].map((profession) => ({
    profession,
    rank: 300,
    max: 300,
    seenAt: '2026-12-15 18:00',
    recipes: Array.from({ length: 50 }, (_, i) => ({
      name: `${profession} Schematic #${i + 1}`,
      difficulty: i % 4 === 0 ? 'orange' : i % 4 === 1 ? 'yellow' : i % 4 === 2 ? 'green' : 'grey',
      canMake: i % 3,
      reagents: `2x Rugged Leather, 4x Thorium Bar, 1x Core Element ${i}`,
    })),
  }));
  const inventory = Array.from({ length: 45 }, (_, i) => ({
    name: `Bag Item ${i + 1}`,
    itemId: 5000 + i,
    count: (i % 5) + 1,
    quality: i % 5 === 0 ? 'rare' : 'common',
    type: i % 3 === 0 ? 'Armor' : 'Trade Goods',
    ...(i % 3 === 0 ? { equipSlot: 'INVTYPE_LEGS', itemLevel: 58, stats: { AGILITY: 15, STAMINA: 12 }, effects: ['Equip: +1% Hit.'] } : {}),
  }));
  const bank = {
    seenAt: '2026-12-14 21:00',
    items: Array.from({ length: 40 }, (_, i) => ({
      name: `Bank Material ${i + 1}`,
      itemId: 7000 + i,
      count: 20,
      quality: 'uncommon',
    })),
  };
  const gear = ['head', 'neck', 'shoulder', 'back', 'chest', 'wrist', 'hands', 'waist', 'legs', 'feet', 'finger1', 'finger2', 'trinket1', 'trinket2', 'mainHand', 'ranged']
    .map((slot, i) => ({
      slot,
      itemId: 16800 + i,
      name: `Giantstalker ${slot}`,
      quality: 'epic',
      itemLevel: 66,
      durabilityPct: 90 - (i % 20),
      enchanted: true,
      stats: { AGILITY: 18, STAMINA: 14, CRIT_RATING: 1 },
      effects: ['Equip: Improves critical strike by 1%.', 'Set (3): Enhances Mend Pet.'],
    }));
  const quests = Array.from({ length: 12 }, (_, i) => ({
    id: 94000 + i,
    title: `Hyjal Operation Part ${i + 1}`,
    level: 60,
    zone: 'Mount Hyjal',
    objectives: [`[ ] Corrupted Shard: ${i % 5}/10`],
    goal: 'Detailed quest story prose explaining why Nordrassil needs heroes to cleanse the tainted glade. '.repeat(2),
    nextStep: 'Speak to Keeper Remulos',
    where: { zone: 'Mount Hyjal', x: 52.1, y: 41.3 },
    waypoint: { zone: 'Mount Hyjal', x: 55.0, y: 82.8 },
    distanceYards: 320,
    rewardXp: 6800,
    rewardMoney: '3g 50s 0c',
    rewardChoices: [{ itemId: 80000 + i, name: `Hyjal Ring ${i}`, itemLevel: 62, stats: { STAMINA: 15, AGILITY: 12 } }],
  }));

  return {
    client: { version: '1.60.1', build: 71346, locale: 'enUS' },
    character: {
      name: 'Sharp',
      realm: 'Forever',
      level: 60,
      race: 'Dwarf',
      raceToken: 'Dwarf',
      class: 'Hunter',
      classToken: 'HUNTER',
      faction: 'Alliance',
      xp: 0,
      xpMax: 1,
      restedXp: 1500,
      restedPctOfLevel: 0.7,
      money: '412g 15s 0c',
      hearthstoneBind: 'Ironforge',
    },
    position: { zone: 'Mount Hyjal', subzone: 'Tainted Foothills', x: 54.2, y: 80.1 },
    bags: { freeSlots: 12, totalSlots: 84, containers: ['Traveler\'s Backpack', 'Ancient Sinew Wrapped Lamina'] },
    ammo: { name: 'Doomshot', equipped: 1200 },
    lowestDurabilityPct: 71,
    group: { size: 1 },
    buffs: [{ name: 'Aspect of the Hawk' }],
    specialization: { spec: 'Marksmanship', role: 'DAMAGER', talents: { trees: [{ name: 'Marksmanship', points: 31 }, { name: 'Beast Mastery', points: 20 }] } },
    stats: { itemLevel: 64.2, agility: 310, stamina: 245, rangedAttackPower: 980, rangedCritPct: 19.4 },
    professions: [{ name: 'Engineering', rank: 300, max: 300 }, { name: 'Leatherworking', rank: 300, max: 300 }],
    lockouts: [{ name: 'The Barrow Deeps', players: 10, difficulty: 'Normal', resetHours: 112 }],
    currencies: [{ name: 'Merchant\'s Favor', quantity: 420 }],
    pet: { name: 'Fang', level: 60, family: 'Cat', happiness: 'happy', damagePct: 125, abilities: ['Claw (Rank 8) [autocast on]'] },
    gear,
    quests,
    inventory,
    bank,
    knownRecipes,
    spells: [{ tab: 'Marksmanship', spells: Array.from({ length: 40 }, (_, i) => `Shot ${i}`) }],
    actionBars: Array.from({ length: 30 }, (_, i) => `Ability ${i} [${i}]`),
    spellsNotOnBars: ['Eyes of the Beast'],
    reputations: Array.from({ length: 15 }, (_, i) => ({ name: `Faction ${i}`, standing: 'Honored', progress: '100/12000' })),
    knownFlightPaths: Array.from({ length: 25 }, (_, i) => `Flight Node ${i}`),
    auctionPrices: Array.from({ length: 20 }, (_, i) => ({ name: `Bag Item ${i + 1}`, itemId: 5000 + i, price: '2g 0s 0c' })),
    localTime: '2026-12-16 20:14',
    serverTime: '20:14',
  };
}

test('3-tier compact renderer achieves major size reduction, omits Tier-3 payloads inline, and buildAcpSystem stays lean & rule-aligned', () => {
  const ctx = heavyLevel60Context();
  const rawJsonBytes = Buffer.byteLength(JSON.stringify(ctx), 'utf8');
  const rendered = renderCompactContext(ctx, { charKey: 'Sharp-Forever', hasMcp: true });
  const compactBytes = Buffer.byteLength(rendered.text, 'utf8');

  assert.ok(rawJsonBytes > 25000, `expected heavy L60 snapshot (>25 KB), got ${rawJsonBytes}`);
  assert.ok(compactBytes < rawJsonBytes * 0.25, `expected >75% reduction (${compactBytes} vs ${rawJsonBytes})`);
  assert.match(rendered.text, /Sharp L60 Dwarf Hunter/);
  assert.match(rendered.text, /Rested: 1500 XP \(0\.7% lvl\)/);
  assert.match(rendered.text, /MCP tools \(forever_ai_companion_wow\): get_storage.*get_recipes.*get_abilities.*get_world_state.*get_open_window.*search_forever_guide/);
  assert.equal(rendered.text.includes('Engineering Schematic #1'), false, 'knownRecipes omitted inline');
  assert.equal(rendered.text.includes('Bank Material 1'), false, 'bank omitted inline');
  assert.equal(rendered.text.includes('Flight Node 1'), false, 'knownFlightPaths omitted inline');
  assert.equal(rendered.text.includes('Detailed quest story prose'), false, 'full quest goals omitted inline');

  const acpSys = buildAcpSystem('Custom server rule.', 'fizzi', { canSearch: true, knowledgeOverflow: true });
  assert.ok(acpSys.includes('foreverdb.net'));
  assert.ok(acpSys.includes('403 CloudFront'));
  assert.ok(acpSys.includes('warcraft.wiki.gg'));
  assert.ok(acpSys.includes('metaforge.app/wow-forever'));
  assert.ok(acpSys.includes('Season of Discovery (SoD)'));
  assert.ok(acpSys.includes('Turtle WoW'));
  assert.ok(acpSys.includes('forever_ai_companion_wow'));
  assert.ok(acpSys.includes('Additional Server knowledge notes exceed the inline budget'));
  assert.equal(acpSys.includes('## The data you receive'), false, 'omits 7.6 KB legacy JSON schema');
  assert.equal(acpSys.includes('## Date and version'), false, 'excludes dynamic freshness from anchored prefix');
});

test('transactional Context Deltas send minimal diffs, ignore minute ticks, reset cleanly on alt switch, and rollback on failure', () => {
  const turn1Ctx = {
    character: { name: 'Sharp', realm: 'Forever', level: 30, money: '10g 0s 0c' },
    position: { zone: 'Stranglethorn Vale', x: 30.1, y: 20.5 },
    quests: [
      { id: 100, title: 'Raptor Mastery', level: 32, objectives: ['[ ] Raptors: 3/10'] },
      { id: 101, title: 'Panther Mastery', level: 34, objectives: ['[ ] Panthers: 0/10'] },
      { id: 102, title: 'Tiger Mastery', level: 31, objectives: ['[x] Tigers: 10/10'] },
      { id: 103, title: 'Supply Run', level: 30, objectives: ['[ ] Crates: 2/5'] },
    ],
    inventory: Array.from({ length: 15 }, (_, i) => ({ name: `Item ${i}`, itemId: 1000 + i, count: 1 })),
    localTime: '2026-12-16 20:05',
  };

  const t1 = buildContextTurn({ prevSnapshot: null, context: turn1Ctx, charKey: 'Sharp-Forever' });
  assert.equal(t1.mode, 'baseline');

  // Minute tick only (20:05 -> 20:59) produces zero delta noise.
  const tUnchanged = buildContextTurn({
    prevSnapshot: t1.snapshot,
    context: { ...turn1Ctx, localTime: '2026-12-16 20:59' },
    charKey: 'Sharp-Forever',
  });
  assert.equal(tUnchanged.mode, 'delta');
  assert.deepEqual(tUnchanged.changedSections, []);
  assert.equal(tUnchanged.text, '[Character state unchanged since last turn.]');

  // Small quest progress + bag stack update emits +/-/~ delta (shorter than full replacement).
  const turn2Ctx = structuredClone(turn1Ctx);
  turn2Ctx.quests[0].objectives = ['[ ] Raptors: 4/10'];
  turn2Ctx.inventory[0].count = 2;
  const t2 = buildContextTurn({ prevSnapshot: t1.snapshot, context: turn2Ctx, charKey: 'Sharp-Forever' });
  assert.equal(t2.mode, 'delta');
  assert.match(t2.text, /~ #100: Raptor Mastery/);
  assert.match(t2.text, /~ #1000: Item 0 x2/);
  assert.equal(t2.text.includes('Tiger Mastery'), false, 'unchanged quests omitted');
  assert.equal(t2.text.includes('Item 14'), false, 'unchanged inventory omitted');

  // Alt character switch mid-Chat resets baseline cleanly without rollover.
  const altCtx = {
    character: { name: 'Bankalt', realm: 'Forever', level: 5, money: '500g 0s 0c' },
    position: { zone: 'Stormwind City', x: 52.1, y: 61.0 },
  };
  const tAlt = buildContextTurn({ prevSnapshot: t2.snapshot, context: altCtx, charKey: 'Bankalt-Forever' });
  assert.equal(tAlt.mode, 'alt_reset');
  assert.match(tAlt.text, /Character switched: Sharp-Forever -> Bankalt-Forever/);
  assert.match(tAlt.text, /Bankalt L5/);
});

test('evaluateCompaction enforces dual-band token caps and 100/50 turn backstops', () => {
  // 1M context window caps soft at 320k and hard at 400k (NOT 600k/800k).
  const oneM = evaluateCompaction({ contextUsage: { used: 319_999, size: 1_000_000 }, turnCount: 5 });
  assert.equal(oneM.band, 'none');
  assert.equal(oneM.softLimit, SOFT_CONTEXT_CAP);
  assert.equal(oneM.hardLimit, HARD_CONTEXT_CAP);

  assert.equal(evaluateCompaction({ contextUsage: { used: 320_000, size: 1_000_000 }, turnCount: 5 }).band, 'soft');
  assert.equal(evaluateCompaction({ contextUsage: { used: 400_000, size: 1_000_000 }, turnCount: 5 }).band, 'hard');

  // 200k context window scales proportionally: 60% = 120k, 80% = 160k.
  const small = evaluateCompaction({ contextUsage: { used: 120_000, size: 200_000 }, turnCount: 2 });
  assert.equal(small.band, 'soft');
  assert.equal(small.softLimit, 120_000);
  assert.equal(small.hardLimit, 160_000);
  assert.equal(evaluateCompaction({ contextUsage: { used: 160_000, size: 200_000 }, turnCount: 2 }).band, 'hard');

  // Turn backstops: 100 when usage_update present, 50 when absent.
  assert.equal(evaluateCompaction({ contextUsage: { used: 1000, size: 200_000 }, turnCount: SOFT_TURN_BACKSTOP - 1 }).band, 'none');
  assert.equal(evaluateCompaction({ contextUsage: { used: 1000, size: 200_000 }, turnCount: SOFT_TURN_BACKSTOP }).band, 'soft');
  assert.equal(evaluateCompaction({ contextUsage: null, turnCount: SOFT_TURN_BACKSTOP_NO_USAGE - 1 }).band, 'none');
  assert.equal(evaluateCompaction({ contextUsage: null, turnCount: SOFT_TURN_BACKSTOP_NO_USAGE }).band, 'soft');

  assert.equal(isContextOverflowError(new Error('prompt is too long: 420000 tokens exceeds maximum context length')), true);
  assert.equal(isContextOverflowError(new Error('QUOTA_EXHAUSTED: 429 rate limit')), false);
});

const FAKE_COMPACT_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_COMPACT_LOG;
const modeFile = process.env.FAKE_COMPACT_MODE_FILE;
const getCtrl = () => {
  try { return modeFile && fs.existsSync(modeFile) ? JSON.parse(fs.readFileSync(modeFile, 'utf8')) : {}; }
  catch { return {}; }
};
const record = (x) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(x);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};
let buf = '';
let nextSid = 0;
let activeCancel = null;
let askedTools = null;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

process.stdin.on('data', (chunk) => {
  buf += String(chunk);
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (String(msg.id).startsWith('perm-')) {
      record({ cmd: 'perm', id: msg.id, optionId: msg.result?.outcome?.optionId });
      if (askedTools && --askedTools.left === 0) askedTools.done();
      continue;
    }
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'FakeCompactACP', version: '1.0' },
          agentCapabilities: { sessionCapabilities: { resume: {} } },
        },
      });
    } else if (msg.method === 'session/new') {
      const sid = 'cs-' + (++nextSid);
      record({ cmd: 'new', sessionId: sid });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [] } });
    } else if (msg.method === 'session/cancel') {
      record({ cmd: 'cancel', sessionId: msg.params.sessionId });
      if (activeCancel && activeCancel.sid === msg.params.sessionId) {
        clearTimeout(activeCancel.timer);
        const pid = activeCancel.id;
        activeCancel = null;
        send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
      }
    } else if (msg.method === 'session/prompt') {
      const text = msg.params.prompt[0].text;
      const ctrl = getCtrl();
      record({ cmd: 'prompt', sessionId: msg.params.sessionId, text });

      if (text.includes('Our adventure log is getting long')) {
        if (ctrl.failSummary) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'summary failed' } });
          continue;
        }
        if (ctrl.slowSummary) {
          activeCancel = { id: msg.id, sid: msg.params.sessionId, timer: null };
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'state_update', state: 'running' } } });
          continue;
        }
        // Ask for two tools first, and answer once both are settled.
        const options = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }];
        askedTools = { left: 2, done() {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Handoff: Player seeks Barrow Deeps gear.' } } } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } });
        } };
        send({ jsonrpc: '2.0', id: 'perm-web', method: 'session/request_permission', params: { sessionId: msg.params.sessionId, options, toolCall: { toolCallId: 'p1', name: 'WebSearch', kind: 'search', rawInput: { query: 'x' } } } });
        send({ jsonrpc: '2.0', id: 'perm-wow', method: 'session/request_permission', params: { sessionId: msg.params.sessionId, options, toolCall: { toolCallId: 'p2', name: 'mcp__forever_ai_companion_wow__get_storage', kind: 'other' } } });
        continue;
      }

      if (text === '/compact') {
        if (ctrl.failCompact) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'compact failed' } });
          continue;
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Rescued compact digest.' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        continue;
      }

      if (ctrl.overflowOnce) {
        if (modeFile) fs.writeFileSync(modeFile, JSON.stringify({ ...ctrl, overflowOnce: false }));
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'maximum context length exceeded' } });
        continue;
      }

      const used = ctrl.nextUsed ?? 5000;
      const size = ctrl.nextSize ?? 1_000_000;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used, size } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply OK' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } } });
    }
  }
});
`;

test('compactor coordinates soft background rollover, preemption, hard inline compaction, /compact rescue, history fallback, and onCompactionSummary', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-compactor-'));
  const script = path.join(dir, 'fake-compact.mjs');
  const logFile = path.join(dir, 'log.json');
  const modeFile = path.join(dir, 'mode.json');
  fs.writeFileSync(script, FAKE_COMPACT_ACP);
  fs.writeFileSync(modeFile, JSON.stringify({}));
  process.env.FAKE_COMPACT_LOG = logFile;
  process.env.FAKE_COMPACT_MODE_FILE = modeFile;

  const engine = createAcpEngine({ storeFile: null, idleTimeoutMs: 60000 });
  const hooks = [];
  const hookWaiters = [];
  const nextHook = () => new Promise((resolve) => hookWaiters.push(resolve));
  const compactor = createCompactionCoordinator({
    engine,
    defaultBackgroundDelayMs: 40,
    onCompactionSummary: (payload) => {
      hooks.push(payload);
      const w = hookWaiters.shift();
      if (w) w(payload);
    },
  });
  t.after(async () => {
    compactor.cancelAll();
    await engine.close();
    delete process.env.FAKE_COMPACT_LOG;
    delete process.env.FAKE_COMPACT_MODE_FILE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const baseOpts = {
    provider: 'test-acp',
    bin: process.execPath,
    args: [script],
    cwd: dir,
    timeoutMs: 10000,
    anchoredPrefix: 'System anchor',
  };

  // 1. Soft background compaction on chat-1 retires cs-1 cleanly without touching chat-other.
  await engine.prompt({ ...baseOpts, sessionKey: 'chat-1', prompt: 'Turn 1' });
  await engine.prompt({ ...baseOpts, sessionKey: 'chat-other', prompt: 'Other chat' });
  const firstHook = nextHook();
  compactor.scheduleBackgroundCompaction({
    provider: 'test-acp',
    chatId: 'chat-1',
    charKey: 'Sharp-Forever',
    enginePromptOpts: { ...baseOpts, sessionKey: 'chat-1', toolPolicy: createTurnToolPolicy({ webSearch: true, wowMcp: true }) },
    history: [{ q: 'Turn 1', a: 'Reply OK' }],
    delayMs: 20,
  });

  await firstHook;
  assert.deepEqual(
    JSON.parse(fs.readFileSync(logFile, 'utf8')).filter((c) => c.cmd === 'perm').map((c) => [c.id, c.optionId]),
    [['perm-web', 'reject'], ['perm-wow', 'reject']],
    'a Handoff Summary call may use no tools, whatever its Chat may use',
  );
  assert.equal(engine.getSessionInfo('test-acp', 'chat-1'), null, 'chat-1 retired after background rollover');
  assert.equal(engine.getSessionInfo('test-acp', 'chat-other')?.sessionId, 'cs-2', 'other chat unaffected');
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].chatId, 'chat-1');
  assert.equal(hooks[0].charKey, 'Sharp-Forever');
  assert.match(hooks[0].summary, /Handoff: Player seeks Barrow Deeps gear/);

  // Next turn in chat-1 receives pendingHandoff and creates fresh session cs-3.
  let seenHandoff = null;
  const rNext = await engine.prompt({
    ...baseOpts,
    sessionKey: 'chat-1',
    buildPrompt: ({ isNewSession, pendingHandoff }) => {
      seenHandoff = pendingHandoff;
      assert.equal(isNewSession, true);
      return 'Follow-up after rollover';
    },
  });
  assert.equal(rNext.sessionId, 'cs-3');
  assert.match(seenHandoff.summary, /Handoff: Player seeks Barrow Deeps gear/);

  // 2. Preemption cancels an in-flight slow background compaction cleanly without clobbering cs-3.
  fs.writeFileSync(modeFile, JSON.stringify({ slowSummary: true }));
  let markSlowRunning;
  const slowRunning = new Promise((resolve) => { markSlowRunning = resolve; });
  compactor.scheduleBackgroundCompaction({
    provider: 'test-acp',
    chatId: 'chat-1',
    charKey: 'Sharp-Forever',
    enginePromptOpts: {
      ...baseOpts,
      sessionKey: 'chat-1',
      onUpdate: (ev) => { if (ev?.type === 'status' && ev.state === 'running') markSlowRunning(); },
    },
    delayMs: 5,
  });
  await slowRunning;
  const preRes = await compactor.preemptBackground({ provider: 'test-acp', chatId: 'chat-1' });
  assert.equal(preRes.preempted, true);
  assert.equal(engine.getPendingHandoff('test-acp', 'chat-1'), null, 'preempted background must not commit handoff');
  assert.equal(engine.getSessionInfo('test-acp', 'chat-1')?.sessionId, 'cs-3', 'session cs-3 preserved');

  // 3. Hard inline compaction with summary failure -> 1x /compact rescue succeeds!
  fs.writeFileSync(modeFile, JSON.stringify({ failSummary: true }));
  const inlineUpdates = [];
  const rescued = await compactor.runInlineCompaction({
    provider: 'test-acp',
    chatId: 'chat-1',
    charKey: 'Sharp-Forever',
    enginePromptOpts: { ...baseOpts, sessionKey: 'chat-1' },
    history: [{ q: 'What raid?', a: 'Barrow Deeps.' }],
    onUpdate: (ev) => inlineUpdates.push(ev),
  });
  assert.equal(rescued.source, 'compact_rescue');
  assert.equal(rescued.summary, 'Rescued compact digest.');
  assert.deepEqual(inlineUpdates.map((u) => u.status), ['in_progress', 'completed']);

  // 4. Hard inline compaction when BOTH summary AND /compact fail -> silent req.history fallback!
  fs.writeFileSync(modeFile, JSON.stringify({ failSummary: true, failCompact: true }));
  const fallbackRes = await compactor.runInlineCompaction({
    provider: 'test-acp',
    chatId: 'chat-1',
    charKey: 'Sharp-Forever',
    enginePromptOpts: { ...baseOpts, sessionKey: 'chat-1' },
    history: [{ q: 'Where is Barrow Deeps?', a: 'Under Mount Hyjal.' }],
  });
  assert.equal(fallbackRes.source, 'history_fallback');
  assert.match(fallbackRes.summary, /Where is Barrow Deeps/);
  assert.match(fallbackRes.summary, /Under Mount Hyjal/);
  assert.match(buildHistoryFallbackSummary([{ q: 'Hi', a: 'Hello' }]), /Hi/);
});

test('turn dispatcher invokes afterDelivery background compaction after Downlink reply', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-watch-after-'));
  const wowDir = path.join(dir, '_forever_');
  const stateFile = path.join(dir, 'state.json');
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  resetAntigravityAuthCache();

  const script = path.join(dir, 'fake-agy-after.mjs');
  const agyBody = `
    let buf = '';
    const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    process.stdin.on('data', (c) => {
      buf += String(c);
      const lines = buf.split(/\\r?\\n/); buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        const m = JSON.parse(l);
        if (m.method === 'initialize') {
          send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } }, mcpCapabilities: { http: true } } } });
        } else if (m.method === 'session/list') {
          send({ jsonrpc: '2.0', id: m.id, result: { sessions: [] } });
        } else if (m.method === 'session/new') {
          send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'agy-s-1', configOptions: [] } });
        } else if (m.method === 'session/prompt') {
          const text = m.params.prompt[0].text;
          if (text.includes('Our adventure log is getting long')) {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Watcher handoff ready.' } } } });
            send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
            continue;
          }
          // Exceed soft band (320k) to trigger afterDelivery background compaction!
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'usage_update', used: 330000, size: 1048576 } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Go to Mount Hyjal.' } } } });
          send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } });
        }
      }
    });
  `;
  fs.writeFileSync(script, agyBody);
  const bin = process.platform === 'win32' ? path.join(dir, 'agy.cmd') : path.join(dir, 'agy');
  if (process.platform === 'win32') fs.writeFileSync(bin, `@node "%~dp0fake-agy-after.mjs" %*\r\n`);
  else fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });

  ensurePool(wowDir, { poolSize: 10 });
  const downlink = createDownlink({ wowDir, stateFile, poolSize: 10 });
  const seenHooks = [];
  let resolveWatcherHook;
  const watcherHookReady = new Promise((resolve) => { resolveWatcherHook = resolve; });
  setCompactionSummaryHook((p) => { seenHooks.push(p); resolveWatcherHook(p); });

  t.after(async () => {
    setCompactionSummaryHook(null);
    await closeProviderSessions();
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'antigravity', timeoutMs: 20000 });
  cfg.antigravity = { ...cfg.antigravity, bin };

  const dispatcher = createTurnDispatcher({
    cfg,
    downlink,
    system: () => '',
    contextCache: {},
    almanac: createForeverAlmanac({ autoStart: false }),
    log: () => {},
  });
  const ans = await dispatcher.submit({
    id: 'w-1',
    charKey: 'Sharp-Forever',
    chat: { id: 'watch-chat-1', title: 'Hyjal' },
    question: 'Where next?',
    context: { character: { name: 'Sharp', level: 60 }, position: { zone: 'Winterspring' } },
  });

  assert.equal(ans.ok, true);
  assert.equal(ans.text, 'Go to Mount Hyjal.');

  // Wait for post-Downlink background compaction hook deterministically.
  await watcherHookReady;
  assert.equal(seenHooks.length, 1);
  assert.equal(seenHooks[0].chatId, 'watch-chat-1');
  assert.equal(seenHooks[0].charKey, 'Sharp-Forever');
  assert.equal(seenHooks[0].provider, 'antigravity');
  assert.equal(seenHooks[0].summary, 'Watcher handoff ready.');
});

test('Antigravity HTTP /mcp and Claude ACP type: "acp" run full hybrid turns end-to-end', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-e2e-hybrid-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  resetAntigravityAuthCache();

  // Fake Antigravity server that calls localhost HTTP /mcp `get_storage`.
  const agyScript = path.join(dir, 'fake-agy-http-mcp.mjs');
  const agyLog = path.join(dir, 'agy-http-log.json');
  fs.writeFileSync(agyScript, `
    import fs from 'node:fs';
    const logFile = process.env.FAKE_HYBRID_AGY_LOG;
    const record = (x) => {
      const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
      prev.push(x); fs.writeFileSync(logFile, JSON.stringify(prev));
    };
    let buf = '', mcpCfg = null;
    const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    process.stdin.on('data', async (c) => {
      buf += String(c);
      const lines = buf.split(/\\r?\\n/); buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        const m = JSON.parse(l);
        if (m.method === 'initialize') {
          send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } }, mcpCapabilities: { http: true } } } });
        } else if (m.method === 'session/list') {
          send({ jsonrpc: '2.0', id: m.id, result: { sessions: [] } });
        } else if (m.method === 'session/new') {
          mcpCfg = m.params.mcpServers?.find((s) => s.type === 'http') || null;
          record({ cmd: 'new', anchor: m.params._meta?.antigravity?.systemPrompt?.append, mcpCfg });
          send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'agy-h-1', configOptions: [] } });
        } else if (m.method === 'session/set_model' || m.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: m.id, result: {} });
        } else if (m.method === 'session/prompt') {
          record({ cmd: 'prompt', text: m.params.prompt[0].text });
          let bankName = null;
          if (mcpCfg) {
            const authHeader = mcpCfg.headers.find((h) => h.name === 'Authorization')?.value;
            const res = await fetch(mcpCfg.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: authHeader },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_storage', arguments: { scope: 'bank' } } }),
            });
            const body = await res.json();
            bankName = body.result.structuredContent.bank.items[0].name;
          }
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Found ' + bankName } } } });
          send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 10 } } });
        }
      }
    });
  `);
  const agyBin = process.platform === 'win32' ? path.join(dir, 'agy.cmd') : path.join(dir, 'agy');
  if (process.platform === 'win32') fs.writeFileSync(agyBin, `@node "%~dp0fake-agy-http-mcp.mjs" %*\r\n`);
  else fs.writeFileSync(agyBin, `#!/bin/sh\nexec "${process.execPath}" "${agyScript}" "$@"\n`, { mode: 0o755 });
  process.env.FAKE_HYBRID_AGY_LOG = agyLog;

  // Fake Claude ACP v2 server that calls in-process `type: "acp"` `mcp/message`.
  const claudeEntry = claudeAcpEntrypoint(claudeAcpInstallDir(DEFAULT_CLAUDE_ACP_VERSION));
  fs.mkdirSync(path.dirname(claudeEntry), { recursive: true });
  const claudeLog = path.join(dir, 'claude-hybrid-log.json');
  process.env.FAKE_HYBRID_CLAUDE_LOG = claudeLog;
  fs.writeFileSync(claudeEntry, `
    import fs from 'node:fs';
    const logFile = process.env.FAKE_HYBRID_CLAUDE_LOG;
    const record = (x) => {
      const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
      prev.push(x); fs.writeFileSync(logFile, JSON.stringify(prev));
    };
    let buf = '', reqId = 400;
    const pending = new Map();
    const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    const callClient = (method, params) => new Promise((resolve) => {
      const id = reqId++; pending.set(id, resolve); send({ jsonrpc: '2.0', id, method, params });
    });
    process.stdin.on('data', async (c) => {
      buf += String(c);
      const lines = buf.split(/\\r?\\n/); buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        const m = JSON.parse(l);
        if (m.id !== undefined && !m.method && pending.has(m.id)) {
          const done = pending.get(m.id); pending.delete(m.id); done(m); continue;
        }
        if (m.method === 'initialize') {
          send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 2, info: { name: 'FakeClaudeHybrid', version: '0.117.1' }, capabilities: { session: { mcp: { acp: {} }, systemPrompt: { mode: { override: {} } }, compaction: {} } } } });
        } else if (m.method === 'session/new') {
          record({ cmd: 'new', mcpServers: m.params.mcpServers, prefix: m.params.systemPrompt.content[0].text });
          send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'cc-h-1', configOptions: [] } });
        } else if (m.method === 'session/set_model' || m.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: m.id, result: {} });
        } else if (m.method === 'session/prompt') {
          const mcpRes = await callClient('mcp/message', {
            serverId: 'forever_ai_companion_wow',
            method: 'tools/call',
            params: { name: 'get_recipes', arguments: { profession: 'Alchemy' } },
          });
          record({ cmd: 'prompt', text: m.params.prompt[0].text, profs: mcpRes.result.structuredContent.professions });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Craft Elixir!' } } } });
          send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, cachedReadTokens: 20, outputTokens: 8 } } });
        }
      }
    });
  `);

  t.after(async () => {
    await closeProviderSessions();
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    delete process.env.FAKE_HYBRID_AGY_LOG;
    delete process.env.FAKE_HYBRID_CLAUDE_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const almanac = createForeverAlmanac({ autoStart: false });
  const cache = {
    'Thoradin-Forever': {
      bank: { hash: 1, seenAt: '2026-12-16 10:00', value: { seenAt: '2026-12-16 10:00', items: [{ name: 'Arcanite Bar', itemId: 12360, count: 2 }] } },
      knownRecipes: { hash: 2, seenAt: '2026-12-16 10:00', value: [{ profession: 'Alchemy', rank: 300, max: 300, recipes: [{ name: 'Elixir of the Mongoose', difficulty: 'yellow', canMake: 1 }] }] },
    },
  };
  const req = {
    id: 'h-1',
    charKey: 'Thoradin-Forever',
    chat: { id: 'hybrid-chat-1', title: 'Gear & Pots' },
    question: 'Check my bank and alchemy recipes',
    context: {
      client: { version: '1.60.1', build: 71346, locale: 'enUS' },
      character: { name: 'Thoradin', realm: 'Forever', level: 60, class: 'Paladin' },
      position: { zone: 'Ironforge', x: 30, y: 40 },
      localTime: '2026-12-16 12:15',
    },
  };

  // Run Antigravity hybrid turn -> HTTP /mcp -> bank read.
  const agyCfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'antigravity', timeoutMs: 20000 });
  agyCfg.antigravity = { ...agyCfg.antigravity, bin: agyBin };
  const agyEvents = [];
  const agyAns = await runInLang('en', () => ask(agyCfg, '', [], req, {
    contextCache: cache,
    almanac,
    now: new Date(2026, 11, 16),
    onUpdate: (e) => agyEvents.push(e),
  }));
  assert.equal(agyAns.text, 'Found Arcanite Bar');
  assert.ok(agyEvents.some((e) => e.type === 'tool_activity' && e.toolName === 'get_storage' && e.status === 'completed'));

  const agyCalls = JSON.parse(fs.readFileSync(agyLog, 'utf8'));
  assert.ok(!agyCalls[0].anchor.includes('## The data you receive'), 'compact ACP prefix used');
  assert.ok(!agyCalls[0].anchor.includes('Today is December'), 'freshness stays out of _meta anchor');
  assert.match(agyCalls[1].text, /Today is December 16, 2026/);
  assert.match(agyCalls[1].text, /Thoradin L60/);

  // Turn 2 on Antigravity sends only delta!
  const agyTurn2 = await runInLang('en', () => ask(agyCfg, '', [], {
    ...req,
    id: 'h-2',
    lastTurnId: 'h-1',
    question: 'Any updates?',
    context: { ...req.context, localTime: '2026-12-16 12:30' },
  }, { contextCache: cache, almanac, now: new Date(2026, 11, 16) }));
  assert.equal(agyTurn2.text, 'Found Arcanite Bar');
  const agyCalls2 = JSON.parse(fs.readFileSync(agyLog, 'utf8'));
  assert.match(agyCalls2.at(-1).text, /Character state unchanged since last turn/);

  // Run Claude ACP v2 hybrid turn -> type: "acp" mcp/message -> get_recipes.
  const ccCfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'claude-code', timeoutMs: 20000 });
  ccCfg.claudeCode = { ...ccCfg.claudeCode, acpVersion: DEFAULT_CLAUDE_ACP_VERSION };
  const ccEvents = [];
  const ccAns = await runInLang('en', () => ask(ccCfg, '', [], req, {
    contextCache: cache,
    almanac,
    now: new Date(2026, 11, 16),
    onUpdate: (e) => ccEvents.push(e),
  }));
  assert.equal(ccAns.text, 'Craft Elixir!');
  assert.ok(ccEvents.some((e) => e.type === 'tool_activity' && e.toolName === 'get_recipes' && e.status === 'completed'));
  const ccCalls = JSON.parse(fs.readFileSync(claudeLog, 'utf8'));
  assert.deepEqual(ccCalls[0].mcpServers, [{ type: 'acp', name: 'forever_ai_companion_wow', serverId: 'forever_ai_companion_wow' }]);
  assert.equal(ccCalls[1].profs[0].profession, 'Alchemy');
  assert.equal(ccCalls[1].profs[0].recipes[0].name, 'Elixir of the Mongoose');
});

test('Field Notes: the manifest and anchored prefix are the same for tips and manual turns (contract §6)', () => {
  const ctx = heavyLevel60Context();
  const manual = renderCompactContext(ctx, { charKey: 'Sharp-Forever', hasMcp: true });
  const tip = renderCompactContext(ctx, { charKey: 'Sharp-Forever', hasMcp: true, proactive: true });
  assert.equal(tip.text, manual.text, 'the character-state text never depends on proactive');
  assert.match(manual.text, /get_memories \| save_memory \| forget_memory/);
  assert.equal(buildContextTurn({ prevSnapshot: manual, context: ctx, charKey: 'Sharp-Forever', proactive: true }).text, '[Character state unchanged since last turn.]',
    'a tip after a manual turn adds no spurious delta');
  const prefix = buildAcpSystem('', 'fizzi', { canSearch: true });
  assert.equal(buildAcpSystem('', 'fizzi', { canSearch: true, proactive: { kind: 'level', key: 'level:2' } }), prefix);
  assert.match(prefix, /get_memories \/ save_memory \/ forget_memory/);
  assert.doesNotMatch(prefix, /## Proactive tip/);
});
