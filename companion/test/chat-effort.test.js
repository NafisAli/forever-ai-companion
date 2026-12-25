// Tests for issue #111 / ADR-0022: per-chat effort resolution, always-send ACP
// configuration (new session, resume, model change, retired-model repair, mid-chat
// changes and returning to default), tips, Handoff Summary, Test AI, Token Usage
// Ledger recording, claude -p fallback, and unchanged Codex / API-key providers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCatalog } from '../src/models/catalog.js';
import { resolveOptionEffort, resolveTurnEffort } from '../src/models/effort.js';
import { createAcpEngine } from '../src/acp/engine.js';
import { askAntigravity, fallbackAntigravityEffort, resetAntigravityAuthCache } from '../src/acp/antigravity.js';
import { askClaudeCode, claudeCodeLegacy } from '../src/acp/claude.js';
import { createCompactionCoordinator, HANDOFF_SUMMARY_PROMPT } from '../src/context/compactor.js';
import { createForeverAlmanac } from '../src/context/almanac.js';
import { createUsageLedger } from '../src/usage/index.js';
import { applyPreset, env, loadConfig, readUserConfig } from '../src/config.js';
import { createController } from '../src/app/controller.js';
import { ask, closeProviderSessions } from '../src/providers/index.js';
import { buildInvocationRecord } from '../src/usage/invocation.js';
import { runInLang } from '../src/i18n.js';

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

test('resolveTurnEffort: Claude subscription validates req.chat.effort against catalog levels and uses default otherwise', async () => {
  const cat = catalogWith({
    claude: [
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
        id: 'claude-opus-4-7',
        label: 'Opus 4.7',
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
        id: 'claude-haiku-4-5-20251001',
        label: 'Haiku 4.5',
        effortLevels: [],
      },
      {
        id: 'claude-unknown-default',
        label: 'Mystery',
        effortLevels: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
        ],
      },
    ],
  });
  await cat.refresh('claude-code', { contextOverride: {} });

  // No req.chat.effort -> model default: send "default" to ACP, omit --effort on CLI, ledger records real default.
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'sonnet', req: {}, catalog: cat }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: 'medium',
    cliEffort: null,
    ledgerEffort: 'medium',
    supported: true,
  });

  // Explicit supported level -> passed through to ACP, CLI, and ledger.
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'sonnet', req: { chat: { effort: 'HIGH' } }, catalog: cat }), {
    wireEffort: 'high',
    defaultEffort: 'default',
    knownDefaultEffort: 'medium',
    cliEffort: 'high',
    ledgerEffort: 'high',
    supported: true,
  });

  // Level the model lacks (xhigh on sonnet) or unknown level -> model default.
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'sonnet', req: { chat: { effort: 'xhigh' } }, catalog: cat }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: 'medium',
    cliEffort: null,
    ledgerEffort: 'medium',
    supported: true,
  });
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'sonnet', req: { chat: { effort: 'turbo' } }, catalog: cat }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: 'medium',
    cliEffort: null,
    ledgerEffort: 'medium',
    supported: true,
  });

  // Explicit "default" -> model default (Opus 4.7 default is xhigh).
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'claude-opus-4-7', req: { chat: { effort: 'default' } }, catalog: cat }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: 'xhigh',
    cliEffort: null,
    ledgerEffort: 'xhigh',
    supported: true,
  });

  // Model with no effort levels (Haiku 4.5) -> nothing sent, ledger records null.
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'claude-haiku-4-5-20251001', req: { chat: { effort: 'high' } }, catalog: cat }), {
    wireEffort: null,
    defaultEffort: null,
    knownDefaultEffort: null,
    cliEffort: null,
    ledgerEffort: null,
    supported: false,
  });

  // Unknown default on Claude -> still sends "default" to ACP, omits on CLI, ledger records "default".
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'claude-unknown-default', req: {}, catalog: cat }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: null,
    cliEffort: null,
    ledgerEffort: 'default',
    supported: true,
  });

  // Proactive tips ignore req.chat.effort and use the model's default.
  assert.deepEqual(resolveTurnEffort('claude-code', {
    model: 'sonnet',
    req: { proactive: { kind: 'level', level: 20 }, chat: { effort: 'max' } },
    catalog: cat,
  }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: 'medium',
    cliEffort: null,
    ledgerEffort: 'medium',
    supported: true,
  });
});

test('resolveTurnEffort: Antigravity sends default by name, or Medium / lowest level when default is unknown', async () => {
  const cat = catalogWith({
    antigravity: [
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
        id: 'gemini-4-carbon',
        label: 'Gemini Carbon',
        effortLevels: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'medium',
      },
      {
        id: 'gemini-no-default-with-medium',
        label: 'Unknown Default With Medium',
        effortLevels: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
      },
      {
        id: 'gemini-no-default-no-medium',
        label: 'Unknown Default No Medium',
        effortLevels: [
          { id: 'high', name: 'High' },
          { id: 'xhigh', name: 'Extra' },
        ],
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        label: 'Orchestrator (Neon)',
        effortLevels: [],
      },
    ],
  });
  await cat.refresh('antigravity', { contextOverride: {} });

  // Known default: Gemini Carbon runs at medium, Gemini Neon runs at high.
  assert.deepEqual(resolveTurnEffort('antigravity', { model: 'gemini-4-carbon', req: {}, catalog: cat }), {
    wireEffort: 'medium',
    defaultEffort: 'medium',
    knownDefaultEffort: 'medium',
    cliEffort: null,
    ledgerEffort: 'medium',
    supported: true,
  });
  assert.deepEqual(resolveTurnEffort('antigravity', { model: 'gemini-4-neon', req: {}, catalog: cat }), {
    wireEffort: 'high',
    defaultEffort: 'high',
    knownDefaultEffort: 'high',
    cliEffort: null,
    ledgerEffort: 'high',
    supported: true,
  });
  assert.deepEqual(resolveTurnEffort('antigravity', { model: 'default', req: {}, catalog: cat }), {
    wireEffort: 'high',
    defaultEffort: 'high',
    knownDefaultEffort: 'high',
    cliEffort: null,
    ledgerEffort: 'high',
    supported: true,
  });

  // Level the model lacks (xhigh on Carbon) -> Carbon's default (medium).
  assert.deepEqual(resolveTurnEffort('antigravity', { model: 'gemini-4-carbon', req: { chat: { effort: 'xhigh' } }, catalog: cat }), {
    wireEffort: 'medium',
    defaultEffort: 'medium',
    knownDefaultEffort: 'medium',
    cliEffort: null,
    ledgerEffort: 'medium',
    supported: true,
  });

  // Unknown default: Medium if available, else the model's lowest level.
  assert.equal(resolveTurnEffort('antigravity', { model: 'gemini-no-default-with-medium', req: {}, catalog: cat }).wireEffort, 'medium');
  assert.equal(resolveTurnEffort('antigravity', { model: 'gemini-no-default-no-medium', req: {}, catalog: cat }).wireEffort, 'high');
  assert.equal(resolveTurnEffort('antigravity', { model: 'gemini-no-default-no-medium', req: { chat: { effort: 'bogus' } }, catalog: cat }).wireEffort, 'high');

  // Orchestrator (no effort levels) -> null.
  assert.deepEqual(resolveTurnEffort('antigravity', { model: 'gemini-pro-orchestrator-neon', req: { chat: { effort: 'high' } }, catalog: cat }), {
    wireEffort: null,
    defaultEffort: null,
    knownDefaultEffort: null,
    cliEffort: null,
    ledgerEffort: null,
    supported: false,
  });

  // Tips ignore req.chat.effort -> model default.
  assert.equal(resolveTurnEffort('antigravity', {
    model: 'gemini-4-carbon',
    req: { proactive: { kind: 'zone', zone: 'Westfall' }, chat: { effort: 'high' } },
    catalog: cat,
  }).wireEffort, 'medium');
});

test('resolveTurnEffort: seed-only catalog without effortLevels falls back safely and defers unknown picks to live session', () => {
  const cat = catalogWith({
    claude: [{ id: 'sonnet', label: 'Sonnet', alias: true }],
    antigravity: [
      { id: 'default', label: "Your plan's default", alias: true },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-high-only', label: 'High Only', efforts: ['high', 'xhigh'] },
    ],
  });

  // Claude seed-only: default sends "default" to ACP, omits --effort on CLI.
  assert.deepEqual(resolveTurnEffort('claude-code', { model: 'sonnet', req: {}, catalog: cat }), {
    wireEffort: 'default',
    defaultEffort: 'default',
    knownDefaultEffort: null,
    cliEffort: null,
    ledgerEffort: 'default',
    supported: null,
  });
  // Unknown string on Claude seed-only: CLI omits --effort; ACP receives it and engine validates against live options.
  const claudeUnknown = resolveTurnEffort('claude-code', { model: 'sonnet', req: { chat: { effort: 'bogus' } }, catalog: cat });
  assert.equal(claudeUnknown.cliEffort, null);
  assert.equal(claudeUnknown.defaultEffort, 'default');
  assert.equal(claudeUnknown.ledgerEffort, 'default');

  // Antigravity seed-only: default is Medium, or lowest if no Medium.
  assert.equal(resolveTurnEffort('antigravity', { model: 'default', req: {}, catalog: cat }).wireEffort, 'medium');
  assert.equal(resolveTurnEffort('antigravity', { model: 'gemini-4-neon', req: {}, catalog: cat }).wireEffort, 'medium');
  assert.equal(resolveTurnEffort('antigravity', { model: 'gemini-high-only', req: {}, catalog: cat }).wireEffort, 'high');
  // Seed-only with an explicit pick (e.g. xhigh on Neon): not blocked by stale seed efforts; engine validates live.
  const agySeedPick = resolveTurnEffort('antigravity', { model: 'gemini-4-neon', req: { chat: { effort: 'xhigh' } }, catalog: cat });
  assert.equal(agySeedPick.wireEffort, 'xhigh');
  assert.equal(agySeedPick.defaultEffort, 'medium');

  // Unordered option lists without Medium still pick the true lowest level (high < xhigh, not list[0]).
  assert.equal(resolveOptionEffort(['xhigh', 'high'], 'bogus', 'medium'), 'high');
  assert.equal(resolveOptionEffort(['max', 'high', 'low'], 'bogus', 'medium'), 'low');
  assert.equal(fallbackAntigravityEffort('Thinking level "xhigh" is not offered for model "X"', 'xhigh', ['low', 'medium', 'high', 'xhigh'], 'medium'), 'medium');
});

const isWin = process.platform === 'win32';

const readJsonl = (file) => (
  fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    : []
);

// Fake Antigravity ACP server that models real agy 1.6 carry-over:
// - Starts on gemini-4-neon at "high"
// - Switching models carries over the previous thought_level (e.g. Neon's "high" carries onto Carbon!)
// - Only switching to Orchestrator (no thought_level) clears carry-over
// - Resuming a session resets model to gemini-4-neon and thought_level to "high"
const FAKE_AGY_CARRYOVER = `
import fs from 'node:fs';
const logFile = process.env.FAKE_EFF_AGY_LOG;
const record = (x) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(x) + '\\n'); };

const MODEL_LEVELS = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-high-only': ['high', 'xhigh'],
  'gemini-pro-orchestrator-neon': [],
};

let buf = '';
let nextSid = 0;
let activeModel = 'gemini-4-neon';
let activeEffort = 'high';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

const configOptions = () => {
  const opts = [{
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: activeModel,
    options: Object.keys(MODEL_LEVELS).map((id) => ({ value: id, name: id })),
  }];
  const levels = MODEL_LEVELS[activeModel] || [];
  if (levels.length) {
    opts.push({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: activeEffort,
      options: levels.map((v) => ({ value: v, name: v[0].toUpperCase() + v.slice(1) })),
    });
  }
  return opts;
};

process.stdin.on('data', (chunk) => {
  buf += String(chunk);
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'FakeAgyCarryover', version: '1.6.4' },
          agentCapabilities: {
            sessionCapabilities: { resume: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        },
      });
    } else if (msg.method === 'session/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessions: [] } });
    } else if (msg.method === 'session/new') {
      const sid = 'agy-s-' + (++nextSid);
      // Real agy starts every new session on Neon at high.
      activeModel = 'gemini-4-neon';
      activeEffort = 'high';
      record({ cmd: 'new', sid });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: configOptions() } });
    } else if (msg.method === 'session/resume') {
      activeModel = 'gemini-4-neon';
      activeEffort = 'high';
      record({ cmd: 'resume', sid: msg.params.sessionId });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: configOptions() } });
    } else if (msg.method === 'session/set_config_option') {
      record({ cmd: 'config', sid: msg.params.sessionId, configId: msg.params.configId, value: msg.params.value });
      if (msg.params.configId === 'model') {
        if (msg.params.value === 'gemini-retired') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown model ID: gemini-retired' } });
          continue;
        }
        activeModel = msg.params.value;
        // Carry-over bug in real agy: activeEffort stays at whatever the previous model had!
      } else if (msg.params.configId === 'thought_level') {
        activeEffort = msg.params.value;
      }
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } });
    } else if (msg.method === 'session/prompt') {
      const text = (msg.params.prompt || []).map((p) => p.text || '').join('');
      const isHandoff = text === ${JSON.stringify(HANDOFF_SUMMARY_PROMPT)};
      const effectiveEffort = (MODEL_LEVELS[activeModel] || []).length ? activeEffort : null;
      record({ cmd: 'prompt', sid: msg.params.sessionId, model: activeModel, effort: effectiveEffort, isHandoff });
      const used = text.includes('HARD_BAND') ? 85000 : 1000;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used, size: 100000 } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: isHandoff ? 'Adventure summary.' : 'Answer.' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 10, totalTokens: 110 } } });
    }
  }
});
`;

// Fake Claude ACP v2 server matching claude-agent-acp 0.117.1:
// - Includes { value: 'default', name: 'Default' } on models that support effort
// - Omits thought_level completely on Haiku 4.5
// - Accepts 'default' to return to default mid-session
const FAKE_CLAUDE_EFFORT_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_EFF_CLAUDE_LOG;
const record = (x) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(x) + '\\n'); };

const MODEL_LEVELS = {
  'sonnet': ['default', 'low', 'medium', 'high', 'max'],
  'claude-opus-4-7': ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
  'claude-haiku-4-5-20251001': [],
};

let buf = '';
let nextSid = 0;
let activeModel = 'sonnet';
let activeEffort = 'default';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

const configOptions = () => {
  const opts = [{
    configId: 'model',
    category: 'model',
    name: 'Model',
    type: 'select',
    currentValue: activeModel,
    options: Object.keys(MODEL_LEVELS).map((id) => ({ value: id, name: id })),
  }];
  const levels = MODEL_LEVELS[activeModel] || [];
  if (levels.length) {
    opts.push({
      configId: 'effort',
      category: 'thought_level',
      name: 'Effort',
      type: 'select',
      currentValue: activeEffort,
      options: levels.map((v) => ({ value: v, name: v[0].toUpperCase() + v.slice(1) })),
    });
  }
  return opts;
};

process.stdin.on('data', (chunk) => {
  buf += String(chunk);
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 2,
          info: { name: '@agentclientprotocol/claude-agent-acp', version: '0.117.1' },
          capabilities: {
            session: {
              mcp: { acp: {} },
              systemPrompt: { mode: { override: {} } },
              compaction: {},
            },
          },
        },
      });
    } else if (msg.method === 'session/new') {
      const sid = 'cl-s-' + (++nextSid);
      const opts = msg.params?._meta?.claudeCode?.options || {};
      const reqModel = opts.model && opts.settings?.model === opts.model ? opts.model : 'sonnet';
      if (reqModel === 'claude-retired-4-1') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid params: unknown model claude-retired-4-1' } });
        continue;
      }
      activeModel = reqModel;
      activeEffort = 'default';
      record({ cmd: 'new', sid, model: activeModel });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: configOptions() } });
    } else if (msg.method === 'session/close') {
      record({ cmd: 'close', sid: msg.params.sessionId });
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/resume') {
      const opts = msg.params?._meta?.claudeCode?.options || {};
      const reqModel = opts.model && opts.settings?.model === opts.model ? opts.model : 'sonnet';
      if (reqModel === 'claude-retired-4-1') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid params: unknown model claude-retired-4-1' } });
        continue;
      }
      activeModel = reqModel;
      activeEffort = 'default';
      record({ cmd: 'resume', sid: msg.params.sessionId, model: activeModel });
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: configOptions() } });
    } else if (msg.method === 'session/set_config_option') {
      record({ cmd: 'config', sid: msg.params.sessionId, configId: msg.params.configId, type: msg.params.type, value: msg.params.value });
      if (msg.params.configId === 'model') {
        if (msg.params.value === 'claude-retired-4-1') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid params: unknown model claude-retired-4-1' } });
          continue;
        }
        activeModel = msg.params.value;
      } else if (msg.params.configId === 'effort') {
        activeEffort = msg.params.value;
      }
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } });
    } else if (msg.method === 'session/prompt') {
      const text = (msg.params.prompt || []).map((p) => p.text || '').join('');
      const isHandoff = text === ${JSON.stringify(HANDOFF_SUMMARY_PROMPT)};
      const effectiveEffort = (MODEL_LEVELS[activeModel] || []).length ? activeEffort : null;
      record({ cmd: 'prompt', sid: msg.params.sessionId, model: activeModel, effort: effectiveEffort, isHandoff });
      const used = text.includes('HARD_BAND') ? 85000 : 1000;
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used, size: 100000 } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: isHandoff ? 'Claude adventure summary.' : 'Claude answer.' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, cachedReadTokens: 80, outputTokens: 15 } } });
    }
  }
});
`;

test('Antigravity ACP: Gemini Carbon runs at Medium (not Neon carry-over High), mid-chat change & default keep session, model change & repair re-check, tips & Handoff Summary follow rules', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-eff-agy-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  resetAntigravityAuthCache();

  const script = path.join(dir, 'fake-agy.mjs');
  fs.writeFileSync(script, FAKE_AGY_CARRYOVER);
  const bin = isWin ? path.join(dir, 'agy.cmd') : path.join(dir, 'agy');
  if (isWin) fs.writeFileSync(bin, '@node "%~dp0fake-agy.mjs" %*\r\n');
  else fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });

  const logFile = path.join(dir, 'agy-calls.jsonl');
  process.env.FAKE_EFF_AGY_LOG = logFile;

  const engine = createAcpEngine({ storeFile: path.join(dir, 'acp-sessions.json'), idleTimeoutMs: 60000 });
  const ledger = createUsageLedger({ dir: path.join(dir, 'usage') });
  const almanac = createForeverAlmanac({ autoStart: false });
  const compactor = createCompactionCoordinator({ engine, usageLedger: ledger, defaultBackgroundDelayMs: 10 });

  t.after(async () => {
    compactor.cancelAll();
    await engine.close();
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    delete process.env.FAKE_EFF_AGY_LOG;
    delete process.env.FAKE_EFF_AGY_HARD_USAGE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cat = catalogWith({
    antigravity: [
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
        id: 'gemini-4-carbon',
        label: 'Gemini Carbon',
        effortLevels: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'medium',
      },
      {
        id: 'gemini-high-only',
        label: 'Gemini High Only',
        effortLevels: [
          { id: 'high', name: 'High' },
          { id: 'xhigh', name: 'Extra' },
        ],
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        label: 'Orchestrator (Neon)',
        effortLevels: [],
      },
    ],
  });
  await cat.refresh('antigravity', { contextOverride: {} });

  // Note: saved cfg.efforts / cfg.antigravity.effort = 'low' MUST be ignored!
  const makeCfg = (model) => {
    const cfg = applyPreset({
      ...loadConfig(path.join(dir, 'none.json')),
      preset: 'antigravity',
      models: { antigravity: model },
      efforts: { antigravity: 'low' },
      timeoutMs: 20000,
    });
    cfg.antigravity = { ...cfg.antigravity, bin, model };
    return cfg;
  };
  const baseOpts = { almanac, compactor, usageLedger: ledger, modelCatalog: cat, cwd: dir };
  const ctx = { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 20 } };

  // 1. New chat on Gemini Carbon runs at Medium, NOT Neon's carried-over High and NOT saved cfg effort "low".
  const r1 = await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-4-carbon'), '', [{ role: 'user', content: 'Where next?' }],
    { id: 't1', chat: { id: 'c1' }, question: 'Where next?', context: ctx },
    baseOpts,
  ));
  assert.equal(r1.telemetry.effort, 'medium');
  let prompts = readJsonl(logFile).filter((c) => c.cmd === 'prompt');
  assert.equal(prompts[0].model, 'gemini-4-carbon');
  assert.equal(prompts[0].effort, 'medium');

  // 2. Mid-chat effort change (medium -> high -> back to default medium) keeps the SAME ACP Session!
  const r2 = await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-4-carbon'), '', [{ role: 'user', content: 'Think harder' }],
    { id: 't2', lastTurnId: 't1', chat: { id: 'c1', effort: 'high' }, question: 'Think harder', context: ctx },
    baseOpts,
  ));
  assert.equal(r2.telemetry.effort, 'high');
  assert.equal(r2.telemetry.sessionId, r1.telemetry.sessionId);

  const r3 = await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-4-carbon'), '', [{ role: 'user', content: 'Back to default' }],
    { id: 't3', lastTurnId: 't2', chat: { id: 'c1' }, question: 'Back to default', context: ctx },
    baseOpts,
  ));
  assert.equal(r3.telemetry.effort, 'medium');
  assert.equal(r3.telemetry.sessionId, r1.telemetry.sessionId);

  // 3. Model change mid-chat: switch to Neon at xhigh, then switch back to Carbon while chat still sends xhigh -> Carbon falls back to medium!
  const r4 = await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-4-neon'), '', [{ role: 'user', content: 'On Neon xhigh' }],
    { id: 't4', lastTurnId: 't3', chat: { id: 'c1', effort: 'xhigh' }, question: 'On Neon xhigh', context: ctx },
    baseOpts,
  ));
  assert.equal(r4.telemetry.effort, 'xhigh');
  assert.equal(r4.telemetry.sessionId, r1.telemetry.sessionId);

  const r5 = await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-4-carbon'), '', [{ role: 'user', content: 'Back on Carbon' }],
    { id: 't5', lastTurnId: 't4', chat: { id: 'c1', effort: 'xhigh' }, question: 'Back on Carbon', context: ctx },
    baseOpts,
  ));
  assert.equal(r5.telemetry.effort, 'medium');
  assert.equal(r5.telemetry.sessionId, r1.telemetry.sessionId);

  // 4. Unknown default without Medium (gemini-high-only: [high, xhigh]) -> lowest level ("high").
  const r6 = await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-high-only'), '', [{ role: 'user', content: 'No medium' }],
    { id: 't6', chat: { id: 'c-high-only' }, question: 'No medium', context: ctx },
    baseOpts,
  ));
  assert.equal(r6.telemetry.effort, 'high');

  // 5. Model without effort (Orchestrator) -> sends no thought_level, telemetry.effort is null.
  const r7 = await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-pro-orchestrator-neon'), '', [{ role: 'user', content: 'Orch' }],
    { id: 't7', chat: { id: 'c-orch', effort: 'high' }, question: 'Orch', context: ctx },
    baseOpts,
  ));
  assert.equal(r7.telemetry.effort, null);

  // 6. Retired-model repair: gemini-retired rejected -> falls back to default (Neon, default high) and re-checks effort.
  const r8 = await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-retired'), '', [{ role: 'user', content: 'Repaired' }],
    { id: 't8', chat: { id: 'c-repair', effort: 'bogus' }, question: 'Repaired', context: ctx },
    baseOpts,
  ));
  assert.equal(r8.telemetry.effort, 'high');

  // 7. Tip ignores req.chat.effort and uses the chat's model at its default (Carbon -> medium).
  // Also trigger hard-band Handoff Summary on a subsequent question at "high" and on a tip at default ("medium").
  await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-4-carbon'), '', [{ role: 'user', content: 'Seed HARD_BAND' }],
    { id: 't9', chat: { id: 'c-compact', effort: 'low' }, question: 'Seed HARD_BAND', context: ctx },
    baseOpts,
  ));
  // Triggering question at "high" -> its pre-turn Handoff Summary must ALSO run at "high"!
  await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-4-carbon'), '', [{ role: 'user', content: 'High question HARD_BAND' }],
    { id: 't10', lastTurnId: 't9', chat: { id: 'c-compact', effort: 'high' }, question: 'High question HARD_BAND', context: ctx },
    baseOpts,
  ));
  // Triggering tip (with chat.effort='high' ignored!) -> tip AND its Handoff Summary both run at default "medium"!
  await runInLang('en', () => askAntigravity(
    engine, makeCfg('gemini-4-carbon'), '', [{ role: 'user', content: '' }],
    { id: 't11', lastTurnId: 't10', chat: { id: 'c-compact', effort: 'high' }, proactive: { kind: 'zone', zone: 'Westfall' }, context: ctx },
    baseOpts,
  ));

  const handoffs = readJsonl(logFile).filter((c) => c.cmd === 'prompt' && c.isHandoff);
  assert.equal(handoffs.length, 2);
  assert.equal(handoffs[0].model, 'gemini-4-carbon');
  assert.equal(handoffs[0].effort, 'high', 'Handoff Summary triggered by high question runs at high');
  assert.equal(handoffs[1].model, 'gemini-4-carbon');
  assert.equal(handoffs[1].effort, 'medium', 'Handoff Summary triggered by tip runs at model default');

  const tipPrompt = readJsonl(logFile).filter((c) => c.cmd === 'prompt' && !c.isHandoff).at(-1);
  assert.equal(tipPrompt.effort, 'medium', 'tip ignored req.chat.effort=high and ran at default medium');

  // Verify ledger compaction records captured the real effort for both handoffs.
  const ledgerLines = fs.readdirSync(path.join(dir, 'usage'))
    .flatMap((f) => readJsonl(path.join(dir, 'usage', f)));
  const compactRecs = ledgerLines.filter((l) => l.kind === 'compaction');
  assert.deepEqual(compactRecs.map((r) => r.provider.effort), ['high', 'medium']);
});

test('Claude ACP: sends effort after new/resumed session and model change, supports mid-chat change & returning to default, ignores saved efforts, and handles Haiku & claude -p fallback', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-eff-claude-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');

  const script = path.join(dir, 'fake-claude-acp.mjs');
  fs.writeFileSync(script, FAKE_CLAUDE_EFFORT_ACP);
  const logFile = path.join(dir, 'claude-calls.jsonl');
  process.env.FAKE_EFF_CLAUDE_LOG = logFile;

  const legacyScript = path.join(dir, 'fake-claude-cli.mjs');
  const legacyLog = path.join(dir, 'claude-cli.jsonl');
  fs.writeFileSync(legacyScript, `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(legacyLog)}, JSON.stringify({ args: process.argv.slice(2) }) + '\\n');
    console.log(JSON.stringify({
      is_error: false,
      result: 'Fallback reply.',
      modelUsage: { 'claude-sonnet-4-6': { inputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 5 } },
    }));
  `);
  const legacyBin = isWin ? path.join(dir, 'claude.cmd') : path.join(dir, 'claude');
  if (isWin) fs.writeFileSync(legacyBin, '@node "%~dp0fake-claude-cli.mjs" %*\r\n');
  else fs.writeFileSync(legacyBin, `#!/bin/sh\nexec "${process.execPath}" "${legacyScript}" "$@"\n`, { mode: 0o755 });

  const engine = createAcpEngine({ storeFile: path.join(dir, 'acp-sessions.json'), idleTimeoutMs: 60000 });
  const ledger = createUsageLedger({ dir: path.join(dir, 'usage') });
  const almanac = createForeverAlmanac({ autoStart: false });
  const compactor = createCompactionCoordinator({ engine, usageLedger: ledger, defaultBackgroundDelayMs: 10 });

  t.after(async () => {
    compactor.cancelAll();
    await engine.close();
    env.dataDir = prevDataDir;
    delete process.env.FAKE_EFF_CLAUDE_LOG;
    delete process.env.FAKE_EFF_CLAUDE_HARD_USAGE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cat = catalogWith({
    claude: [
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
        id: 'claude-opus-4-7',
        label: 'Opus 4.7',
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
        id: 'claude-haiku-4-5-20251001',
        label: 'Haiku 4.5',
        effortLevels: [],
      },
    ],
  });
  await cat.refresh('claude-code', { contextOverride: {} });

  const makeCfg = (model) => {
    const cfg = applyPreset({
      ...loadConfig(path.join(dir, 'none.json')),
      preset: 'claude-code',
      models: { 'claude-code': model },
      efforts: { 'claude-code': 'low' }, // saved effort MUST be ignored!
      timeoutMs: 20000,
    });
    cfg.claudeCode = { ...cfg.claudeCode, bin: legacyBin, model };
    return cfg;
  };
  const acpOpts = {
    findClaudeAcp: () => ({ kind: 'script', nodePath: process.execPath, scriptPath: script }),
    almanac,
    compactor,
    usageLedger: ledger,
    modelCatalog: cat,
    cwd: dir,
  };
  const ctx = { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 20 } };

  // 1. New session at default -> ALWAYS sends set_config_option(effort, "default") even though initial currentValue was already "default"!
  const r1 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'Hi' }],
    { id: 't1', chat: { id: 'c1' }, question: 'Hi', context: ctx },
    acpOpts,
  ));
  assert.equal(r1.telemetry.effort, 'medium', 'ledger/telemetry records the real default level (medium)');
  let events = readJsonl(logFile);
  assert.ok(events.some((e) => e.cmd === 'config' && e.configId === 'effort' && e.type === 'id' && e.value === 'default'));

  // 2. Mid-chat change to "high", then back to default -> keeps same ACP Session!
  const r2 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'Harder' }],
    { id: 't2', lastTurnId: 't1', chat: { id: 'c1', effort: 'high' }, question: 'Harder', context: ctx },
    acpOpts,
  ));
  assert.equal(r2.telemetry.effort, 'high');
  assert.equal(r2.telemetry.sessionId, r1.telemetry.sessionId);

  const r3 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'Back to default' }],
    { id: 't3', lastTurnId: 't2', chat: { id: 'c1' }, question: 'Back to default', context: ctx },
    acpOpts,
  ));
  assert.equal(r3.telemetry.effort, 'medium');
  assert.equal(r3.telemetry.sessionId, r1.telemetry.sessionId);
  events = readJsonl(logFile);
  assert.equal(events.filter((e) => e.cmd === 'prompt').at(-1).effort, 'default');

  // 3. Cross-process resume ALWAYS re-sends effort even for default.
  await engine.close();
  const countBeforeResume = readJsonl(logFile).length;
  const r4 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'Resumed' }],
    { id: 't4', lastTurnId: 't3', chat: { id: 'c1' }, question: 'Resumed', context: ctx },
    acpOpts,
  ));
  assert.equal(r4.telemetry.effort, 'medium');
  const resumeSlice = readJsonl(logFile).slice(countBeforeResume);
  assert.ok(resumeSlice.some((e) => e.cmd === 'resume'));
  assert.ok(resumeSlice.some((e) => e.cmd === 'config' && e.configId === 'effort' && e.value === 'default'));

  // 4. Model change to Opus 4.7 (default xhigh) with chat.effort="xhigh", then switch back to Sonnet (no xhigh) -> falls back to default ("default" on wire, "medium" in telemetry)!
  const r5 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-opus-4-7'), 'You are Fizzi.', [{ role: 'user', content: 'Opus xhigh' }],
    { id: 't5', lastTurnId: 't4', chat: { id: 'c1', effort: 'xhigh' }, question: 'Opus xhigh', context: ctx },
    acpOpts,
  ));
  assert.equal(r5.telemetry.effort, 'xhigh');

  const countBeforeSwitchBack = readJsonl(logFile).length;
  const r6 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'Back to Sonnet' }],
    { id: 't6', lastTurnId: 't5', chat: { id: 'c1', effort: 'xhigh' }, question: 'Back to Sonnet', context: ctx },
    acpOpts,
  ));
  assert.equal(r6.telemetry.effort, 'medium');
  const switchSlice = readJsonl(logFile).slice(countBeforeSwitchBack);
  assert.ok(switchSlice.some((e) => e.cmd === 'close'));
  assert.ok(switchSlice.some((e) => e.cmd === 'resume' && e.model === 'sonnet'));
  assert.equal(switchSlice.some((e) => e.cmd === 'config' && e.configId === 'model'), false);
  assert.ok(switchSlice.some((e) => e.cmd === 'config' && e.configId === 'effort' && e.value === 'default'));

  // 5. Haiku 4.5 (no effort) -> sends no effort config option, telemetry.effort is null.
  const countBeforeHaiku = readJsonl(logFile).length;
  const r7 = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-haiku-4-5-20251001'), 'You are Fizzi.', [{ role: 'user', content: 'Fast' }],
    { id: 't7', chat: { id: 'c-haiku', effort: 'high' }, question: 'Fast', context: ctx },
    acpOpts,
  ));
  assert.equal(r7.telemetry.effort, null);
  const haikuSlice = readJsonl(logFile).slice(countBeforeHaiku);
  assert.equal(haikuSlice.some((e) => e.cmd === 'config' && e.configId === 'effort'), false);

  // 5b. Retired-model repair on Claude: claude-retired-4-1 -> falls back to default/sonnet and re-checks xhigh -> default ("medium").
  const rRepair = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('claude-retired-4-1'), 'You are Fizzi.', [{ role: 'user', content: 'Repaired' }],
    { id: 't7b', chat: { id: 'c-cl-repair', effort: 'xhigh' }, question: 'Repaired', context: ctx },
    acpOpts,
  ));
  assert.equal(rRepair.telemetry.effort, 'medium');

  // 5c. Claude Handoff Summary uses triggering question's effort ("high") and triggering tip's default ("medium").
  await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'Seed HARD_BAND' }],
    { id: 't8a', chat: { id: 'c-cl-compact', effort: 'low' }, question: 'Seed HARD_BAND', context: ctx },
    acpOpts,
  ));
  await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'High HARD_BAND' }],
    { id: 't8b', lastTurnId: 't8a', chat: { id: 'c-cl-compact', effort: 'high' }, question: 'High HARD_BAND', context: ctx },
    acpOpts,
  ));
  await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: '' }],
    { id: 't8c', lastTurnId: 't8b', chat: { id: 'c-cl-compact', effort: 'high' }, proactive: { kind: 'zone', zone: 'Westfall' }, context: ctx },
    acpOpts,
  ));
  const claudeHandoffs = readJsonl(logFile).filter((e) => e.cmd === 'prompt' && e.isHandoff);
  assert.equal(claudeHandoffs.length, 2);
  assert.equal(claudeHandoffs[0].effort, 'high');
  assert.equal(claudeHandoffs[1].effort, 'default');
  const claudeCompactRecs = fs.readdirSync(path.join(dir, 'usage'))
    .flatMap((f) => readJsonl(path.join(dir, 'usage', f)))
    .filter((l) => l.kind === 'compaction');
  assert.deepEqual(claudeCompactRecs.map((r) => r.provider.effort), ['high', 'medium']);

  // 6. Legacy `claude -p` fallback: passes explicit level, omits --effort for default/lacking/tip, ignores saved cfg.claudeCode.effort="low".
  const fallbackOpts = { findClaudeAcp: () => null, modelCatalog: cat, cwd: dir };
  const fbDefault = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'Default CLI' }],
    { id: 'fb1', chat: { id: 'c-fb' }, question: 'Default CLI', context: ctx },
    fallbackOpts,
  ));
  assert.equal(fbDefault.telemetry.effort, 'medium');

  const fbHigh = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'High CLI' }],
    { id: 'fb2', chat: { id: 'c-fb', effort: 'high' }, question: 'High CLI', context: ctx },
    fallbackOpts,
  ));
  assert.equal(fbHigh.telemetry.effort, 'high');

  const fbLacking = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: 'Xhigh CLI' }],
    { id: 'fb3', chat: { id: 'c-fb', effort: 'xhigh' }, question: 'Xhigh CLI', context: ctx },
    fallbackOpts,
  ));
  assert.equal(fbLacking.telemetry.effort, 'medium');

  const fbTip = await runInLang('en', () => askClaudeCode(
    engine, makeCfg('sonnet'), 'You are Fizzi.', [{ role: 'user', content: '' }],
    { id: 'fb4', chat: { id: 'c-fb', effort: 'high' }, proactive: { kind: 'level', level: 21 }, context: ctx },
    fallbackOpts,
  ));
  assert.equal(fbTip.telemetry.effort, 'medium');

  const cliCalls = readJsonl(legacyLog);
  assert.equal(cliCalls[0].args.includes('--effort'), false, 'default omits --effort');
  assert.deepEqual(cliCalls[1].args.slice(cliCalls[1].args.indexOf('--effort'), cliCalls[1].args.indexOf('--effort') + 2), ['--effort', 'high']);
  assert.equal(cliCalls[2].args.includes('--effort'), false, 'unsupported level omits --effort');
  assert.equal(cliCalls[3].args.includes('--effort'), false, 'tip ignores req.chat.effort and omits --effort');
});

test('Test AI runs at the model default (ignoring saved efforts without deleting them) and records real effort in the Token Usage Ledger', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-eff-testai-'));
  const prevDataDir = env.dataDir;
  env.dataDir = path.join(dir, 'data');
  fs.mkdirSync(env.dataDir, { recursive: true });
  resetAntigravityAuthCache();

  const script = path.join(dir, 'fake-agy.mjs');
  fs.writeFileSync(script, FAKE_AGY_CARRYOVER);
  const bin = isWin ? path.join(dir, 'agy.cmd') : path.join(dir, 'agy');
  if (isWin) fs.writeFileSync(bin, '@node "%~dp0fake-agy.mjs" %*\r\n');
  else fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const logFile = path.join(dir, 'testai-agy.jsonl');
  process.env.FAKE_EFF_AGY_LOG = logFile;

  const cat = catalogWith({
    antigravity: [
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
        id: 'gemini-4-carbon',
        label: 'Gemini Carbon',
        effortLevels: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'medium',
      },
    ],
  });
  await cat.refresh('antigravity', { contextOverride: {} });

  const cfgPath = path.join(env.dataDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    guideUrl: null,
    preset: 'antigravity',
    models: { antigravity: 'gemini-4-neon' },
    efforts: { antigravity: 'low', 'claude-code': 'high' },
    antigravity: { bin },
  }, null, 2));

  const ledger = createUsageLedger({ dir: path.join(dir, 'usage') });
  const controller = createController({
    usageLedger: ledger,
    catalog: cat,
    findWowDirs: () => [],
    cliAdapters: [],
  });

  t.after(async () => {
    controller.stop();
    await closeProviderSessions();
    resetAntigravityAuthCache();
    env.dataDir = prevDataDir;
    delete process.env.FAKE_EFF_AGY_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await controller.testAI();

  const prompts = readJsonl(logFile).filter((c) => c.cmd === 'prompt');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].model, 'gemini-4-neon');
  assert.equal(prompts[0].effort, 'high', 'Test AI uses the model default from catalog (high for Neon), not saved low');

  // Saved efforts in config.json are NOT deleted.
  const saved = readUserConfig(cfgPath);
  assert.deepEqual(saved.efforts, { antigravity: 'low', 'claude-code': 'high' });

  // Token Usage Ledger recorded kind: 'test' with the real effort ('high').
  const ledgerLines = fs.readdirSync(path.join(dir, 'usage'))
    .flatMap((f) => readJsonl(path.join(dir, 'usage', f)));
  assert.equal(ledgerLines.length, 1);
  assert.equal(ledgerLines[0].kind, 'test');
  assert.equal(ledgerLines[0].provider.effort, 'high');
});

test('Token Usage Ledger never leaks ignored cfg.efforts for Claude or Antigravity (including no-effort models and early errors)', () => {
  const agyCfg = { provider: 'antigravity', preset: 'antigravity', antigravity: { model: 'gemini-pro-orchestrator-neon', effort: 'low' } };
  const ccCfg = { provider: 'claude-code', preset: 'claude-code', claudeCode: { model: 'claude-haiku-4-5-20251001', effort: 'low' } };

  // No-effort model reports telemetry.effort = null -> ledger must record null, NOT cfg's 'low'.
  const orchRec = buildInvocationRecord(
    { kind: 'manual', cfg: agyCfg, turnId: 'q1' },
    { result: { text: 'ok', resolvedModel: 'gemini-pro-orchestrator-neon', telemetry: { effort: null } } },
    { nowMs: 1000 },
  );
  assert.equal(orchRec.provider.effort, null);

  // Early failure before telemetry attaches -> must NOT fall back to ignored cfg.claudeCode.effort ('low').
  const errRec = buildInvocationRecord(
    { kind: 'manual', cfg: ccCfg, turnId: 'q2' },
    { error: new Error('spawn failed') },
    { nowMs: 1000 },
  );
  assert.equal(errRec.provider.effort, null);

  // Explicit null in report overrides a non-null fallback provider.effort (e.g. compaction on a no-effort model).
  const compactNull = buildInvocationRecord(
    { kind: 'compaction', provider: { id: 'antigravity', preset: 'antigravity', requestedModel: 'm', effort: 'medium' } },
    { result: { text: 'sum', model: 'm', effort: null, isNewSession: false, reusedSession: true, resumedSession: false, turnCount: 2 } },
    { nowMs: 1000 },
  );
  assert.equal(compactNull.provider.effort, null);
});

test('Codex and API-key providers (Anthropic, OpenAI, Gemini API, Grok, Ollama) remain unchanged and ignore req.chat.effort', async (t) => {
  const realFetch = globalThis.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-eff-legacy-'));
  t.after(() => {
    globalThis.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. OpenAI-compatible API presets (chatgpt, gemini, grok keep reasoning_effort from cfg.efforts; ollama sends none).
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      model: 'test-model',
      choices: [{ message: { content: 'API reply.' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200 });
  };

  for (const [preset, savedEffort] of [['chatgpt', 'high'], ['gemini', 'medium'], ['grok', 'low'], ['ollama', null]]) {
    const cfg = applyPreset({
      ...loadConfig(path.join(dir, 'none.json')),
      preset,
      keys: { [preset]: 'sk-test' },
      ...(savedEffort ? { efforts: { [preset]: savedEffort } } : {}),
      timeoutMs: 5000,
    });
    const res = await ask(cfg, 'sys', [{ role: 'user', content: 'hi' }], { chat: { id: 'c1', effort: 'xhigh' } });
    const sent = bodies.at(-1).body;
    if (savedEffort) {
      assert.equal(sent.reasoning_effort, savedEffort, `${preset} keeps saved reasoning_effort`);
      assert.equal(res.telemetry.effort, savedEffort);
    } else {
      assert.equal('reasoning_effort' in sent, false, 'ollama sends no reasoning_effort');
      assert.equal(res.telemetry.effort, null);
    }
  }

  // 2. Anthropic API preset ('claude') keeps output_config.effort from cfg.efforts.
  const antBodies = [];
  globalThis.fetch = async (url, init) => {
    antBodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Anthropic reply.' }],
      usage: { input_tokens: 10, output_tokens: 5 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const antCfg = applyPreset({
    ...loadConfig(path.join(dir, 'none.json')),
    preset: 'claude',
    keys: { claude: 'sk-ant-test' },
    models: { claude: 'claude-sonnet-5-5' },
    efforts: { claude: 'medium' },
    timeoutMs: 5000,
  });
  antCfg.anthropic.fallbacks = false;
  const antRes = await ask(antCfg, 'sys', [{ role: 'user', content: 'hi' }], { chat: { id: 'c1', effort: 'max' } });
  assert.deepEqual(antBodies[0].output_config, { effort: 'medium' });
  assert.equal(antRes.telemetry.effort, 'medium');

  // 3. Codex CLI keeps model_reasoning_effort from cfg.efforts and ignores req.chat.effort.
  const codexLog = path.join(dir, 'codex-args.json');
  const codexScript = path.join(dir, 'fake-codex.mjs');
  fs.writeFileSync(codexScript, `
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'login' && args[1] === 'status') {
      console.log('Logged in using ChatGPT');
      process.exit(0);
    }
    fs.writeFileSync(${JSON.stringify(codexLog)}, JSON.stringify(args));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex reply.' } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));
  `);
  const codexBin = isWin ? path.join(dir, 'codex.cmd') : path.join(dir, 'codex');
  if (isWin) fs.writeFileSync(codexBin, '@node "%~dp0fake-codex.mjs" %*\r\n');
  else fs.writeFileSync(codexBin, `#!/bin/sh\nexec "${process.execPath}" "${codexScript}" "$@"\n`, { mode: 0o755 });

  const codexCfg = applyPreset({
    ...loadConfig(path.join(dir, 'none.json')),
    preset: 'codex',
    efforts: { codex: 'high' },
    webSearch: false,
    timeoutMs: 5000,
  });
  codexCfg.codex = { ...codexCfg.codex, bin: codexBin };
  const codexRes = await ask(codexCfg, 'sys', [{ role: 'user', content: 'hi' }], { chat: { id: 'c1', effort: 'low' } });
  const codexArgsSeen = JSON.parse(fs.readFileSync(codexLog, 'utf8'));
  assert.ok(codexArgsSeen.includes("model_reasoning_effort='high'"), 'codex keeps saved model_reasoning_effort');
  assert.equal(codexRes.telemetry.effort, 'high');
});
