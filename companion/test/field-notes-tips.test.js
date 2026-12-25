// Tests for issue #121 (specs #104, #105, #106): Field Notes tips using their
// own per-provider model and effort for Claude subscription and Antigravity,
// shared ACP session model switching, fallback to chat model on rejection,
// retired-model reset to "Same as chat" with one Model Notice, signed-out /
// out-of-usage one-retry silent drop, compaction & ledger accuracy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, applyPreset, env, loadConfig, presetFieldNotesTip, readUserConfig, saveConfig, wowPaths } from '../src/config.js';
import { createCatalog } from '../src/models/catalog.js';
import { resolveTurnEffort } from '../src/models/effort.js';
import { modelRepairNotice, setModelRepairHook, setModelRepairLog } from '../src/models/repair.js';
import { createAcpEngine } from '../src/acp/engine.js';
import { askClaudeCode, claudeCodeLegacy } from '../src/acp/claude.js';
import { askAntigravity, resetAntigravityAuthCache } from '../src/acp/antigravity.js';
import { createCompactionCoordinator } from '../src/context/compactor.js';
import { createForeverAlmanac } from '../src/context/almanac.js';
import { createUsageLedger } from '../src/usage/index.js';
import { buildInvocationRecord } from '../src/usage/invocation.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { createController } from '../src/app/controller.js';
import { runInLang } from '../src/i18n.js';

function tmpDir(prefix = 'faic-fn-tips-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function catalogWith({ claude = null, antigravity = null } = {}) {
  const sources = [];
  if (claude) {
    sources.push({
      preset: 'claude-code',
      discoverOnStartup: true,
      defaultChoice: 'sonnet',
      normalize: () => claude,
      discover: async () => claude,
      seed: claude,
    });
  }
  if (antigravity) {
    sources.push({
      preset: 'antigravity',
      discoverOnStartup: true,
      defaultChoice: 'default',
      normalize: () => antigravity,
      discover: async () => antigravity,
      seed: antigravity,
    });
  }
  return createCatalog(sources);
}

const CLAUDE_MODELS = [
  {
    id: 'sonnet',
    label: 'Sonnet 4.6',
    alias: true,
    effortLevels: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'max', name: 'Max' },
    ],
    defaultEffort: 'medium',
  },
  {
    id: 'opus',
    label: 'Opus 4.7',
    alias: true,
    effortLevels: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'Xhigh' },
      { id: 'max', name: 'Max' },
    ],
    defaultEffort: 'xhigh',
  },
  {
    id: 'claude-haiku-4-5',
    label: 'Haiku 4.5',
    effortLevels: [],
  },
];

const AGY_MODELS = [
  {
    id: 'default',
    label: "Your plan's default",
    alias: true,
    effortLevels: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'Extra' },
    ],
    defaultEffort: 'high',
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini Neon',
    effortLevels: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'xhigh', name: 'Extra' },
    ],
    defaultEffort: 'high',
  },
  {
    id: 'gemini-4-helium',
    label: 'Gemini Helium',
    effortLevels: [
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
    defaultEffort: 'medium',
  },
  {
    id: 'gemini-pro-orchestrator',
    label: 'Orchestrator (Neon)',
    effortLevels: [],
  },
];

// --- Seam 1: Config & effort/model resolution --------------------------------

test('config stores fieldNotesTips separately per subscription provider without overwriting efforts', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');

  // Fresh install starts as "Same as chat" (null model, null effort).
  assert.deepEqual(presetFieldNotesTip(loadConfig(file), 'claude-code'), { model: null, effort: null });
  assert.deepEqual(presetFieldNotesTip(loadConfig(file), 'antigravity'), { model: null, effort: null });
  assert.equal(presetFieldNotesTip(loadConfig(file), 'codex'), null);

  // Saved separately for Claude subscription and Antigravity; never overwrites `efforts`.
  saveConfig({
    preset: 'claude-code',
    models: { 'claude-code': 'opus', antigravity: 'gemini-4-neon' },
    efforts: { 'claude-code': 'low', antigravity: 'low', codex: 'high' },
    fieldNotesTips: {
      'claude-code': { model: 'sonnet', effort: 'low' },
      antigravity: { model: 'gemini-4-helium', effort: 'medium' },
    },
  }, file);

  const raw = readUserConfig(file);
  assert.deepEqual(raw.efforts, { 'claude-code': 'low', antigravity: 'low', codex: 'high' });
  assert.deepEqual(raw.fieldNotesTips, {
    'claude-code': { model: 'sonnet', effort: 'low' },
    antigravity: { model: 'gemini-4-helium', effort: 'medium' },
  });

  const claudeCfg = loadConfig(file);
  assert.deepEqual(presetFieldNotesTip(claudeCfg, 'claude-code'), { model: 'sonnet', effort: 'low' });
  assert.equal(claudeCfg.claudeCode.tipModel, 'sonnet');
  assert.equal(claudeCfg.claudeCode.tipEffort, 'low');
  assert.equal(claudeCfg.claudeCode.model, 'opus');

  const agyCfg = applyPreset({ ...claudeCfg, preset: 'antigravity' });
  assert.deepEqual(presetFieldNotesTip(agyCfg, 'antigravity'), { model: 'gemini-4-helium', effort: 'medium' });
  assert.equal(agyCfg.antigravity.tipModel, 'gemini-4-helium');
  assert.equal(agyCfg.antigravity.tipEffort, 'medium');
  assert.equal(agyCfg.antigravity.model, 'gemini-4-neon');
});

test('resolveTurnEffort uses tipEffort on proactive tips and req.chat.effort on manual turns', async () => {
  const cat = catalogWith({ claude: CLAUDE_MODELS, antigravity: AGY_MODELS });
  await cat.refresh('claude-code', { contextOverride: {} });
  await cat.refresh('antigravity', { contextOverride: {} });

  const tipReq = { proactive: { kind: 'level', level: 20 }, chat: { effort: 'max' } };
  const manualReq = { chat: { effort: 'max' } };

  // Proactive tip with explicit tipEffort -> uses tipEffort, ignores req.chat.effort.
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'sonnet', req: tipReq, tipEffort: 'low', catalog: cat }), {
    wireEffort: 'low',
    defaultEffort: 'default',
    knownDefaultEffort: 'medium',
    cliEffort: 'low',
    ledgerEffort: 'low',
    supported: true,
  });

  // Proactive tip whose tipEffort is unsupported by the model (xhigh on sonnet) -> falls back to model default.
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'sonnet', req: tipReq, tipEffort: 'xhigh', catalog: cat }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: 'medium',
    cliEffort: null,
    ledgerEffort: 'medium',
    supported: true,
  });

  // Proactive tip with untouched tipEffort (null) -> follows model default (xhigh on opus).
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'opus', req: tipReq, tipEffort: null, catalog: cat }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: 'xhigh',
    cliEffort: null,
    ledgerEffort: 'xhigh',
    supported: true,
  });

  // Proactive tip on no-effort model (Haiku 4.5 / Orchestrator) -> unsupported even if tipEffort was set.
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'claude-haiku-4-5', req: tipReq, tipEffort: 'low', catalog: cat }), {
    wireEffort: null,
    defaultEffort: null,
    knownDefaultEffort: null,
    cliEffort: null,
    ledgerEffort: null,
    supported: false,
  });
  assert.deepEqual(resolveTurnEffort('antigravity', { model: 'gemini-pro-orchestrator', req: tipReq, tipEffort: 'low', catalog: cat }), {
    wireEffort: null,
    defaultEffort: null,
    knownDefaultEffort: null,
    cliEffort: null,
    ledgerEffort: null,
    supported: false,
  });

  // Antigravity proactive tip with explicit valid effort vs unsupported effort (xhigh on Helium -> medium default).
  assert.equal(resolveTurnEffort('antigravity', { model: 'gemini-4-helium', req: tipReq, tipEffort: 'low', catalog: cat }).wireEffort, 'low');
  assert.equal(resolveTurnEffort('antigravity', { model: 'gemini-4-helium', req: tipReq, tipEffort: 'xhigh', catalog: cat }).wireEffort, 'medium');

  // Manual question in Field Notes chat ignores tipEffort and keeps req.chat.effort.
  assert.equal(resolveTurnEffort('claude-code', { model: 'sonnet', req: manualReq, tipEffort: 'low', catalog: cat }).wireEffort, 'max');
  assert.equal(resolveTurnEffort('antigravity', { model: 'gemini-4-neon', req: { chat: { effort: 'xhigh' } }, tipEffort: 'low', catalog: cat }).wireEffort, 'xhigh');
});

// --- Seam 2: Provider turns, shared ACP session, fallback, repair, compaction, ledger ---

const FAKE_CLAUDE_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_TIP_LOG;
const record = (x) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(x);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};
const MODELS = ['default', 'sonnet', 'opus', 'claude-haiku-4-5'];
const EFFORTS = {
  sonnet: ['default', 'low', 'medium', 'high', 'max'],
  opus: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
  'claude-haiku-4-5': [],
  default: ['default', 'low', 'medium', 'high'],
};
const sessions = new Map();
let buf = '', seq = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const optsFor = (s) => {
  const out = [{ id: 'model', category: 'model', type: 'select', currentValue: s.model, options: MODELS.map((v) => ({ value: v, name: v })) }];
  const ef = EFFORTS[s.model] || [];
  if (ef.length) out.push({ id: 'effort', category: 'thought_level', type: 'select', currentValue: s.effort || 'default', options: ef.map((v) => ({ value: v, name: v })) });
  return out;
};

process.stdin.on('data', (c) => {
  buf += String(c);
  const lines = buf.split(/\\r?\\n/); buf = lines.pop() ?? '';
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.method === 'initialize') {
      send({ jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 2,
        info: { name: 'FakeClaudeTipACP', version: '2.0' },
        capabilities: { session: { mcp: { acp: {} }, systemPrompt: { mode: { override: {} } }, compaction: {} } },
      } });
    } else if (m.method === 'session/new') {
      const model = m.params?._meta?.claudeCode?.options?.model || 'default';
      if (process.env.FAKE_REJECT_MODEL && model === process.env.FAKE_REJECT_MODEL) {
        record({ cmd: 'new-reject', model });
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: "There's an issue with the selected model (" + model + "). It may not exist or you may not have access to it." } });
        continue;
      }
      const sid = 'cl-sess-' + (++seq);
      const s = { model, effort: 'default' };
      sessions.set(sid, s);
      record({ cmd: 'new', sid, model });
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, configOptions: optsFor(s) } });
    } else if (m.method === 'session/close') {
      record({ cmd: 'close', sid: m.params.sessionId });
      send({ jsonrpc: '2.0', id: m.id, result: {} });
    } else if (m.method === 'session/resume') {
      const sid = m.params.sessionId;
      const model = m.params?._meta?.claudeCode?.options?.model || sessions.get(sid)?.model || 'default';
      if (process.env.FAKE_REJECT_MODEL && model === process.env.FAKE_REJECT_MODEL) {
        record({ cmd: 'resume-reject', sid, model });
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid params: unknown model ' + model } });
        continue;
      }
      const s = { model, effort: 'default' };
      sessions.set(sid, s);
      record({ cmd: 'resume', sid, model });
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, configOptions: optsFor(s) } });
    } else if (m.method === 'session/set_config_option') {
      const s = sessions.get(m.params.sessionId);
      if (m.params.configId === 'effort') s.effort = m.params.value;
      if (m.params.configId === 'model') s.model = m.params.value;
      record({ cmd: 'set', sid: m.params.sessionId, configId: m.params.configId, value: m.params.value });
      send({ jsonrpc: '2.0', id: m.id, result: { configOptions: optsFor(s) } });
    } else if (m.method === 'session/prompt') {
      const s = sessions.get(m.params.sessionId);
      record({ cmd: 'prompt', sid: m.params.sessionId, model: s.model, effort: s.effort });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: s.model + '/' + s.effort } } } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } });
    }
  }
});
`;

test('Claude subscription: tip uses tip model/effort while typed Field Notes question keeps chat model/effort on same ACP session', async (t) => {
  const dir = tmpDir('faic-cl-tip-');
  const script = path.join(dir, 'fake-claude.mjs');
  const logFile = path.join(dir, 'log.json');
  fs.writeFileSync(script, FAKE_CLAUDE_ACP);
  process.env.FAKE_TIP_LOG = logFile;
  delete process.env.FAKE_REJECT_MODEL;

  const engine = createAcpEngine({ storeFile: path.join(dir, 'acp-sessions.json'), idleTimeoutMs: 60000 });
  const almanac = createForeverAlmanac({ autoStart: false });
  const cat = catalogWith({ claude: CLAUDE_MODELS });
  await cat.refresh('claude-code', { contextOverride: {} });

  t.after(async () => {
    await engine.close();
    delete process.env.FAKE_TIP_LOG;
    delete process.env.FAKE_REJECT_MODEL;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = applyPreset({
    ...DEFAULTS,
    preset: 'claude-code',
    models: { 'claude-code': 'opus' },
    fieldNotesTips: { 'claude-code': { model: 'sonnet', effort: 'low' } },
    timeoutMs: 10000,
  });
  const opts = {
    findClaudeAcp: () => ({ kind: 'script', nodePath: process.execPath, scriptPath: script }),
    modelCatalog: cat,
    almanac,
    cwd: dir,
  };
  const chat = { id: 'fn:Sharp-Forever', title: 'Field Notes' };
  const context = { character: { name: 'Sharp', realm: 'Forever', level: 20, class: 'Hunter' } };

  // 1. Tip runs on tip model (sonnet) at tip effort (low), ignoring chat's opus / req.chat.effort.
  const tipRes = await runInLang('en', () => askClaudeCode(engine, cfg, 'sys', [{ role: 'user', content: '' }], {
    id: 'tip-1', chat: { ...chat, effort: 'max' }, proactive: { kind: 'level', key: 'level:20', level: 20 }, question: '', context,
  }, opts));
  assert.equal(tipRes.text, 'sonnet/low');
  assert.equal(tipRes.telemetry.effort, 'low');
  assert.equal(tipRes.telemetry.requestedModel, 'sonnet');

  // 2. Typed question in the same Field Notes chat switches via close+resume to chat model (opus) at its own effort (high).
  const manualRes = await runInLang('en', () => askClaudeCode(engine, cfg, 'sys', [{ role: 'user', content: 'Where next?' }], {
    id: 'ask-1', chat: { ...chat, effort: 'high' }, question: 'Where next?', context,
  }, opts));
  assert.equal(manualRes.text, 'opus/high');
  assert.equal(manualRes.telemetry.effort, 'high');

  const log = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  const prompts = log.filter((e) => e.cmd === 'prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].sid, prompts[1].sid, 'same ACP session reused across tip and typed question');
  assert.ok(log.some((e) => e.cmd === 'close'), 'Claude model switch closed warm session');
  assert.ok(log.some((e) => e.cmd === 'resume' && e.model === 'opus'), 'resumed with chat model');
});

test('Claude subscription: rejected tip model falls back to chat model without notice; retired tip model resets to Same as chat with one Model Notice', async (t) => {
  const prevDir = env.dataDir;
  const dir = tmpDir('faic-cl-repair-');
  env.dataDir = dir;
  const script = path.join(dir, 'fake-claude.mjs');
  const logFile = path.join(dir, 'log.json');
  fs.writeFileSync(script, FAKE_CLAUDE_ACP);
  process.env.FAKE_TIP_LOG = logFile;

  const engine = createAcpEngine({ storeFile: path.join(dir, 'acp-sessions.json'), idleTimeoutMs: 60000 });
  const almanac = createForeverAlmanac({ autoStart: false });

  t.after(async () => {
    setModelRepairHook(null);
    setModelRepairLog(() => {});
    await engine.close();
    env.dataDir = prevDir;
    delete process.env.FAKE_TIP_LOG;
    delete process.env.FAKE_REJECT_MODEL;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Rejected tip model that is still in the live catalog -> one-turn fallback to chat model (opus), no notice, setting kept.
  const liveCat = catalogWith({ claude: CLAUDE_MODELS });
  await liveCat.refresh('claude-code', { contextOverride: {} });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    guideUrl: null,
    preset: 'claude-code',
    models: { 'claude-code': 'opus' },
    efforts: { 'claude-code': 'low' },
    fieldNotesTips: { 'claude-code': { model: 'claude-haiku-4-5', effort: 'low' } },
  }));
  const controller = createController({ findWowDirs: () => [], catalog: liveCat });
  t.after(() => controller.stop());

  process.env.FAKE_REJECT_MODEL = 'claude-haiku-4-5';
  const cfg1 = loadConfig();
  const res1 = await runInLang('en', () => askClaudeCode(engine, cfg1, 'sys', [{ role: 'user', content: '' }], {
    id: 'tip-rej', chat: { id: 'fn:Sharp-Forever' }, proactive: { kind: 'level', key: 'level:20', level: 20 }, question: '', context: {},
  }, {
    findClaudeAcp: () => ({ kind: 'script', nodePath: process.execPath, scriptPath: script }),
    modelCatalog: liveCat,
    almanac,
    cwd: dir,
  }));
  assert.equal(res1.text, 'opus/low', 'fell back to chat model (opus) and applied valid tipEffort');
  assert.equal(readUserConfig().fieldNotesTips['claude-code'].model, 'claude-haiku-4-5', 'not retired -> kept');
  assert.equal((await controller.status()).ai.modelNotice, null, 'not retired -> no Model Notice');

  // 2. Tip model proven retired (absent from live catalog) -> falls back to chat model, resets tip to Same as chat, emits ONE Model Notice.
  delete process.env.FAKE_REJECT_MODEL;
  const retiredCat = catalogWith({
    claude: CLAUDE_MODELS.filter((m) => m.id !== 'claude-haiku-4-5'),
  });
  await retiredCat.refresh('claude-code', { contextOverride: {} });
  // Simulate Haiku having been known in an earlier live list (or seed) -> isGone is true.
  assert.equal(retiredCat.isGone('claude-code', 'claude-haiku-4-5'), true);

  const res2 = await runInLang('en', () => askClaudeCode(engine, loadConfig(), 'sys', [{ role: 'user', content: '' }], {
    id: 'tip-ret', chat: { id: 'fn:Sharp-Forever' }, proactive: { kind: 'level', key: 'level:22', level: 22 }, question: '', context: {},
  }, {
    findClaudeAcp: () => ({ kind: 'script', nodePath: process.execPath, scriptPath: script }),
    modelCatalog: retiredCat,
    almanac,
    cwd: dir,
  }));
  assert.equal(res2.text, 'opus/low');
  assert.deepEqual(readUserConfig().fieldNotesTips['claude-code'], { model: null, effort: null }, 'reset to Same as chat');
  assert.equal(readUserConfig().models['claude-code'], 'opus', 'chat model untouched');
  assert.equal(readUserConfig().efforts['claude-code'], 'low', 'legacy efforts untouched');
  const notice = (await controller.status()).ai.modelNotice;
  assert.ok(notice?.text, 'Model Notice set');
  assert.match(notice.text, /Same as chat/i);
  assert.equal(notice.preset, 'claude-code');
});

const FAKE_AGY_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_AGY_TIP_LOG;
const record = (x) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(x);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};
const MODELS = ['gemini-4-neon', 'gemini-4-helium', 'gemini-pro-orchestrator'];
const EFFORTS = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-helium': ['low', 'medium', 'high'],
  'gemini-pro-orchestrator': [],
};
const sessions = new Map();
let buf = '', seq = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const optsFor = (s) => {
  const out = [{ id: 'model', category: 'model', type: 'select', currentValue: s.model, options: MODELS.map((v) => ({ value: v, name: v })) }];
  const ef = EFFORTS[s.model] || [];
  if (ef.length) out.push({ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: s.effort || ef[0], options: ef.map((v) => ({ value: v, name: v })) });
  return out;
};

process.stdin.on('data', (c) => {
  buf += String(c);
  const lines = buf.split(/\\r?\\n/); buf = lines.pop() ?? '';
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = JSON.parse(l);
    if (m.method === 'initialize') {
      send({ jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 1,
        agentInfo: { name: 'FakeAgyTip', version: '1.0' },
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } }, sessionCapabilities: { resume: {} } },
      } });
    } else if (m.method === 'session/list') {
      send({ jsonrpc: '2.0', id: m.id, result: { sessions: [] } });
    } else if (m.method === 'session/new') {
      const sid = 'agy-sess-' + (++seq);
      const s = { model: 'gemini-4-neon', effort: 'high' };
      sessions.set(sid, s);
      record({ cmd: 'new', sid });
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, configOptions: optsFor(s) } });
    } else if (m.method === 'session/set_config_option') {
      const s = sessions.get(m.params.sessionId);
      const cid = m.params.configId;
      const val = m.params.value;
      if (cid === 'model') {
        const rejectFile = process.env.FAKE_AGY_REJECT_FILE;
        const rejectVal = rejectFile && fs.existsSync(rejectFile) ? fs.readFileSync(rejectFile, 'utf8').trim() : '';
        if (rejectVal && val === rejectVal) {
          record({ cmd: 'set-reject', val });
          send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown model ID: ' + val } });
          continue;
        }
        s.model = val;
      } else if (cid === 'thought_level') {
        s.effort = val;
      }
      record({ cmd: 'set', sid: m.params.sessionId, configId: cid, value: val });
      send({ jsonrpc: '2.0', id: m.id, result: { configOptions: optsFor(s) } });
    } else if (m.method === 'session/prompt') {
      const s = sessions.get(m.params.sessionId);
      const ef = (EFFORTS[s.model] || []).length ? s.effort : 'none';
      record({ cmd: 'prompt', sid: m.params.sessionId, model: s.model, effort: ef });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: s.model + '/' + ef } } } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 15 } } });
    }
  }
});
`;

test('Antigravity: tip switches model/effort on shared Field Notes session, falls back to chat model on rejection, and retires cleanly', async (t) => {
  const prevDir = env.dataDir;
  const dir = tmpDir('faic-agy-tip-');
  env.dataDir = dir;
  const binScript = path.join(dir, 'fake-agy.mjs');
  const logFile = path.join(dir, 'log.json');
  fs.writeFileSync(binScript, FAKE_AGY_ACP);
  // Create a thin executable shim for antigravity.
  const shim = path.join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  if (process.platform === 'win32') {
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${binScript}" %*\r\n`);
  } else {
    fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${binScript}" "$@"\n`);
    fs.chmodSync(shim, 0o755);
  }
  process.env.FAKE_AGY_TIP_LOG = logFile;
  const rejectFile = path.join(dir, 'agy-reject.txt');
  process.env.FAKE_AGY_REJECT_FILE = rejectFile;
  resetAntigravityAuthCache();

  const engine = createAcpEngine({ storeFile: path.join(dir, 'acp-sessions.json'), idleTimeoutMs: 60000 });
  const almanac = createForeverAlmanac({ autoStart: false });
  const cat = catalogWith({ antigravity: AGY_MODELS });
  await cat.refresh('antigravity', { contextOverride: {} });

  t.after(async () => {
    setModelRepairHook(null);
    setModelRepairLog(() => {});
    resetAntigravityAuthCache();
    await engine.close();
    env.dataDir = prevDir;
    delete process.env.FAKE_AGY_TIP_LOG;
    delete process.env.FAKE_AGY_REJECT_FILE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    guideUrl: null,
    preset: 'antigravity',
    antigravity: { bin: shim, useDefaultProfile: true },
    models: { antigravity: 'gemini-4-neon' },
    fieldNotesTips: { antigravity: { model: 'gemini-4-helium', effort: 'low' } },
  }));
  const controller = createController({ findWowDirs: () => [], catalog: cat });
  t.after(() => controller.stop());

  const cfg = loadConfig();
  cfg.timeoutMs = 10000;
  const opts = { modelCatalog: cat, almanac, cwd: dir };
  const chat = { id: 'fn:Sharp-Forever', title: 'Field Notes' };

  // 1. Tip uses Helium/low; typed question uses Neon/xhigh on the same session.
  const tipRes = await runInLang('en', () => askAntigravity(engine, cfg, 'sys', [{ role: 'user', content: '' }], {
    id: 'agy-tip-1', chat: { ...chat, effort: 'xhigh' }, proactive: { kind: 'zone', key: 'zone:Westfall', zone: 'Westfall' }, question: '', context: {},
  }, opts));
  assert.equal(tipRes.text, 'gemini-4-helium/low');

  const askRes = await runInLang('en', () => askAntigravity(engine, cfg, 'sys', [{ role: 'user', content: 'Hi' }], {
    id: 'agy-ask-1', chat: { ...chat, effort: 'xhigh' }, question: 'Hi', context: {},
  }, opts));
  assert.equal(askRes.text, 'gemini-4-neon/xhigh');

  const prompts = JSON.parse(fs.readFileSync(logFile, 'utf8')).filter((e) => e.cmd === 'prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].sid, prompts[1].sid, 'same Antigravity ACP session reused');

  // 2. Rejected tip model falls back to chat model (gemini-4-neon) with tipEffort ('low') without resetting config.
  fs.writeFileSync(rejectFile, 'gemini-4-helium');
  const rejRes = await runInLang('en', () => askAntigravity(engine, cfg, 'sys', [{ role: 'user', content: '' }], {
    id: 'agy-tip-2', chat, proactive: { kind: 'level', key: 'level:24', level: 24 }, question: '', context: {},
  }, opts));
  assert.equal(rejRes.text, 'gemini-4-neon/low');
  assert.equal(readUserConfig().fieldNotesTips.antigravity.model, 'gemini-4-helium');
  assert.equal((await controller.status()).ai.modelNotice, null);

  // 3. Retired tip model (absent from live catalog) falls back to chat model and resets to Same as chat with one Model Notice.
  fs.rmSync(rejectFile, { force: true });
  const retiredCat = catalogWith({ antigravity: AGY_MODELS.filter((m) => m.id !== 'gemini-4-helium') });
  await retiredCat.refresh('antigravity', { contextOverride: {} });
  const retRes = await runInLang('en', () => askAntigravity(engine, cfg, 'sys', [{ role: 'user', content: '' }], {
    id: 'agy-tip-3', chat, proactive: { kind: 'level', key: 'level:26', level: 26 }, question: '', context: {},
  }, { ...opts, modelCatalog: retiredCat }));
  assert.equal(retRes.text, 'gemini-4-neon/low');
  assert.deepEqual(readUserConfig().fieldNotesTips.antigravity, { model: null, effort: null });
  assert.match((await controller.status()).ai.modelNotice?.text || '', /Same as chat/i);
});

test('Token Usage Ledger records tip model and effort for proactive tips and chat model for manual turns', () => {
  const cfg = applyPreset({
    ...DEFAULTS,
    preset: 'claude-code',
    models: { 'claude-code': 'opus' },
    fieldNotesTips: { 'claude-code': { model: 'sonnet', effort: 'low' } },
  });

  const tipRec = buildInvocationRecord(
    { kind: 'proactive', cfg, turnId: 'tip-1', startedAt: 1000, endedAt: 1500 },
    { result: { resolvedModel: 'claude-sonnet-4-6', telemetry: { effort: 'low', requestedModel: 'sonnet' }, usage: { input: 50, cached: 0, output: 10 } } },
    { nowMs: 1500 },
  );
  assert.equal(tipRec.provider.requestedModel, 'sonnet');
  assert.equal(tipRec.provider.effort, 'low');

  // Even on failure before provider telemetry, proactive uses tip model as requestedModel.
  const tipErr = buildInvocationRecord(
    { kind: 'proactive', cfg, turnId: 'tip-2', startedAt: 1000, endedAt: 1200 },
    { error: new Error('QUOTA_EXHAUSTED') },
    { nowMs: 1200 },
  );
  assert.equal(tipErr.provider.requestedModel, 'sonnet');

  // Manual turn uses chat model (opus).
  const manualRec = buildInvocationRecord(
    { kind: 'manual', cfg, turnId: 'ask-1', startedAt: 1000, endedAt: 1500 },
    { result: { resolvedModel: 'claude-opus-4-7', telemetry: { effort: 'xhigh' }, usage: { input: 50, cached: 0, output: 10 } } },
    { nowMs: 1500 },
  );
  assert.equal(manualRec.provider.requestedModel, 'opus');
});

test('dispatcher: signed out or out of usage on a proactive tip retries once on same provider, then drops silently', async (t) => {
  const dir = tmpDir('faic-tip-retry-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wowDir = path.join(dir, '_forever_');
  ensurePool(wowDir, { poolSize: 16 });
  const paths = wowPaths(wowDir);
  const downlink = createDownlink({ wowDir, stateFile: path.join(dir, 'state.json'), poolSize: 16 });

  const cfg = applyPreset({
    ...DEFAULTS,
    preset: 'claude-code',
    models: { 'claude-code': 'opus' },
    fieldNotesTips: { 'claude-code': { model: 'sonnet', effort: 'low' } },
  });

  // Case 1: Out of usage fails twice -> exactly 2 calls (1 initial + 1 retry) on same provider, dropped silently (skipped: true).
  const seenProviders = [];
  let failAttempts = 0;
  const events1 = [];
  const d1 = createTurnDispatcher({
    cfg,
    downlink,
    system: () => 'sys',
    contextCache: {},
    transcripts: null,
    usageLedger: null,
    proactiveRetryDelayMs: 0,
    log: () => {},
    onEvent: (e) => events1.push(e),
    askFn: async (callCfg) => {
      seenProviders.push(callCfg.provider);
      failAttempts += 1;
      throw Object.assign(new Error('You reached your plan\'s usage limit.'), { isQuotaError: true });
    },
  });
  const res1 = await d1.submit({ id: 'tip-quota', question: '', proactive: { kind: 'level', key: 'level:10', level: 10 } });
  assert.equal(failAttempts, 2, '1 initial attempt + 1 retry');
  assert.deepEqual(seenProviders, ['claude-code', 'claude-code'], 'never moves to another provider');
  assert.equal(res1.ok, false);
  assert.equal(res1.skipped, true);
  // Slot 1 is ack, Slot 2 is silent skipped REPLY.
  const reply1 = decodeSlotFont(fs.readFileSync(paths.downlinkSlot(2)));
  assert.equal(reply1.payload.id, 'tip-quota');
  assert.equal(reply1.payload.ok, false);
  assert.equal(reply1.payload.skipped, true);
  assert.equal(reply1.payload.text, '');

  // Case 2: Signed out fails once, succeeds on retry -> delivered cleanly!
  let authAttempts = 0;
  const d2 = createTurnDispatcher({
    cfg,
    downlink,
    system: () => 'sys',
    contextCache: {},
    transcripts: null,
    usageLedger: null,
    proactiveRetryDelayMs: 0,
    log: () => {},
    askFn: async (callCfg) => {
      assert.equal(callCfg.provider, 'claude-code');
      authAttempts += 1;
      if (authAttempts === 1) throw Object.assign(new Error('Not signed in'), { isAuthError: true });
      return { text: 'Nice level up!', model: 'Sonnet 4.6' };
    },
  });
  const res2 = await d2.submit({ id: 'tip-auth-recover', question: '', proactive: { kind: 'level', key: 'level:12', level: 12 } });
  assert.equal(authAttempts, 2);
  assert.equal(res2.ok, true);
  assert.equal(res2.text, 'Nice level up!');

  // Case 3: Manual question with auth error does NOT silently skip (returns normal error without proactive retry).
  let manualAttempts = 0;
  const d3 = createTurnDispatcher({
    cfg,
    downlink,
    system: () => 'sys',
    contextCache: {},
    transcripts: null,
    usageLedger: null,
    proactiveRetryDelayMs: 0,
    log: () => {},
    askFn: async () => {
      manualAttempts += 1;
      throw Object.assign(new Error('Not signed in'), { isAuthError: true });
    },
  });
  const res3 = await d3.submit({ id: 'ask-auth', question: 'Where is Hogger?' });
  assert.equal(manualAttempts, 1);
  assert.equal(res3.ok, false);
  assert.equal(res3.skipped, undefined);
});
