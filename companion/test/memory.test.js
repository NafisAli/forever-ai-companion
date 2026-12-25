// Comprehensive tests for Issue #39 / ADR-0011 (Track 4: Cross-Chat Companion Memory & Desktop CRUD):
//   - config.js memoryFile() ADR-0006 path resolution
//   - CompanionMemory deep module: CRUD, validation, 15+15 caps, source-aware eviction,
//     >60d inferred age hints, replaceId, formatForTurn, applyCompactionDeltas, atomic writes
//   - WowMcpServer 9-tool memory surface, charKey binding, Field Notes write lockout,
//     and normalized tool_activity -> progress.js Noted:/Forgot: Consulted Drawer mapping
//   - Compactor + AcpEngine integration: parseHandoffOutput, Turn-1 injection outside _meta,
//     lastMemoryRev out-of-band delta re-injection, alt switch, rollback on failure,
//     silent compaction delta harvest (inline & background), proactive Field Notes lockout
//   - server.js + controller.js Memory CRUD HTTP endpoints & security headers
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  APP_ID, applyPreset, env, loadConfig, memoryFile, roamingDir,
} from '../src/config.js';
import {
  CompanionMemory, MAX_ACCOUNT_NOTES, MAX_CHARACTER_NOTES, MAX_NOTE_CHARS, createCompanionMemory,
} from '../src/context/memory.js';
import {
  WOW_MCP_TOOL_NAMES, createWowMcpServer,
} from '../src/context/wow-mcp.js';
import { createForeverAlmanac } from '../src/context/almanac.js';
import {
  HANDOFF_SUMMARY_PROMPT, createCompactionCoordinator, parseHandoffOutput,
} from '../src/context/compactor.js';
import { createAcpEngine, loadAcpSessions } from '../src/acp/engine.js';
import { createTurnToolPolicy } from '../src/acp/tool-policy.js';
import { runHybridAcpTurn } from '../src/acp/turn.js';
import { resetAntigravityAuthCache } from '../src/acp/antigravity.js';
import { ask, closeProviderSessions, getCompanionMemory, setCompactionSummaryHook } from '../src/providers/index.js';
import { createTurnProgressEmitter, mapToolActivityToCue } from '../src/downlink/progress.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';
import { runInLang } from '../src/i18n.js';

const tmp = (prefix = 'faic-mem-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('memoryFile resolves under env.dataDir and ADR-0006 ForeverAICompanionNext roaming dir', (t) => {
  const prevDataDir = env.dataDir;
  const prevAppData = process.env.APPDATA;
  const dir = tmp('faic-mem-cfg-');
  t.after(() => {
    env.dataDir = prevDataDir;
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  env.dataDir = dir;
  assert.equal(memoryFile(), path.join(dir, 'memory.json'));

  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(dir, 'Roaming');
    env.dataDir = path.join(roamingDir(), APP_ID);
    assert.equal(APP_ID, 'ForeverAICompanionNext');
    assert.equal(memoryFile(), path.join(dir, 'Roaming', 'ForeverAICompanionNext', 'memory.json'));
  }
});

test('CompanionMemory enforces validation, 15+15 caps, source-aware eviction, replaceId, >60d hints, and atomic persistence', (t) => {
  const dir = tmp('faic-mem-unit-');
  const filePath = path.join(dir, 'memory.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let clock = new Date('2026-09-01T12:00:00.000Z');
  const mem = createCompanionMemory({ filePath, now: () => clock });

  assert.equal(mem.getRev(), 0);
  assert.equal(fs.existsSync(filePath), false, 'read-only calls do not create memory.json');

  // Strict schema & length validation.
  assert.throws(() => mem.upsert({ scope: 'guild', category: 'preference', text: 'Nope' }), /account.*character/i);
  assert.throws(() => mem.upsert({ scope: 'account', category: 'goal', text: 'Wrong scope' }), /Invalid memory category/);
  assert.throws(() => mem.upsert({ scope: 'character', category: 'preference', charKey: 'Sharp-Forever', text: 'Wrong cat' }), /Invalid memory category/);
  assert.throws(() => mem.upsert({ scope: 'character', category: 'goal', text: 'Missing char' }), /character key/i);
  assert.throws(() => mem.upsert({ scope: 'account', category: 'preference', text: '   ' }), /cannot be empty/i);
  assert.throws(
    () => mem.upsert({ scope: 'account', category: 'preference', text: 'x'.repeat(MAX_NOTE_CHARS + 1) }),
    /at most 160 characters/,
  );

  // Basic upsert + monotonic memoryRev + deduplication + atomic persistence.
  const r1 = mem.upsert({ scope: 'account', category: 'preference', text: '  Prefers   dungeon routes over grinding  ', source: 'explicit' });
  assert.equal(r1.memoryRev, 1);
  assert.equal(r1.note.text, 'Prefers dungeon routes over grinding');
  assert.equal(r1.replaced, false);
  assert.equal(fs.existsSync(filePath), true);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')), [], 'atomic write leaves no temp files');

  // Case-insensitive deduplication updates timestamp without adding duplicate, upgrading inferred -> explicit.
  const infPref = mem.upsert({ scope: 'account', category: 'preference', text: 'Plays solo evenings', source: 'inferred' });
  assert.equal(infPref.memoryRev, 2);
  const dupUpgrade = mem.upsert({ scope: 'account', category: 'preference', text: 'plays solo evenings', source: 'explicit' });
  assert.equal(dupUpgrade.deduplicated, true);
  assert.equal(dupUpgrade.note.id, infPref.note.id);
  assert.equal(dupUpgrade.note.source, 'explicit');
  assert.equal(mem.list().counts.account, 2);

  // Reload from disk with a fresh instance.
  const mem2 = new CompanionMemory({ filePath, now: () => clock });
  assert.equal(mem2.getRev(), 3);
  assert.equal(mem2.list().account.length, 2);

  // Source-aware eviction on 15-note Account cap: evicts oldest inferred/compaction, protects explicit/player.
  mem.clear();
  const protectedIds = [];
  for (let i = 0; i < 13; i++) {
    clock = new Date(Date.UTC(2026, 8, 1, 12, i));
    const res = mem.upsert({
      scope: 'account',
      category: 'preference',
      text: `Protected pref ${i}`,
      source: i % 2 === 0 ? 'explicit' : 'player',
    });
    protectedIds.push(res.note.id);
  }
  clock = new Date(Date.UTC(2026, 8, 1, 13, 0));
  const oldInferred = mem.upsert({ scope: 'account', category: 'roster', text: 'Old inferred note', source: 'inferred' });
  clock = new Date(Date.UTC(2026, 8, 1, 14, 0));
  const newerCompaction = mem.upsert({ scope: 'account', category: 'roster', text: 'Newer compaction note', source: 'compaction' });
  assert.equal(mem.list().counts.account, MAX_ACCOUNT_NOTES);

  clock = new Date(Date.UTC(2026, 8, 1, 15, 0));
  const added16 = mem.upsert({ scope: 'account', category: 'preference', text: '16th note triggers eviction', source: 'explicit' });
  assert.equal(added16.evicted.id, oldInferred.note.id, 'oldest inferred note evicted first');
  assert.equal(mem.list().counts.account, MAX_ACCOUNT_NOTES);
  for (const pid of protectedIds) {
    assert.ok(mem.get(pid), `protected note ${pid} must survive eviction`);
  }

  // Next insert evicts newerCompaction; after that all 15 are protected -> throws MEMORY_CAP_FULL.
  const added17 = mem.upsert({ scope: 'account', category: 'preference', text: '17th note evicts compaction', source: 'player' });
  assert.equal(added17.evicted.id, newerCompaction.note.id);
  assert.throws(
    () => mem.upsert({ scope: 'account', category: 'preference', text: '18th note fails', source: 'explicit' }),
    (e) => e.code === 'MEMORY_CAP_FULL',
  );

  // replaceId works cleanly even when at 15/15 cap!
  const replacedRes = mem.upsert({
    scope: 'account',
    category: 'roster',
    text: 'Replaced note while full',
    source: 'player',
    replaceId: protectedIds[0],
  });
  assert.equal(replacedRes.replaced, true);
  assert.equal(replacedRes.note.id, protectedIds[0]);
  assert.equal(replacedRes.note.text, 'Replaced note while full');

  // Independent per-character 15-note cap + >60-day inferred age hints.
  clock = new Date('2026-09-01T00:00:00.000Z');
  const charInferred = mem.upsert({ scope: 'character', charKey: 'Sharp-Forever', category: 'farming', text: 'Farming Firewater', source: 'inferred' });
  const charExplicit = mem.upsert({ scope: 'character', charKey: 'Sharp-Forever', category: 'goal', text: 'Clear Barrow Deeps', source: 'explicit' });
  for (let i = 0; i < MAX_CHARACTER_NOTES - 2; i++) {
    mem.upsert({ scope: 'character', charKey: 'Sharp-Forever', category: 'plan', text: `Plan ${i}`, source: 'inferred' });
  }
  assert.equal(mem.list({ charKey: 'Sharp-Forever' }).characters['Sharp-Forever'].length, MAX_CHARACTER_NOTES);
  // Different alt still has full 15-note capacity.
  const altNote = mem.upsert({ scope: 'character', charKey: 'Bankalt-Forever', category: 'goal', text: 'Hold crafting mats', source: 'explicit' });
  assert.ok(altNote.note.id);

  // At exactly 60 days: no stale hint. At 61 days: inferred/compaction gets >60d hint, explicit/player does NOT.
  clock = new Date(Date.parse('2026-09-01T00:00:00.000Z') + 60 * 86_400_000);
  assert.equal(mem.get(charInferred.note.id).ageHint, undefined);
  clock = new Date(Date.parse('2026-09-01T00:00:00.000Z') + 61 * 86_400_000);
  assert.equal(mem.get(charInferred.note.id).ageHint, '>60d ago');
  assert.equal(mem.get(charExplicit.note.id).ageHint, undefined, 'explicit notes never get stale hint');

  // formatForTurn: persona-agnostic, precedence rule, >60d hint, 1-line other-alts manifest.
  const formatted = mem.formatForTurn({ charKey: 'Sharp-Forever' });
  assert.match(formatted, /subordinate to live character state; live WoW context always wins/i);
  assert.match(formatted, /Account \(15\/15\):/);
  assert.match(formatted, /Character Sharp-Forever \(15\/15\):/);
  assert.match(formatted, /Farming Firewater \[inferred >60d ago\]/);
  assert.match(formatted, /Other characters with notes \(call get_memories to inspect\): Bankalt-Forever \(1\)/);
  assert.equal(/fizzi|rizzik/i.test(formatted), false, 'memory formatting must be persona-agnostic');

  // Worst-case 15+15 notes at max 160 chars stays compact (~6.5 KB / bounded).
  const worstDir = tmp('faic-mem-worst-');
  t.after(() => fs.rmSync(worstDir, { recursive: true, force: true }));
  const worstMem = createCompanionMemory({ filePath: path.join(worstDir, 'm.json'), now: () => clock });
  for (let i = 0; i < MAX_ACCOUNT_NOTES; i++) {
    worstMem.upsert({ scope: 'account', category: 'preference', text: `${String(i).padStart(2, '0')} ${'a'.repeat(157)}`, source: 'inferred' });
  }
  for (let i = 0; i < MAX_CHARACTER_NOTES; i++) {
    worstMem.upsert({ scope: 'character', charKey: 'Sharp-Forever', category: 'goal', text: `${String(i).padStart(2, '0')} ${'b'.repeat(157)}`, source: 'explicit' });
  }
  const worstBlock = worstMem.formatForTurn({ charKey: 'Sharp-Forever', now: new Date(clock.getTime() + 90 * 86_400_000) });
  assert.ok(worstBlock.length < 7000, `expected bounded worst-case turn block, got ${worstBlock.length} chars`);

  // remove() + clear() + rev_change empty notice + corrupt JSON recovery.
  const rmAlt = mem.remove({ id: altNote.note.id });
  assert.equal(rmAlt.removed, true);
  assert.equal(mem.list().characterKeys.includes('Bankalt-Forever'), false, 'empty character entry pruned');
  const cleared = mem.clear({ scope: 'all' });
  assert.ok(cleared.cleared > 0);
  assert.equal(mem.formatForTurn({ charKey: 'Sharp-Forever', reason: 'turn1' }), '');
  assert.match(mem.formatForTurn({ charKey: 'Sharp-Forever', reason: 'rev_change' }), /no saved notes remain/);

  fs.writeFileSync(filePath, '{not valid json');
  assert.equal(mem.getRev(), 0, 'corrupt memory.json degrades gracefully without crashing');
});

test('CompanionMemory.applyCompactionDeltas batches add/update/retire, protects explicit/player notes, and skips full caps', () => {
  const mem = createCompanionMemory({ filePath: null, now: () => new Date('2026-12-16T10:00:00.000Z') });

  const expl = mem.upsert({ scope: 'character', charKey: 'Sharp-Forever', category: 'goal', text: 'Attune Onyxia', source: 'explicit' });
  const inf = mem.upsert({ scope: 'character', charKey: 'Sharp-Forever', category: 'plan', text: 'Run UBRS tonight', source: 'inferred' });
  const alt = mem.upsert({ scope: 'character', charKey: 'Alt-Forever', category: 'goal', text: 'Alt goal untouched', source: 'inferred' });
  const revBefore = mem.getRev();

  const res = mem.applyCompactionDeltas({
    retire: [inf.note.id, alt.note.id], // alt note must NOT be retired from Sharp's session!
    update: [
      { id: expl.note.id, text: 'Finish Onyxia attunement (Jailbreak next)' },
      { id: alt.note.id, text: 'Should not mutate alt' },
    ],
    add: [
      { scope: 'account', category: 'preference', text: 'Prefers concise dungeon boss mechanics' },
      { scope: 'character', category: 'farming', text: 'Collecting Runecloth for Darnassus rep' },
      { scope: 'character', charKey: 'Alt-Forever', category: 'goal', text: 'Cross-char injection ignored' },
      { category: 'bad_category', text: 'Ignored malformed entry' },
    ],
  }, { charKey: 'Sharp-Forever' });

  assert.equal(res.changed, true);
  assert.equal(res.retired, 1);
  assert.equal(res.updated, 1);
  assert.equal(res.added, 2);
  assert.ok(res.skipped >= 4);
  assert.equal(mem.getRev(), revBefore + 1, 'entire batch increments memoryRev once');
  assert.equal(mem.get(expl.note.id).text, 'Finish Onyxia attunement (Jailbreak next)');
  assert.equal(mem.get(expl.note.id).source, 'explicit', 'protected explicit source preserved on compaction update');
  assert.equal(mem.get(inf.note.id), null);
  assert.equal(mem.get(alt.note.id).text, 'Alt goal untouched', 'other alt note untouched');

  // Fill remaining Sharp-Forever slots with explicit notes up to 15, then verify compaction add skips cleanly without throwing.
  while (mem.list({ charKey: 'Sharp-Forever' }).characters['Sharp-Forever'].length < MAX_CHARACTER_NOTES) {
    mem.upsert({
      scope: 'character',
      charKey: 'Sharp-Forever',
      category: 'plan',
      text: `Protected ${mem.list().counts.total}`,
      source: 'player',
    });
  }
  // Retire the compaction note we added earlier and replace with protected note so all 15 are protected.
  const sharpNotes = mem.list({ charKey: 'Sharp-Forever' }).characters['Sharp-Forever'];
  const compNote = sharpNotes.find((n) => n.source === 'compaction');
  mem.remove({ id: compNote.id });
  mem.upsert({ scope: 'character', charKey: 'Sharp-Forever', category: 'plan', text: 'Last protected slot', source: 'explicit' });

  const fullRes = mem.applyCompactionDeltas({
    add: [{ scope: 'character', category: 'goal', text: 'Cannot evict protected notes' }],
  }, { charKey: 'Sharp-Forever' });
  assert.equal(fullRes.added, 0);
  assert.equal(fullRes.skipped, 1);
  assert.equal(fullRes.changed, false);
});

test('WowMcpServer exposes 9 tools, enforces schema & charKey binding, locks writes on Field Notes, and emits Noted:/Forgot: cues', async () => {
  const mem = createCompanionMemory({ filePath: null, now: () => new Date('2026-12-16T12:00:00.000Z') });
  const altNote = mem.upsert({ scope: 'character', charKey: 'Bankalt-Forever', category: 'goal', text: 'Keep flasks stocked' });

  const activities = [];
  const mcp = createWowMcpServer({
    almanac: createForeverAlmanac({ autoStart: false }),
    memory: mem,
    onToolActivity: (ev) => activities.push(ev),
  });

  // Every turn lists all 9 tools, a tip too: MCP clients (claude-agent-acp) list
  // once per session and keep it, and a Field Notes session starts on a tip, so a
  // tip-only list hid save_memory from every manual follow-up there (#46, M2-29).
  // A tip is refused memory writes at the call instead (below and tools/call).
  assert.deepEqual((await mcp.dispatchMcpMethod('tools/list', {}, { proactive: false })).tools.map((x) => x.name), WOW_MCP_TOOL_NAMES);
  assert.equal(WOW_MCP_TOOL_NAMES.length, 9);
  const proactiveList = (await mcp.dispatchMcpMethod('tools/list', {}, { proactive: true })).tools.map((x) => x.name);
  assert.deepEqual(proactiveList, WOW_MCP_TOOL_NAMES);
  const tipSave = await mcp.dispatchMcpMethod('tools/call', {
    name: 'save_memory',
    arguments: { scope: 'character', category: 'goal', text: 'Saving for a mount' },
  }, { proactive: true, charKey: 'Sharp-Forever', toolPolicy: createTurnToolPolicy({ wowMcp: true }) });
  assert.equal(tipSave.isError, true, 'a tip still cannot write memory');

  const sharpCtx = { charKey: 'Sharp-Forever', context: { character: { name: 'Sharp' } }, sessionId: 's-mem', toolPolicy: createTurnToolPolicy({ wowMcp: true }) };

  // Save character & account notes.
  const saveRes = await mcp.dispatchMcpMethod('tools/call', {
    name: 'save_memory',
    arguments: { scope: 'character', category: 'farming', text: 'Need 4 Righteous Orbs for Crusader' },
  }, sharpCtx);
  assert.equal(saveRes.isError, false);
  const savedId = saveRes.structuredContent.note.id;

  // Schema & charKey binding validation rejections.
  const badLen = await mcp.dispatchMcpMethod('tools/call', {
    name: 'save_memory',
    arguments: { scope: 'account', category: 'preference', text: 'z'.repeat(161) },
  }, sharpCtx);
  assert.equal(badLen.isError, true);

  const crossCharSave = await mcp.dispatchMcpMethod('tools/call', {
    name: 'save_memory',
    arguments: { scope: 'character', charKey: 'Bankalt-Forever', category: 'goal', text: 'Hijack alt' },
  }, sharpCtx);
  assert.equal(crossCharSave.isError, true);

  const crossCharForget = await mcp.dispatchMcpMethod('tools/call', {
    name: 'forget_memory',
    arguments: { id: altNote.note.id, reason: 'Try deleting alt note' },
  }, sharpCtx);
  assert.equal(crossCharForget.isError, true);
  assert.ok(mem.get(altNote.note.id), 'cross-alt delete must be rejected');

  // get_memories can read active character AND inspect other alts from manifest.
  const readAll = await mcp.dispatchMcpMethod('tools/call', { name: 'get_memories', arguments: {} }, sharpCtx);
  assert.equal(readAll.isError, false);
  assert.ok(readAll.structuredContent.characters['Sharp-Forever']);
  assert.ok(readAll.structuredContent.characters['Bankalt-Forever']);

  // forget_memory removes active character's note cleanly.
  const forgetRes = await mcp.dispatchMcpMethod('tools/call', {
    name: 'forget_memory',
    arguments: { id: savedId, reason: 'Crusader enchant crafted' },
  }, sharpCtx);
  assert.equal(forgetRes.isError, false);
  assert.equal(forgetRes.structuredContent.removed, true);
  assert.equal(mem.get(savedId), null);

  // Field Notes proactive lockout: get_memories works read-only; save_memory & forget_memory reject without emitting write activity.
  const revBeforeProactive = mem.getRev();
  const actBeforeProactive = activities.length;
  const proactiveCtx = { ...sharpCtx, proactive: true };
  assert.equal((await mcp.dispatchMcpMethod('tools/call', { name: 'get_memories', arguments: {} }, proactiveCtx)).isError, false);
  const proSave = await mcp.dispatchMcpMethod('tools/call', {
    name: 'save_memory',
    arguments: { scope: 'account', category: 'preference', text: 'Blocked on Field Notes' },
  }, proactiveCtx);
  assert.equal(proSave.isError, true);
  const proForget = await mcp.dispatchMcpMethod('tools/call', {
    name: 'forget_memory',
    arguments: { id: altNote.note.id },
  }, proactiveCtx);
  assert.equal(proForget.isError, true);
  assert.equal(mem.getRev(), revBeforeProactive, 'Field Notes lockout must not mutate memory');
  assert.equal(activities.slice(actBeforeProactive).some((a) => a.toolName === 'save_memory' || a.toolName === 'forget_memory'), false);

  // Verify tool_activity events map cleanly through progress.js -> Noted:/Forgot: Consulted Drawer lines.
  assert.deepEqual(
    mapToolActivityToCue(activities.find((a) => a.toolName === 'get_memories')),
    { cue: 'memory_read', source: 'Companion notes' },
  );
  assert.deepEqual(
    mapToolActivityToCue(activities.find((a) => a.toolName === 'save_memory')),
    { cue: 'memory_save', arg: 'farming', source: 'Noted: Need 4 Righteous Orbs for Crusader' },
  );
  assert.deepEqual(
    mapToolActivityToCue(activities.find((a) => a.toolName === 'forget_memory')),
    { cue: 'memory_forget', arg: 'Crusader enchant crafted', source: 'Forgot: Crusader enchant crafted' },
  );

  // TurnProgressEmitter drops failed tool sources cleanly.
  const sent = [];
  const emitter = createTurnProgressEmitter({
    id: 'm-prog-1',
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { sent.push(c); return { ok: true }; } },
    now: () => 1000,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  emitter.onUpdate({ type: 'tool_activity', status: 'failed', name: 'save_memory', rawInput: { text: 'Should not appear' } });
  emitter.onUpdate({ type: 'tool_activity', status: 'completed', name: 'save_memory', rawInput: { category: 'goal', text: 'Craft Lionheart Helm' } });
  const summary = emitter.finish();
  assert.deepEqual(summary.sources, ['Noted: Craft Lionheart Helm']);
});

test('parseHandoffOutput extracts & strips <memory-deltas> cleanly (valid, fenced, malformed, unclosed)', () => {
  const valid = parseHandoffOutput([
    'Player is running Blackrock Depths for HoJ.',
    '<memory-deltas>{"add":[{"scope":"character","category":"goal","text":"Farm Hand of Justice in BRD"}],"retire":["m_old1"]}</memory-deltas>',
  ].join('\n\n'));
  assert.equal(valid.summary, 'Player is running Blackrock Depths for HoJ.');
  assert.deepEqual(valid.memoryDeltas, {
    add: [{ scope: 'character', category: 'goal', text: 'Farm Hand of Justice in BRD' }],
    update: [],
    retire: ['m_old1'],
  });

  const fenced = parseHandoffOutput('Summary text.\n<memory-deltas>\n```json\n{"update":[{"id":"m_1","text":"Updated"}]}\n```\n</memory-deltas>');
  assert.equal(fenced.summary, 'Summary text.');
  assert.deepEqual(fenced.memoryDeltas, { add: [], update: [{ id: 'm_1', text: 'Updated' }], retire: [] });

  const malformed = parseHandoffOutput('Clean text.\n<memory-deltas>{broken json</memory-deltas>');
  assert.equal(malformed.summary, 'Clean text.');
  assert.equal(malformed.memoryDeltas, null);

  const unclosed = parseHandoffOutput('Clean text.\n<memory-deltas>{"add":[{"category":"goal"');
  assert.equal(unclosed.summary, 'Clean text.');
  assert.equal(unclosed.memoryDeltas, null);
});

const FAKE_MEMORY_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_MEM_LOG;
const modeFile = process.env.FAKE_MEM_MODE;
const getMode = () => {
  try { return modeFile && fs.existsSync(modeFile) ? JSON.parse(fs.readFileSync(modeFile, 'utf8')) : {}; }
  catch { return {}; }
};
const record = (x) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(x);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};
let buf = '', nextSid = 0, reqSeq = 500;
const pending = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const callClient = (method, params) => new Promise((resolve) => {
  const id = reqSeq++; pending.set(id, resolve); send({ jsonrpc: '2.0', id, method, params });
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
      send({
        jsonrpc: '2.0', id: m.id,
        result: {
          protocolVersion: 2,
          info: { name: 'FakeMemACP', version: '2.0' },
          capabilities: { session: { mcp: { acp: {} }, systemPrompt: { mode: { override: {} } }, compaction: {} } },
        },
      });
    } else if (m.method === 'session/new') {
      const sid = 'ms-' + (++nextSid);
      record({ cmd: 'new', sid, systemPrompt: m.params.systemPrompt?.content?.[0]?.text || '' });
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, configOptions: [] } });
    } else if (m.method === 'session/resume') {
      record({ cmd: 'resume', sid: m.params.sessionId });
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId, configOptions: [] } });
    } else if (m.method === 'session/prompt') {
      const text = m.params.prompt[0].text;
      const mode = getMode();
      record({ cmd: 'prompt', sid: m.params.sessionId, text });
      if (text.includes('Our adventure log is getting long')) {
        const delta = mode.compactionDelta || '';
        const reply = 'Handoff digest ready.' + (delta ? '\\n<memory-deltas>' + JSON.stringify(delta) + '</memory-deltas>' : '');
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 20 } } });
        continue;
      }
      if (mode.refuseNext) {
        if (modeFile) fs.writeFileSync(modeFile, JSON.stringify({ ...mode, refuseNext: false }));
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'refusal' } });
        continue;
      }
      let extra = '';
      if (mode.tryProactiveSave) {
        const perm = await callClient('session/request_permission', {
          sessionId: m.params.sessionId,
          toolCall: { toolCallId: 'tc-pro-save', kind: 'other', name: 'mcp__forever_ai_companion_wow__save_memory', title: 'Save note' },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }],
        });
        const listRes = await callClient('mcp/message', {
          serverId: 'forever_ai_companion_wow',
          method: 'tools/list',
          params: {},
        });
        const readRes = await callClient('mcp/message', {
          serverId: 'forever_ai_companion_wow',
          method: 'tools/call',
          params: { name: 'get_memories', arguments: {} },
        });
        const saveRes = await callClient('mcp/message', {
          serverId: m.params.sessionId && 'forever_ai_companion_wow',
          method: 'tools/call',
          params: { name: 'save_memory', arguments: { scope: 'account', category: 'preference', text: 'Should be blocked' } },
        });
        extra = JSON.stringify({
          perm: perm.result.outcome.optionId,
          tools: listRes.result.tools.map((t) => t.name),
          readOk: !readRes.result.isError,
          saveErr: saveRes.result.isError,
        });
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: extra || 'Reply ok' } } } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } } });
    }
  }
});
`;

test('AcpEngine & runHybridAcpTurn inject Turn-1 outside _meta, gate on lastMemoryRev/alt switch, rollback on refusal, harvest compaction deltas, and lock Field Notes writes', async (t) => {
  const dir = tmp('faic-mem-acp-');
  const script = path.join(dir, 'fake-mem-acp.mjs');
  const logFile = path.join(dir, 'calls.json');
  const modeFile = path.join(dir, 'mode.json');
  const storeFile = path.join(dir, 'acp-sessions.json');
  const memFile = path.join(dir, 'memory.json');
  fs.writeFileSync(script, FAKE_MEMORY_ACP);
  fs.writeFileSync(modeFile, JSON.stringify({}));
  process.env.FAKE_MEM_LOG = logFile;
  process.env.FAKE_MEM_MODE = modeFile;

  const mem = createCompanionMemory({ filePath: memFile, now: () => new Date('2026-12-16T12:00:00.000Z') });
  const seedAcct = mem.upsert({ scope: 'account', category: 'preference', text: 'Prefers stealth routes', source: 'player' });
  const seedSharp = mem.upsert({ scope: 'character', charKey: 'Sharp-Forever', category: 'goal', text: 'Craft Lionheart Helm', source: 'explicit' });
  mem.upsert({ scope: 'character', charKey: 'Bankalt-Forever', category: 'plan', text: 'Auction herbs on Tuesday', source: 'player' });

  const engine = createAcpEngine({ storeFile, idleTimeoutMs: 60000 });
  const hooks = [];
  const compactor = createCompactionCoordinator({
    engine,
    memory: mem,
    defaultBackgroundDelayMs: 25,
    onCompactionSummary: (p) => hooks.push(p),
  });
  const wowMcp = createWowMcpServer({ almanac: createForeverAlmanac({ autoStart: false }), memory: mem });
  const almanac = createForeverAlmanac({ autoStart: false });

  t.after(async () => {
    compactor.cancelAll();
    await engine.close();
    await wowMcp.close();
    delete process.env.FAKE_MEM_LOG;
    delete process.env.FAKE_MEM_MODE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = { webSearch: false, timeoutMs: 10000 };
  const turnOpts = (req) => ({
    engine,
    compactor,
    wowMcp,
    almanac,
    memory: mem,
    provider: 'claude-code',
    cfg,
    messages: [{ role: 'user', content: req.question }],
    req,
    opts: { now: new Date('2026-12-16T12:00:00.000Z') },
    transport: 'acp',
    buildBaseEngineOpts: ({ anchoredPrefix, sessionKey }) => ({
      provider: 'claude-code',
      sessionKey,
      anchoredPrefix,
      bin: process.execPath,
      args: [script],
      cwd: dir,
      mcpServers: [wowMcp.acpServerConfig()],
      buildSessionParams: ({ mcpServers = [] } = {}) => ({
        cwd: dir,
        mcpServers,
        systemPrompt: { mode: 'override', content: [{ type: 'text', text: anchoredPrefix }] },
      }),
      timeoutMs: 10000,
    }),
    formatAnswer: (res) => {
      if (res.stopReason === 'refusal' && !String(res.text || '').trim()) throw new Error('declined');
      return { text: res.text, model: 'test-acp' };
    },
  });

  // Turn 1: injects Companion Memory in user prompt (OUTSIDE anchored systemPrompt) and persists lastMemoryRev.
  await runHybridAcpTurn(turnOpts({
    id: 't1',
    charKey: 'Sharp-Forever',
    chat: { id: 'chat-mem', title: 'Goals' },
    question: 'What am I working toward?',
    context: { character: { name: 'Sharp', realm: 'Forever', level: 60 }, position: { zone: 'Ironforge' } },
  }));

  let calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  const sys1 = calls.find((c) => c.cmd === 'new').systemPrompt;
  const p1 = calls.filter((c) => c.cmd === 'prompt')[0];
  assert.equal(sys1.includes('Craft Lionheart Helm'), false, 'anchored prefix must stay memory-free');
  assert.match(p1.text, /## Companion memory \(subordinate to live character state/);
  assert.match(p1.text, /Prefers stealth routes/);
  assert.match(p1.text, /Craft Lionheart Helm/);
  assert.match(p1.text, /Other characters with notes.*Bankalt-Forever \(1\)/);
  assert.equal(loadAcpSessions(storeFile).sessions['claude-code::chat-mem'].contextState.lastMemoryRev, 3);

  // Turn 2 (unchanged memoryRev & same charKey): NO memory block re-injected, same session ms-1!
  await runHybridAcpTurn(turnOpts({
    id: 't2',
    lastTurnId: 't1',
    charKey: 'Sharp-Forever',
    chat: { id: 'chat-mem', title: 'Goals' },
    question: 'Any tips for Ironforge?',
    context: { character: { name: 'Sharp', realm: 'Forever', level: 60 }, position: { zone: 'Ironforge' } },
  }));
  calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.equal(calls.filter((c) => c.cmd === 'new').length, 1, 'no rollover on follow-up');
  assert.equal(calls.filter((c) => c.cmd === 'prompt')[1].text.includes('## Companion memory'), false);

  // Out-of-band edit (simulating desktop CRUD) bumps memoryRev -> Turn 3 refuses -> rolls back lastMemoryRev=3 -> Turn 4 still sees rev change!
  mem.upsert({ scope: 'account', category: 'roster', text: 'Alt Bankalt is bank mule', source: 'player' }); // rev 4
  fs.writeFileSync(modeFile, JSON.stringify({ refuseNext: true }));
  await assert.rejects(
    runHybridAcpTurn(turnOpts({
      id: 't3-fail',
      lastTurnId: 't2',
      charKey: 'Sharp-Forever',
      chat: { id: 'chat-mem', title: 'Goals' },
      question: 'Who holds herbs?',
      context: { character: { name: 'Sharp', realm: 'Forever', level: 60 }, position: { zone: 'Ironforge' } },
    })),
    /declined/,
  );
  assert.equal(
    loadAcpSessions(storeFile).sessions['claude-code::chat-mem'].contextState.lastMemoryRev,
    3,
    'lastMemoryRev rolled back on failed/refused turn',
  );

  // Retry Turn 4 succeeds and re-injects updated rev 4 memory without rolling over session!
  await runHybridAcpTurn(turnOpts({
    id: 't4',
    lastTurnId: 't2',
    charKey: 'Sharp-Forever',
    chat: { id: 'chat-mem', title: 'Goals' },
    question: 'Who holds herbs?',
    context: { character: { name: 'Sharp', realm: 'Forever', level: 60 }, position: { zone: 'Ironforge' } },
  }));
  calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.equal(calls.filter((c) => c.cmd === 'new').length, 1, 'still same session ms-1 after out-of-band memory edit');
  const p4 = calls.filter((c) => c.cmd === 'prompt').at(-1);
  assert.match(p4.text, /## Companion memory \(updated, rev 4/);
  assert.match(p4.text, /Alt Bankalt is bank mule/);
  assert.equal(loadAcpSessions(storeFile).sessions['claude-code::chat-mem'].contextState.lastMemoryRev, 4);

  // Mid-chat alt switch (Sharp-Forever -> Bankalt-Forever) re-injects Bankalt notes + Sharp manifest even though memoryRev is unchanged!
  await runHybridAcpTurn(turnOpts({
    id: 't5',
    lastTurnId: 't4',
    charKey: 'Bankalt-Forever',
    chat: { id: 'chat-mem', title: 'Goals' },
    question: 'What is my auction plan?',
    context: { character: { name: 'Bankalt', realm: 'Forever', level: 5 }, position: { zone: 'Stormwind City' } },
  }));
  calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.equal(calls.filter((c) => c.cmd === 'new').length, 1, 'alt switch keeps same ACP session');
  const p5 = calls.filter((c) => c.cmd === 'prompt').at(-1);
  assert.match(p5.text, /Auction herbs on Tuesday/);
  assert.match(p5.text, /Other characters with notes.*Sharp-Forever \(1\)/);

  // Auto-Compaction silently harvests <memory-deltas> with zero extra LLM calls and strips it from Handoff Summary!
  fs.writeFileSync(modeFile, JSON.stringify({
    compactionDelta: {
      add: [{ scope: 'character', category: 'farming', text: 'Save Thorium Bars for Lionheart' }],
      retire: [seedAcct.note.id],
    },
  }));
  const compRes = await compactor.runInlineCompaction({
    provider: 'claude-code',
    chatId: 'chat-mem',
    charKey: 'Sharp-Forever',
    enginePromptOpts: {
      provider: 'claude-code',
      bin: process.execPath,
      args: [script],
      cwd: dir,
      anchoredPrefix: 'anchor',
      timeoutMs: 10000,
    },
    history: [],
  });
  assert.equal(compRes.summary, 'Handoff digest ready.');
  assert.equal(hooks.at(-1).summary, 'Handoff digest ready.');
  assert.equal(hooks.at(-1).memoryApplied, true);
  assert.equal(mem.get(seedAcct.note.id), null, 'compaction retired old note');
  assert.ok(mem.list({ charKey: 'Sharp-Forever' }).characters['Sharp-Forever'].some((n) => n.text === 'Save Thorium Bars for Lionheart'));
  assert.ok(mem.get(seedSharp.note.id), 'existing Sharp note kept');

  // Next turn rolls over onto fresh session ms-2 carrying clean Handoff Summary + harvested Turn-1 memory snapshot!
  await runHybridAcpTurn(turnOpts({
    id: 't6',
    lastTurnId: 't5',
    charKey: 'Sharp-Forever',
    chat: { id: 'chat-mem', title: 'Goals' },
    question: 'Continue!',
    context: { character: { name: 'Sharp', realm: 'Forever', level: 60 }, position: { zone: 'Ironforge' } },
  }));
  calls = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  assert.equal(calls.filter((c) => c.cmd === 'new').length, 2, 'rolled over to ms-2 after compaction');
  const p6 = calls.filter((c) => c.cmd === 'prompt').at(-1);
  assert.match(p6.text, /Handoff digest ready\./);
  assert.equal(p6.text.includes('<memory-deltas>'), false);
  assert.match(p6.text, /Save Thorium Bars for Lionheart/);

  // Empty-memory session emits zero memory text, then clearing out-of-band after notes existed emits cleared notice.
  const emptyMem = createCompanionMemory({ filePath: null, now: () => new Date('2026-12-16T12:00:00.000Z') });
  const emptyOpts = (req) => ({
    ...turnOpts(req),
    memory: emptyMem,
    wowMcp: null,
  });
  await runHybridAcpTurn(emptyOpts({
    id: 'e-1',
    charKey: 'Zero-Forever',
    chat: { id: 'chat-empty', title: 'Empty' },
    question: 'Hello?',
    context: { character: { name: 'Zero', realm: 'Forever', level: 1 } },
  }));
  const ep1 = JSON.parse(fs.readFileSync(logFile, 'utf8')).filter((c) => c.cmd === 'prompt').at(-1);
  assert.equal(ep1.text.includes('Companion memory'), false, 'zero notes emits zero memory block');

  const addedTmp = emptyMem.upsert({ scope: 'account', category: 'preference', text: 'Temp pref', source: 'player' });
  await runHybridAcpTurn(emptyOpts({
    id: 'e-2',
    lastTurnId: 'e-1',
    charKey: 'Zero-Forever',
    chat: { id: 'chat-empty', title: 'Empty' },
    question: 'Check?',
    context: { character: { name: 'Zero', realm: 'Forever', level: 1 } },
  }));
  const ep2 = JSON.parse(fs.readFileSync(logFile, 'utf8')).filter((c) => c.cmd === 'prompt').at(-1);
  assert.match(ep2.text, /Temp pref/);

  emptyMem.remove({ id: addedTmp.note.id });
  await runHybridAcpTurn(emptyOpts({
    id: 'e-3',
    lastTurnId: 'e-2',
    charKey: 'Zero-Forever',
    chat: { id: 'chat-empty', title: 'Empty' },
    question: 'Check again?',
    context: { character: { name: 'Zero', realm: 'Forever', level: 1 } },
  }));
  const ep3 = JSON.parse(fs.readFileSync(logFile, 'utf8')).filter((c) => c.cmd === 'prompt').at(-1);
  assert.match(ep3.text, /no saved notes remain/);

  // Proactive Field Notes turn: the permission gate and tools/call reject save_memory while allowing get_memories;
  // tools/list stays complete, because the session that a tip opens serves the manual follow-ups too.
  fs.writeFileSync(modeFile, JSON.stringify({ tryProactiveSave: true }));
  const proAns = await runHybridAcpTurn(turnOpts({
    id: 't-pro-1',
    charKey: 'Sharp-Forever',
    chat: { id: 'field-notes-Sharp', title: 'Field Notes' },
    proactive: { kind: 'zone', key: 'zone:Ironforge' },
    question: 'Proactive tip',
    context: { character: { name: 'Sharp', realm: 'Forever', level: 60 }, position: { zone: 'Ironforge' } },
  }));
  const proCheck = JSON.parse(proAns.text);
  assert.equal(proCheck.perm, 'reject-once', 'ACP permission layer blocks save_memory on Field Notes');
  assert.equal(proCheck.tools.includes('get_memories'), true);
  assert.equal(proCheck.tools.includes('save_memory'), true);
  assert.equal(proCheck.tools.includes('forget_memory'), true);
  assert.equal(proCheck.readOk, true);
  assert.equal(proCheck.saveErr, true);
});

test('providers/index.js connects shared CompanionMemory to WowMcpServer and silent onCompactionSummary harvest', async (t) => {
  const dir = tmp('faic-mem-prov-');
  const prevDataDir = env.dataDir;
  env.dataDir = dir;
  resetAntigravityAuthCache();

  const agyScript = path.join(dir, 'fake-agy-mem.mjs');
  fs.writeFileSync(agyScript, `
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
          send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'agy-m-1', configOptions: [] } });
        } else if (m.method === 'session/prompt') {
          const text = m.params.prompt[0].text;
          if (text.includes('Our adventure log is getting long')) {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Clean summary.<memory-deltas>{"add":[{"scope":"character","category":"goal","text":"Harvested via providers"}]}</memory-deltas>' } } } });
            send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
            continue;
          }
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'usage_update', used: 330000, size: 1048576 } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Acknowledged.' } } } });
          send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } } });
        }
      }
    });
  `);
  const bin = process.platform === 'win32' ? path.join(dir, 'agy.cmd') : path.join(dir, 'agy');
  if (process.platform === 'win32') fs.writeFileSync(bin, `@node "%~dp0fake-agy-mem.mjs" %*\r\n`);
  else fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${agyScript}" "$@"\n`, { mode: 0o755 });

  const hooks = [];
  let resolveHook;
  const hookReady = new Promise((resolve) => { resolveHook = resolve; });
  setCompactionSummaryHook((p) => { hooks.push(p); resolveHook(p); });

  t.after(async () => {
    setCompactionSummaryHook(null);
    await closeProviderSessions();
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'antigravity', timeoutMs: 20000 });
  cfg.antigravity = { ...cfg.antigravity, bin };

  const ans = await runInLang('en', () => ask(cfg, '', [], {
    id: 'prov-1',
    charKey: 'Sharp-Forever',
    chat: { id: 'prov-chat-1', title: 'Test' },
    question: 'Ready?',
    context: { character: { name: 'Sharp', realm: 'Forever', level: 60 }, position: { zone: 'Ironforge' } },
  }, { compactionConfig: { softCap: 320_000 } }));
  assert.equal(ans.text, 'Acknowledged.');
  assert.equal(typeof ans.afterDelivery, 'function');
  ans.afterDelivery();

  await hookReady;
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].summary, 'Clean summary.');
  const mem = getCompanionMemory();
  assert.ok(mem.list({ charKey: 'Sharp-Forever' }).characters['Sharp-Forever'].some((n) => n.text === 'Harvested via providers'));
});

test('server.js Memory CRUD HTTP endpoints enforce Host + X-Forever-AI-Companion and complete full CRUD round-trips', async (t) => {
  const dir = tmp('faic-mem-http-');
  const prevDataDir = env.dataDir;
  env.dataDir = dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'context-cache.json'), JSON.stringify({ 'CachedAlt-Forever': {} }));

  const controller = createController({ log: () => {}, findWowDirs: () => [] });
  const server = createServer(controller, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  t.after(() => {
    controller.stop();
    server.close();
    env.dataDir = prevDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body = {}, headers = { 'x-forever-ai-companion': '1' }) => fetch(`${base}/api/${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  // Security guards: bad Host -> 403; POST mutation without X-Forever-AI-Companion -> 403.
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/memory',
      method: 'GET',
      headers: { host: 'evil.example:1234' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(badHostStatus, 403);

  const noHeaderRes = await post('memory-upsert', { scope: 'account', category: 'preference', text: 'Blocked' }, {});
  assert.equal(noHeaderRes.status, 403);

  // GET /api/memory initially empty, includes knownCharacters from context-cache.json.
  const initial = await fetch(`${base}/api/memory`).then((r) => r.json());
  assert.equal(initial.memoryRev, 0);
  assert.deepEqual(initial.knownCharacters, ['CachedAlt-Forever']);

  // POST /api/memory-upsert creates account & character notes with source='player'.
  const addRes = await post('memory-upsert', {
    scope: 'account',
    category: 'preference',
    text: 'Prefers chill dungeon pacing',
  });
  assert.equal(addRes.status, 200);
  const added = await addRes.json();
  assert.equal(added.note.source, 'player');
  assert.equal(added.memory.memoryRev, 1);

  const charAdd = await (await post('memory-upsert', {
    scope: 'character',
    charKey: 'Sharp-Forever',
    category: 'goal',
    text: 'Finish Benediction quest',
  })).json();
  assert.equal(charAdd.memory.counts.total, 2);
  assert.ok(charAdd.memory.knownCharacters.includes('Sharp-Forever'));

  // Validation error (> 160 chars) returns HTTP 400 cleanly.
  const tooLongRes = await post('memory-upsert', {
    scope: 'account',
    category: 'preference',
    text: 'w'.repeat(161),
  });
  assert.equal(tooLongRes.status, 400);

  // Edit via replaceId.
  const editJson = await (await post('memory-upsert', {
    scope: 'character',
    charKey: 'Sharp-Forever',
    category: 'plan',
    text: 'Do MC Eye of Divinity quest tonight',
    replaceId: charAdd.note.id,
  })).json();
  assert.equal(editJson.replaced, true);
  assert.equal(editJson.note.text, 'Do MC Eye of Divinity quest tonight');

  // /api/status reflects live memory rev & counts.
  const st = await fetch(`${base}/api/status`).then((r) => r.json());
  assert.equal(st.memory.rev, editJson.memory.memoryRev);
  assert.equal(st.memory.total, 2);

  // Remove single note & clear scope.
  const rmJson = await (await post('memory-remove', { id: added.note.id })).json();
  assert.equal(rmJson.removed, true);
  assert.equal(rmJson.memory.counts.account, 0);

  const clearJson = await (await post('memory-clear', { scope: 'character', charKey: 'Sharp-Forever' })).json();
  assert.equal(clearJson.cleared, 1);
  assert.equal(clearJson.memory.counts.total, 0);
});
