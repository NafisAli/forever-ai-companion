// Tests for issue #79 / ADR-0019: 100% local, prose-free Token Usage Ledger,
// provider & tool telemetry instrumentation (non-double-counted MCP vs ACP),
// cross-month local-timezone bucketing, HTTP endpoints, and Dashboard UI panel.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { applyPreset, env, loadConfig } from '../src/config.js';
import { getBuildGitSha } from '../src/identity.js';
import {
  createUsageLedger,
  extractExtendedUsage,
  normalizeUsageRecord,
  utcMonthFile,
} from '../src/usage/index.js';
import { createAcpEngine } from '../src/acp/engine.js';
import { runHybridAcpTurn } from '../src/acp/turn.js';
import { askAntigravity } from '../src/acp/antigravity.js';
import { askClaudeCode, claudeCodeLegacy } from '../src/acp/claude.js';
import {
  HANDOFF_SUMMARY_PROMPT,
  createCompactionCoordinator,
} from '../src/context/compactor.js';
import { createForeverAlmanac } from '../src/context/almanac.js';
import { createCompanionMemory } from '../src/context/memory.js';
import { createWowMcpServer } from '../src/context/wow-mcp.js';
import { openaiCompatible } from '../src/providers/legacy/openai.js';
import { anthropic } from '../src/providers/legacy/anthropic.js';
import { ask } from '../src/providers/index.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { createController } from '../src/app/controller.js';
import { createServer } from '../src/app/server.js';
import { runInLang } from '../src/i18n.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = (prefix = 'faic-usage-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const FAKE_ACP_USAGE_SERVER = `
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seq = 0;
let overflowed = false;
let handoffCount = 0;
let activeId = null;
let activePromptId = null;
const pendingReplies = new Map();

function handlePrompt(id, params) {
  const sid = params.sessionId;
  activeId = sid;
  const text = (params.prompt || []).map((p) => p.text || '').join('');
  const mode = fs.existsSync('mode.txt') ? fs.readFileSync('mode.txt', 'utf8').trim() : 'normal';

  if (text === ${JSON.stringify(HANDOFF_SUMMARY_PROMPT)}) {
    handoffCount += 1;
    if (mode === 'overflow_rescue' && handoffCount === 1) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'prompt is too long: maximum context length exceeded' } });
      return;
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Continuing quest goal in Westfall.' } } } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 400, cachedReadTokens: 300, outputTokens: 45, totalTokens: 745 } } });
    return;
  }
  if (text === '/compact') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacted.' } } } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 500, cachedReadTokens: 400, outputTokens: 20, totalTokens: 920 } } });
    return;
  }

  if (mode === 'overflow_rescue' && !overflowed) {
    overflowed = true;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 195000, size: 200000, usage: { inputTokens: 2000, cachedReadTokens: 1500, outputTokens: 10, totalTokens: 3510 } } } });
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'maximum context length exceeded' } });
    return;
  }

  if (mode === 'cancel_partial') {
    activePromptId = id;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 5000, size: 100000, cost: { amount: 0.002, currency: 'USD' }, usage: { inputTokens: 800, cachedReadTokens: 200, outputTokens: 12, totalTokens: 1012 } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial...' } } } });
    return;
  }

  if (mode === 'timeout_partial') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 3000, size: 100000, usage: { inputTokens: 600, cachedReadTokens: 100, outputTokens: 5, totalTokens: 705 } } } });
    return;
  }

  if (mode === 'error_partial') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 4200, size: 100000, usage: { inputTokens: 700, cachedReadTokens: 300, outputTokens: 8, totalTokens: 1008 } } } });
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'backend exploded' } });
    return;
  }

  if (mode === 'tools') {
    // 1. Call WoW MCP get_storage over ACP mcp/message AND emit ACP tool_call update for the same call.
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-mcp-1', kind: 'other', name: 'mcp__forever_ai_companion_wow__get_storage', title: 'forever_ai_companion_wow:get_storage', rawInput: { query: 'secret-item-arg' } } } });
    pendingReplies.set(901, () => {
      // 2. Call web search tool.
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-web-1', kind: 'search', name: 'search_web', title: 'Web search: private query prose', rawInput: { query: 'private query prose' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 12000, size: 100000, cost: { amount: 0.005, currency: 'USD' } } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checked bags and web.' } } } });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 1000, cachedReadTokens: 800, cachedWriteTokens: 50, outputTokens: 120, thoughtTokens: 30, totalTokens: 1970 } } });
    });
    send({ jsonrpc: '2.0', id: 901, method: 'mcp/message', params: { sessionId: sid, serverId: 'forever_ai_companion_wow', method: 'tools/call', params: { name: 'get_storage', arguments: { scope: 'bags', query: 'secret-item-arg' } } } });
    return;
  }

  if (mode === 'proactive_denial') {
    pendingReplies.set(902, () => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Tip answer.' } } } });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 200, cachedReadTokens: 100, outputTokens: 40, totalTokens: 340 } } });
    });
    send({ jsonrpc: '2.0', id: 902, method: 'mcp/message', params: { sessionId: sid, serverId: 'forever_ai_companion_wow', method: 'tools/call', params: { name: 'save_memory', arguments: { scope: 'account', category: 'preference', text: 'MUST-NEVER-HIT-LEDGER' } } } });
    return;
  }

  const used = mode === 'soft_compact' ? 65000 : 12000;
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used, size: 100000 } } });
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ok answer.' } } } });
  send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 500, cachedReadTokens: 400, outputTokens: 50, totalTokens: 950 } } });
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && pendingReplies.has(msg.id)) {
    const fn = pendingReplies.get(msg.id);
    pendingReplies.delete(msg.id);
    fn(msg);
    return;
  }
  const mkOpts = (model = 'claude-sonnet-5-5', effort = 'default') => [
    { configId: 'model', category: 'model', currentValue: model, options: [{ value: model, name: model }] },
    { configId: 'effort', category: 'thought_level', currentValue: effort, options: [{ value: 'default', name: 'Default' }, { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  ];
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 2, info: { name: 'fake', version: '1.0' }, capabilities: { session: { mcp: { acp: true, http: true }, systemPrompt: { mode: { override: true } }, compaction: {} } } } });
  } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-' + (++seq), configOptions: mkOpts() } });
  } else if (msg.method === 'session/set_config_option') {
    const model = msg.params.configId === 'model' ? msg.params.value : 'claude-sonnet-5-5';
    const effort = msg.params.configId === 'effort' ? msg.params.value : 'low';
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: mkOpts(model, effort) } });
  } else if (msg.method === 'session/prompt') {
    handlePrompt(msg.id, msg.params);
  } else if (msg.method === 'session/cancel') {
    if (activePromptId !== null) {
      const rid = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id: rid, result: { stopReason: 'cancelled' } });
    }
  }
});
`;

test('normalizeUsageRecord supports v1 and v2+, ignores unknown fields, normalizes missing fields to null, and is idempotent', () => {
  assert.equal(normalizeUsageRecord(null), null);
  assert.equal(normalizeUsageRecord({ schemaVersion: 1 }), null);
  assert.equal(normalizeUsageRecord({ ts: 'not-a-date' }), null);

  // Written by ACP turns before #88; no longer produced, still readable.
  const old = normalizeUsageRecord({ schemaVersion: 1, id: 'u_old', ts: '2026-12-21T09:15:00.123Z', kind: 'manual', outcome: 'ok', context: { mode: 'legacy' } });
  assert.equal(old.context.mode, 'legacy');

  const v2 = normalizeUsageRecord({
    schemaVersion: 2,
    id: 'u_future_1',
    ts: '2026-12-21T09:15:00.123Z',
    kind: 'manual',
    outcome: 'ok',
    attempt: 2,
    turnId: 'req_42',
    chatId: 'chat_7',
    sessionId: 'sess_9',
    charKey: 'Thrall-Forever',
    futureTopLevelField: { nested: 'ignored' },
    provider: { id: 'antigravity', requestedModel: 'gemini-4-hydrogen', resolvedModel: 'gemini-4-hydrogen-low', unknownProviderProp: 123 },
    usage: { input: 1000, cached: 800, output: 120 },
    rawUsage: { inputTokens: 150, cachedReadTokens: 800, cachedWriteTokens: 50, thoughtTokens: 30, outputTokens: 120, totalTokens: 1120 },
    contextUsage: { used: 1000, size: 100000, cost: { amount: 0.01, currency: 'USD' } },
    timing: { durationMs: 1234 },
  });
  assert.equal(v2.schemaVersion, 2);
  assert.equal('futureTopLevelField' in v2, false);
  assert.equal('unknownProviderProp' in v2.provider, false);
  assert.equal(v2.errCode, null);
  assert.equal(v2.proactiveKind, null);
  assert.equal(v2.session, null);
  assert.equal(v2.context, null);
  assert.equal(v2.tools, null);
  assert.deepEqual(v2.usage, { input: 1000, cached: 800, cacheWrite: 50, output: 120, thought: 30, total: 1120 });
  assert.deepEqual(normalizeUsageRecord(v2), v2, 'normalization must be idempotent');

  // Extended token extraction across provider raw shapes.
  assert.deepEqual(
    extractExtendedUsage(
      { input: 248, cached: 220, output: 25 },
      [
        { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 10 },
        { input_tokens: 3, cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 15 },
      ],
    ),
    { input: 248, cached: 220, cacheWrite: 20, output: 25, thought: null, total: 273 },
  );
  assert.deepEqual(
    extractExtendedUsage(
      null,
      { prompt_tokens: 100, completion_tokens: 40, total_tokens: 160, prompt_tokens_details: { cached_tokens: 25 }, completion_tokens_details: { reasoning_tokens: 15 } },
    ),
    { input: 100, cached: 25, cacheWrite: null, output: 60, thought: 15, total: 160 },
  );
  assert.deepEqual(
    extractExtendedUsage(
      null,
      { modelUsage: { 'claude-sonnet-5-5': { inputTokens: 10, cacheReadInputTokens: 900, cacheCreationInputTokens: 90, outputTokens: 50 } } },
    ),
    { input: 1000, cached: 900, cacheWrite: 90, output: 50, thought: null, total: 1050 },
  );
  assert.deepEqual(
    extractExtendedUsage(null, { input_tokens: 300, cached_input_tokens: 200, output_tokens: 25 }),
    { input: 300, cached: 200, cacheWrite: null, output: 25, thought: null, total: 325 },
  );
});

test('strict prose-free invariant: forbidden text and secrets never reach disk while allowed telemetry survives', (t) => {
  const dir = tmp('faic-usage-prose-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = createUsageLedger({ dir, now: () => new Date('2026-12-21T10:00:00.000Z') });

  const forbidden = [
    'WHERE_IS_MANKRIKS_WIFE_QUESTION',
    'SECRET_AI_REPLY_BODY',
    'sk-ant-api03-SUPERSECRETKEY123456',
    'AIzaSySecretGoogleKey987654321',
    'PLAYER_COMPANION_MEMORY_NOTE',
    'RAW_TOOL_ARGUMENT_VALUE',
    'RAW_TOOL_RESULT_PAYLOAD',
  ];

  ledger.record({
    ts: '2026-12-21T10:00:00.000Z',
    kind: 'manual',
    outcome: 'ok',
    turnId: 'req_99',
    chatId: 'chat_12',
    sessionId: 'sess_abc',
    charKey: 'Sharp-Forever',
    question: forbidden[0],
    reply: forbidden[1],
    memory: forbidden[4],
    provider: { id: 'anthropic', preset: 'claude', requestedModel: 'claude-sonnet-5-5', resolvedModel: 'claude-sonnet-5-5' },
    usage: { input: 500, cached: 300, output: 80 },
    rawUsage: {
      input_tokens: 200,
      cache_read_input_tokens: 300,
      output_tokens: 80,
      text: forbidden[1],
      apiKey: forbidden[2],
      note: forbidden[4],
      arguments: forbidden[5],
      toolResult: forbidden[6],
      leakedProse: 'this has spaces and must be dropped',
      leakedKey: forbidden[3],
    },
    context: {
      mode: 'delta',
      sentSections: ['character', 'position', forbidden[2], 'bad section with spaces'],
      changedSections: ['position'],
      anchoredPrefixChars: 12000,
      userPayloadChars: 420,
      almanacTopics: { titles: ['Wailing Caverns', forbidden[2]], chars: 1800, suppressed: false },
      memoryIncluded: true,
      historyTurns: 0,
    },
    tools: {
      totalCalls: 1,
      byName: { get_storage: 1, [forbidden[5]]: 2 },
      webSearchCalls: 0,
      denialCount: 0,
      rawInput: { q: forbidden[5] },
      result: forbidden[6],
    },
    extras: {
      compactionStage: 'handoff',
      prompt: forbidden[0],
      secretBlob: forbidden[2],
      prose: 'drop me please',
      okFlag: true,
      numericVal: 3,
    },
  });

  const file = path.join(dir, '2026-12.jsonl');
  const rawText = fs.readFileSync(file, 'utf8');
  for (const s of forbidden) {
    assert.equal(rawText.includes(s), false, `forbidden string leaked into JSONL: ${s}`);
  }
  assert.equal(rawText.includes('has spaces'), false, 'rawUsage prose must be stripped');
  assert.equal(rawText.includes('drop me please'), false, 'extras prose must be stripped');

  const stored = JSON.parse(rawText.trim());
  assert.equal(stored.turnId, 'req_99');
  assert.equal(stored.chatId, 'chat_12');
  assert.equal(stored.sessionId, 'sess_abc');
  assert.equal(stored.charKey, 'Sharp-Forever');
  assert.deepEqual(stored.context.sentSections, ['character', 'position']);
  assert.deepEqual(stored.context.almanacTopics.titles, ['Wailing Caverns']);
  assert.deepEqual(stored.tools.byName, { get_storage: 1 });
  assert.deepEqual(stored.extras, { compactionStage: 'handoff', okFlag: true, numericVal: 3 });
  assert.deepEqual(stored.rawUsage, { input_tokens: 200, cache_read_input_tokens: 300, output_tokens: 80 });
});

test('CRLF, blank lines, malformed/truncated lines, mtime/size cache invalidation, and clear()', (t) => {
  const dir = tmp('faic-usage-io-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = new Date('2026-12-15T12:00:00.000Z');
  const ledger = createUsageLedger({ dir, now: () => now });

  const file = path.join(dir, '2026-12.jsonl');
  const good1 = JSON.stringify({ schemaVersion: 1, id: 'u1', ts: '2026-12-15T10:00:00.000Z', kind: 'manual', outcome: 'ok', provider: { id: 'openai', resolvedModel: 'gpt-5-mini' }, usage: { input: 100, cached: 50, output: 20 }, timing: { durationMs: 500 } });
  const good2 = JSON.stringify({ schemaVersion: 1, id: 'u2', ts: '2026-12-15T11:00:00.000Z', kind: 'proactive', outcome: 'error', provider: { id: 'openai', resolvedModel: 'gpt-5-mini' }, usage: { input: 50, cached: 0, output: 10 }, timing: { durationMs: 300 } });
  // Mix CRLF, empty lines, invalid JSON, structurally invalid JSON, and truncated tail line.
  fs.writeFileSync(file, `${good1}\r\n\r\n{bad json\r\n{"no":"ts"}\r\n${good2}\r\n{"schemaVersion":1,"ts":"2026-12-15T11:30`, 'utf8');

  const q1 = ledger.query({ range: 'today', kind: 'all', now });
  assert.equal(q1.kpis.turns, 2);
  assert.equal(q1.kpis.ok, 1);
  assert.equal(q1.kpis.errors, 1);
  assert.equal(q1.kpis.input, 150);
  assert.equal(q1.kpis.cached, 50);
  assert.equal(q1.kpis.output, 30);
  assert.equal(q1.kpis.total, 180);
  assert.equal(q1.kpis.avgDurationMs, 400);
  assert.equal(q1.skippedLines, 3, 'blank lines ignored; malformed, missing-ts, and truncated tail counted');

  // External append updates size/mtime and invalidates cache.
  const good3 = JSON.stringify({ schemaVersion: 1, id: 'u3', ts: '2026-12-15T11:45:00.000Z', kind: 'manual', outcome: 'ok', provider: { id: 'openai', resolvedModel: 'gpt-5-mini' }, usage: { input: 200, cached: 150, output: 40 }, timing: { durationMs: 700 } });
  fs.appendFileSync(file, `\r\n${good3}\r\n`, 'utf8');
  const q2 = ledger.query({ range: 'today', kind: 'all', now });
  assert.equal(q2.kpis.turns, 3);
  assert.equal(q2.kpis.total, 420);
  assert.ok(q2.rev > q1.rev, 'rev bumps on cache invalidation');

  const revBeforeClear = q2.rev;
  const cleared = ledger.clear();
  assert.equal(cleared.cleared, 1);
  assert.ok(cleared.rev > revBeforeClear);
  assert.equal(fs.existsSync(file), false);
  assert.equal(ledger.query({ range: 'all', now }).kpis.turns, 0);
  assert.equal(ledger.summary(now).totalRecords, 0);
});

test('UTC month rollover and cross-month local-timezone bucketing + providerCost + byProviderModel sorting', (t) => {
  const dir = tmp('faic-usage-tz-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = createUsageLedger({ dir });

  // Build timestamps strictly in local time crossing a month boundary (e.g. Nov 30 -> Dec 1)
  // so this test proves adjacent UTC monthly files are read regardless of host timezone.
  const localNov30Late = new Date(2026, 10, 30, 23, 30, 0, 0);
  const localDec1Early = new Date(2026, 11, 1, 0, 30, 0, 0);
  const localDec1Noon = new Date(2026, 11, 1, 12, 15, 0, 0);
  const localOct15 = new Date(2026, 9, 15, 10, 0, 0, 0);

  ledger.record({ ts: localNov30Late.toISOString(), kind: 'manual', outcome: 'ok', provider: { id: 'antigravity', resolvedModel: 'gemini-4-hydrogen' }, usage: { input: 1000, cached: 500, output: 100 }, contextUsage: { used: 20000, size: 100000, cost: { amount: 0.0025, currency: 'USD' } }, timing: { durationMs: 1000 } });
  ledger.record({ ts: localDec1Early.toISOString(), kind: 'manual', outcome: 'ok', provider: { id: 'claude-code', resolvedModel: 'claude-sonnet-5-5' }, usage: { input: 2000, cached: 1500, output: 200 }, contextUsage: { used: 40000, size: 100000, cost: { amount: 0.0075, currency: 'USD' } }, timing: { durationMs: 2000 } });
  ledger.record({ ts: localDec1Noon.toISOString(), kind: 'proactive', outcome: 'ok', provider: { id: 'claude-code', resolvedModel: 'claude-sonnet-5-5' }, usage: { input: 500, cached: 400, output: 50 }, contextUsage: { used: 10000, size: 100000 }, timing: { durationMs: 500 } });
  ledger.record({ ts: localOct15.toISOString(), kind: 'compaction', outcome: 'ok', provider: { id: 'antigravity', resolvedModel: 'gemini-4-hydrogen' }, usage: { input: 300, cached: 0, output: 30 } });

  assert.ok(fs.existsSync(path.join(dir, utcMonthFile(localDec1Early))));
  assert.ok(fs.existsSync(path.join(dir, utcMonthFile(localOct15))));

  const today = ledger.query({ range: 'today', kind: 'all', now: localDec1Noon });
  assert.equal(today.kpis.turns, 2, 'must include only Dec 1 local day, not Nov 30 23:30 local');
  assert.equal(today.kpis.total, 2750);
  assert.equal(today.kpis.avgContextPct, 25);
  assert.equal(today.kpis.peakContextPct, 40);
  assert.deepEqual(today.kpis.providerCost, { count: 1, byCurrency: { USD: 0.0075 } });
  assert.equal(today.trend.length, 24);
  assert.equal(today.trend[0].turns, 1);
  assert.equal(today.trend[12].turns, 1);

  const week = ledger.query({ range: '7d', kind: 'all', now: localDec1Noon });
  assert.equal(week.kpis.turns, 3, '7d spans Nov 30 -> Dec 1 across UTC months');
  assert.deepEqual(week.kpis.providerCost, { count: 2, byCurrency: { USD: 0.01 } });
  assert.equal(week.byProviderModel[0].provider, 'claude-code', 'sorted by total tokens desc');
  assert.equal(week.byProviderModel[1].provider, 'antigravity');
  assert.equal(week.trend.length, 7);

  const onlyTips = ledger.query({ range: '7d', kind: 'proactive', now: localDec1Noon });
  assert.equal(onlyTips.kpis.turns, 1);
  assert.equal(onlyTips.kpis.total, 550);

  const all = ledger.query({ range: 'all', kind: 'all', now: localDec1Noon });
  assert.equal(all.kpis.turns, 4);
  assert.equal(all.trend.length, 48, 'span <= 60 days uses daily buckets');

  const summary = ledger.summary(localDec1Noon);
  assert.equal(summary.todayTurns, 2);
  assert.equal(summary.todayTokens, 2750);
  assert.equal(summary.todayCachePct, 76);
  assert.equal(summary.totalRecords, 4);
});

test('NODE_TEST_CONTEXT guard blocks default ledger writes while explicit dir writes', (t) => {
  const prevDir = env.dataDir;
  const fakeData = tmp('faic-usage-guard-');
  t.after(() => {
    env.dataDir = prevDir;
    fs.rmSync(fakeData, { recursive: true, force: true });
  });
  env.dataDir = fakeData;
  assert.ok(process.env.NODE_TEST_CONTEXT, 'running under node --test');

  const defaultLedger = createUsageLedger();
  const wrote = defaultLedger.record({ kind: 'manual', outcome: 'ok', provider: { id: 'openai' }, usage: { input: 10, cached: 0, output: 5 } });
  assert.equal(wrote, null);
  assert.equal(fs.existsSync(path.join(fakeData, 'usage')), false, 'default ledger must not touch env.dataDir under node --test');
  assert.equal(defaultLedger.summary().totalRecords, 0);
  assert.equal(defaultLedger.query({ range: 'all' }).kpis.turns, 0);
  assert.equal(defaultLedger.clear().cleared, 0);

  const injectedDir = path.join(fakeData, 'explicit');
  const explicitLedger = createUsageLedger({ dir: injectedDir });
  assert.ok(explicitLedger.record({ kind: 'manual', outcome: 'ok', provider: { id: 'openai' }, usage: { input: 10, cached: 0, output: 5 } }));
  assert.equal(explicitLedger.summary().totalRecords, 1);
});

test('getBuildGitSha honors embedded global, explicit null, and dev fallback; bundle.js embeds it', () => {
  const hadProp = Object.hasOwn(globalThis, '__FAIC_GIT_SHA__');
  const prev = globalThis.__FAIC_GIT_SHA__;
  try {
    globalThis.__FAIC_GIT_SHA__ = 'abc1234';
    assert.equal(getBuildGitSha(), 'abc1234');
    globalThis.__FAIC_GIT_SHA__ = null;
    assert.equal(getBuildGitSha(), null);
    delete globalThis.__FAIC_GIT_SHA__;
    const sha = getBuildGitSha();
    assert.ok(typeof sha === 'string' && sha.length >= 4, 'dev fallback resolves git short SHA');
  } finally {
    if (hadProp) globalThis.__FAIC_GIT_SHA__ = prev;
    else delete globalThis.__FAIC_GIT_SHA__;
  }
  const bundleSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'bundle.js'), 'utf8');
  assert.match(bundleSrc, /globalThis\.__FAIC_GIT_SHA__/);
  const ctrlSrc = fs.readFileSync(path.join(ROOT, 'src', 'app', 'controller.js'), 'utf8');
  assert.match(ctrlSrc, /VERSION = '([\d.]+)'/, 'build.js VERSION regex must remain intact');
});

test('legacy providers keep strict res.usage shape while exposing rawUsage and resolvedModel', async (t) => {
  const realFetch = globalThis.fetch;
  const dir = tmp('faic-usage-legacy-');
  t.after(() => {
    globalThis.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. OpenAI-compatible
  globalThis.fetch = async () => new Response(JSON.stringify({
    model: 'gpt-5-mini-2026',
    choices: [{ message: { content: 'Head to Deadmines.' } }],
    usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 60 } },
  }), { status: 200 });
  const oaiCfg = applyPreset({ ...loadConfig('no-cfg.json'), preset: 'chatgpt', keys: { chatgpt: 'sk-test' }, timeoutMs: 5000 });
  const oaiRes = await openaiCompatible(oaiCfg, 'sys', [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(oaiRes.usage, { input: 120, cached: 60, output: 30 });
  assert.equal(oaiRes.resolvedModel, 'gpt-5-mini-2026');
  assert.equal(oaiRes.rawUsage.prompt_tokens_details.cached_tokens, 60);

  // 2. Anthropic (pause_turn array + refusal telemetry)
  let step = 0;
  globalThis.fetch = async () => {
    step += 1;
    const body = step === 1
      ? { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'pause_turn', content: [], usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 5 } }
      : { id: 'm2', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 4, cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 12 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const antCfg = { ...loadConfig('no-cfg.json'), provider: 'anthropic', webSearch: true, timeoutMs: 5000, anthropic: { model: 'claude-sonnet-5-5', effort: 'low', maxTokens: 500, apiKey: 'sk-ant-test', fallbacks: false } };
  const antRes = await anthropic(antCfg, 'sys', [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(antRes.usage, { input: 254, cached: 220, output: 17 });
  assert.equal(Array.isArray(antRes.rawUsage), true);
  assert.equal(antRes.rawUsage.length, 2);
  assert.equal(antRes.resolvedModel, 'claude-sonnet-5-5');

  globalThis.fetch = async () => new Response(JSON.stringify({ id: 'm3', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'refusal', content: [], usage: { input_tokens: 15, output_tokens: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    runInLang('en', () => anthropic(antCfg, 'sys', [{ role: 'user', content: 'no' }])),
    (e) => {
      assert.deepEqual(e.usageTelemetry?.usage, { input: 15, cached: 0, output: 0 });
      assert.equal(e.usageTelemetry?.resolvedModel, 'claude-sonnet-5-5');
      return true;
    },
  );

  // 3. Legacy claude -p
  const fakeClaudeScript = path.join(dir, 'fake-claude.mjs');
  fs.writeFileSync(fakeClaudeScript, `
    const isErr = process.env.FAKE_CLAUDE_ERR === '1';
    console.log(JSON.stringify({
      is_error: isErr,
      result: isErr ? 'rate limited' : 'Legacy answer.',
      modelUsage: { 'claude-sonnet-5-5': { inputTokens: 12, cacheReadInputTokens: 88, cacheCreationInputTokens: 10, outputTokens: 25 } },
    }));
  `);
  const fakeClaudeBin = process.platform === 'win32' ? path.join(dir, 'claude.cmd') : path.join(dir, 'claude');
  if (process.platform === 'win32') fs.writeFileSync(fakeClaudeBin, '@node "%~dp0fake-claude.mjs" %*\r\n');
  else fs.writeFileSync(fakeClaudeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeScript}" "$@"\n`, { mode: 0o755 });
  const ccCfg = { ...loadConfig('no-cfg.json'), provider: 'claude-code', timeoutMs: 5000, claudeCode: { bin: fakeClaudeBin, model: 'sonnet', effort: 'low', extraArgs: [] } };
  const ccRes = await runInLang('en', () => claudeCodeLegacy(ccCfg, 'sys', [{ role: 'user', content: 'hi' }], { canSearch: false, cwd: dir }));
  assert.deepEqual(ccRes.usage, { input: 110, cached: 88, output: 25 });
  assert.equal(ccRes.resolvedModel, 'claude-sonnet-5-5');
  assert.equal(ccRes.rawUsage.modelUsage['claude-sonnet-5-5'].cacheCreationInputTokens, 10);

  process.env.FAKE_CLAUDE_ERR = '1';
  try {
    await assert.rejects(
      runInLang('en', () => claudeCodeLegacy(ccCfg, 'sys', [{ role: 'user', content: 'hi' }], { canSearch: false, cwd: dir })),
      (e) => {
        assert.deepEqual(e.usageTelemetry?.usage, { input: 110, cached: 88, output: 25 });
        return true;
      },
    );
  } finally {
    delete process.env.FAKE_CLAUDE_ERR;
  }

  // 4. Legacy codex CLI
  const fakeCodexScript = path.join(dir, 'fake-codex.mjs');
  fs.writeFileSync(fakeCodexScript, `
    const args = process.argv.slice(2);
    if (args[0] === 'login' && args[1] === 'status') {
      console.log('Logged in using ChatGPT');
      process.exit(0);
    }
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex answer.' } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 210, cached_input_tokens: 150, output_tokens: 35 } }));
  `);
  const fakeCodexBin = process.platform === 'win32' ? path.join(dir, 'codex.cmd') : path.join(dir, 'codex');
  if (process.platform === 'win32') fs.writeFileSync(fakeCodexBin, '@node "%~dp0fake-codex.mjs" %*\r\n');
  else fs.writeFileSync(fakeCodexBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeCodexScript}" "$@"\n`, { mode: 0o755 });
  const codexCfg = { ...loadConfig('no-cfg.json'), provider: 'codex', timeoutMs: 5000, webSearch: false, codex: { bin: fakeCodexBin, model: 'gpt-6-luna', effort: 'low', extraArgs: [] } };
  const codexRes = await runInLang('en', () => ask(codexCfg, 'sys', [{ role: 'user', content: 'hi' }]));
  assert.deepEqual(codexRes.usage, { input: 210, cached: 150, output: 35 });
  assert.equal(codexRes.resolvedModel, 'gpt-6-luna');
  assert.deepEqual(codexRes.rawUsage, { input_tokens: 210, cached_input_tokens: 150, output_tokens: 35 });
});

test('ACP hybrid turn deduplicates MCP vs ACP tools, logs proactive denials, overflow retry, compaction, and partial errors', async (t) => {
  const dir = tmp('faic-usage-acp-');
  const script = path.join(dir, 'fake-acp.cjs');
  fs.writeFileSync(script, FAKE_ACP_USAGE_SERVER);
  const ledger = createUsageLedger({ dir: path.join(dir, 'usage') });
  const engine = createAcpEngine({ storeFile: null });
  const memory = createCompanionMemory({ filePath: path.join(dir, 'memory.json') });
  const almanac = createForeverAlmanac({ dir: path.join(dir, 'guide'), autoStart: false });
  const wowMcp = createWowMcpServer({ almanac, memory });
  const compactor = createCompactionCoordinator({ engine, memory, usageLedger: ledger, defaultBackgroundDelayMs: 10 });

  const setMode = (m) => fs.writeFileSync(path.join(dir, 'mode.txt'), m, 'utf8');
  t.after(async () => {
    compactor.cancelAll();
    await engine.close();
    await wowMcp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = { provider: 'claude-code', preset: 'claude-code', webSearch: true, timeoutMs: 5000 };
  const makeBaseOpts = ({ anchoredPrefix, sessionKey }) => ({
    provider: 'claude-code',
    sessionKey,
    anchoredPrefix,
    bin: process.execPath,
    args: [script],
    cwd: dir,
    shell: false,
    buildSessionParams: ({ mcpServers = [] } = {}) => ({ mcpServers }),
    model: 'claude-sonnet-5-5',
    effort: 'low',
    inputMode: 'exclusive',
    timeoutMs: 5000,
    inactivityTimeoutMs: 500,
  });

  const runTurn = (req, opts = {}) => runHybridAcpTurn({
    engine,
    compactor,
    wowMcp,
    almanac,
    memory,
    provider: 'claude-code',
    cfg,
    messages: [{ role: 'user', content: req.question }],
    req,
    opts: { usageLedger: ledger, ...opts },
    transport: 'acp',
    buildBaseEngineOpts: makeBaseOpts,
    formatAnswer: (res) => ({ text: res.text, model: res.model }),
  });

  // 1. Normal turn with WoW MCP get_storage + ACP search_web (must NOT double-count get_storage!).
  setMode('tools');
  const r1 = await runTurn({
    id: 'req-tools',
    chat: { id: 'c-tools' },
    question: 'Check my bags and the web.',
    context: { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 30 }, bags: { freeSlots: 5, totalSlots: 20 } },
    history: [{ q: 'Hi', a: 'Hello' }],
  });
  assert.deepEqual(r1.usage, { input: 1850, cached: 800, output: 120 }, 'res.usage stays strictly { input, cached, output }');
  assert.equal(r1.telemetry.tools.byName.get_storage, 1, 'MCP call counted exactly once');
  assert.equal(r1.telemetry.tools.webSearchCalls, 1);
  assert.equal(r1.telemetry.tools.totalCalls, 2);
  assert.equal(r1.telemetry.tools.denialCount, 0);
  assert.equal(r1.telemetry.context.historyTurns, 1);
  assert.equal(r1.telemetry.context.mode, 'baseline');

  // 2. Proactive tip with refused save_memory write.
  setMode('proactive_denial');
  const r2 = await runTurn({
    id: 'req-tip',
    chat: { id: 'c-tip' },
    proactive: { kind: 'level', level: 31 },
    question: 'Level up tip',
    context: { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 31 } },
  });
  assert.equal(r2.telemetry.tools.denialCount, 1);
  assert.equal(r2.telemetry.tools.totalCalls, 0);

  // 3. Overflow catch -> overflow_retry (attempt 1) -> inline compaction (/compact rescue + retry) -> attempt 2 ok.
  setMode('overflow_rescue');
  const r3 = await runTurn({
    id: 'req-ovf',
    chat: { id: 'c-ovf' },
    question: 'Big question',
    context: { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 31 } },
  });
  assert.equal(r3.telemetry.attempt, 2);
  assert.equal(r3.telemetry.session.compactionSource, 'compact_rescue');

  // 4. Soft-band background compaction emits kind: 'compaction' with background: true.
  setMode('soft_compact');
  let markSoftDone;
  const softDone = new Promise((resolve) => { markSoftDone = resolve; });
  const r4 = await runTurn({
    id: 'req-soft',
    chat: { id: 'c-soft' },
    question: 'Trigger soft band',
    context: { character: { name: 'Thrall', realm: 'Forever', class: 'Shaman', level: 31 } },
  }, { onCompactionSummary: () => markSoftDone() });
  assert.equal(typeof r4.afterDelivery, 'function');
  r4.afterDelivery();
  await softDone;

  // 5. Error, timeout, and cancel preserve partial usageTelemetry.
  setMode('error_partial');
  await assert.rejects(
    runTurn({ id: 'req-err', chat: { id: 'c-err' }, question: 'boom', context: { character: { name: 'Thrall' } } }),
    (e) => {
      assert.deepEqual(e.usageTelemetry?.usage, { input: 1000, cached: 300, output: 8 });
      assert.deepEqual(e.usageTelemetry?.contextUsage, { used: 4200, size: 100000 });
      return true;
    },
  );

  setMode('timeout_partial');
  await assert.rejects(
    runTurn({ id: 'req-to', chat: { id: 'c-to' }, question: 'slow', context: { character: { name: 'Thrall' } } }, { inactivityTimeoutMs: 120 }),
    (e) => {
      assert.equal(e.code, 'ACP_TIMEOUT');
      assert.deepEqual(e.usageTelemetry?.usage, { input: 700, cached: 100, output: 5 });
      return true;
    },
  );

  setMode('cancel_partial');
  let markCancelStreaming;
  const cancelStreaming = new Promise((resolve) => { markCancelStreaming = resolve; });
  const cancelPromise = runTurn({ id: 'req-can', chat: { id: 'c-can' }, question: 'stop', context: { character: { name: 'Thrall' } } }, {
    onUpdate: (ev) => { if (ev?.type === 'text_delta') markCancelStreaming(); },
  });
  await cancelStreaming;
  await engine.cancelActiveTurn({ provider: 'claude-code', sessionKey: 'c-can' });
  await assert.rejects(cancelPromise, (e) => {
    assert.equal(e.code, 'ACP_CANCELLED');
    assert.deepEqual(e.usageTelemetry?.usage, { input: 1000, cached: 200, output: 12 });
    return true;
  });

  // Check ledger lines emitted for overflow_retry + compaction stages + background compaction.
  const lines = fs.readdirSync(path.join(dir, 'usage'))
    .flatMap((f) => fs.readFileSync(path.join(dir, 'usage', f), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)));
  assert.ok(lines.some((l) => l.outcome === 'overflow_retry' && l.attempt === 1 && l.turnId === 'req-ovf'));
  const overflow = lines.find((l) => l.outcome === 'overflow_retry');
  assert.equal(overflow.kind, 'manual');
  assert.equal(overflow.errCode, 'context_overflow');
  assert.equal(overflow.chatId, 'c-ovf');
  assert.equal(overflow.charKey, 'Thrall-Forever');
  assert.equal(overflow.provider.id, 'claude-code');
  assert.equal(overflow.provider.requestedModel, 'claude-sonnet-5-5');
  assert.equal(overflow.provider.webSearchEnabled, true);
  assert.equal(overflow.context.mode, 'baseline');
  assert.equal(overflow.tools.totalCalls, 0);
  const compactions = lines.filter((l) => l.kind === 'compaction');
  assert.ok(compactions.every((l) => l.provider.webSearchEnabled === false && l.provider.requestedModel === 'claude-sonnet-5-5' && l.provider.effort === 'low'));
  const rescue = compactions.find((l) => l.extras.compactionStage === 'compact_rescue');
  assert.deepEqual([rescue.extras.compactionBand, rescue.extras.triggerReason, rescue.extras.background, rescue.turnId], ['overflow', 'overflow', false, 'req-ovf']);
  assert.ok(lines.some((l) => l.kind === 'compaction' && l.extras?.compactionStage === 'handoff' && l.outcome === 'error'));
  assert.ok(lines.some((l) => l.kind === 'compaction' && l.extras?.compactionStage === 'compact_rescue' && l.outcome === 'ok'));
  assert.ok(lines.some((l) => l.kind === 'compaction' && l.extras?.compactionStage === 'compact_retry' && l.outcome === 'ok'));
  assert.ok(lines.some((l) => l.kind === 'compaction' && l.extras?.background === true && l.turnId === 'req-soft'));
  assert.equal(JSON.stringify(lines).includes('secret-item-arg'), false);
  assert.equal(JSON.stringify(lines).includes('private query prose'), false);
  assert.equal(JSON.stringify(lines).includes('MUST-NEVER-HIT-LEDGER'), false);
});

test('turn dispatcher records manual/proactive/error/timeout/cancelled and excludes echo/sync/probe/unknown tips', async (t) => {
  const dir = tmp('faic-usage-watch-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = createUsageLedger({ dir });
  const processed = new Set();
  const downlink = {
    isProcessed: (id) => processed.has(id),
    markProcessed: (id) => processed.add(id),
    syncCursor: () => {},
    sendControl: () => {},
    sendReply: () => {},
    getBudgetTier: () => 'full',
  };
  const cfg = { provider: 'openai', preset: 'chatgpt', openai: { model: 'gpt-5-mini' }, webSearch: false };
  const probeMonitor = { activate: () => {}, report: () => ({ text: 'ok' }) };
  const submit = (req, overrides = {}) => createTurnDispatcher({
    cfg,
    downlink,
    system: 's',
    contextCache: {},
    probeMonitor,
    usageLedger: ledger,
    transcripts: null,
    ...overrides,
  }).submit(req);

  // Excluded zero-AI ops.
  await submit({ id: 'sync-1', op: 'sync', context: { character: { name: 'Thrall' } } });
  await submit({ id: 'probe-1', probeStart: true, question: 'probe', context: {} });
  await submit({ id: 'tip-bad', proactive: { kind: 'bogus_kind' }, question: '', context: {} });
  await submit(
    { id: 'echo-1', question: 'echo me', context: {} },
    { cfg: { provider: 'echo', preset: 'echo' }, askFn: async () => ({ text: 'echo', model: 'echo' }) },
  );
  assert.equal(ledger.summary().totalRecords, 0, 'zero-AI ops must never be recorded');

  // Manual ok.
  await submit(
    { id: 'man-1', chat: { id: 'c1' }, question: 'SUPER_SECRET_Q', addonVersion: '2.1.0', context: { character: { name: 'Thrall', realm: 'Forever' } } },
    { askFn: async () => ({ text: 'SUPER_SECRET_A', model: 'gpt-5-mini', resolvedModel: 'gpt-5-mini', usage: { input: 100, cached: 40, output: 20 }, rawUsage: { prompt_tokens: 100, completion_tokens: 20 } }) },
  );
  // Proactive ok.
  await submit(
    { id: 'tip-1', chat: { id: 'fn' }, proactive: { kind: 'level', level: 20 }, question: 'tip', context: { character: { name: 'Thrall', realm: 'Forever' } } },
    { askFn: async () => ({ text: 'Tip.', model: 'gpt-5-mini', resolvedModel: 'gpt-5-mini', usage: { input: 60, cached: 20, output: 15 } }) },
  );
  // Timeout with partial telemetry.
  await submit(
    { id: 'to-1', question: 'slow', context: { character: { name: 'Thrall' } } },
    { askFn: async () => { const e = new Error('timed out'); e.code = 'ACP_TIMEOUT'; e.usageTelemetry = { usage: { input: 40, cached: 0, output: 3 } }; throw e; } },
  );
  // Cancelled with partial telemetry.
  await submit(
    { id: 'can-1', question: 'stop', context: { character: { name: 'Thrall' } } },
    { askFn: async () => { const e = new Error('cancelled'); e.code = 'ACP_CANCELLED'; e.usageTelemetry = { usage: { input: 30, cached: 10, output: 2 } }; throw e; } },
  );
  // Error with partial telemetry.
  await submit(
    { id: 'err-1', question: 'fail', context: { character: { name: 'Thrall' } } },
    { askFn: async () => { const e = new Error('boom'); e.usageTelemetry = { usage: { input: 20, cached: 0, output: 1 } }; throw e; } },
  );

  const q = ledger.query({ range: 'all', kind: 'all' });
  assert.equal(q.kpis.turns, 5);
  assert.equal(q.kpis.ok, 2);
  assert.equal(q.kpis.timeouts, 1);
  assert.equal(q.kpis.cancelled, 1);
  assert.equal(q.kpis.errors, 1);
  assert.equal(q.kpis.total, 291);
  const raw = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  assert.equal(raw.includes('SUPER_SECRET_Q'), false);
  assert.equal(raw.includes('SUPER_SECRET_A'), false);
});

test('controller + server expose /api/status usage summary, /api/usage, usage-open, usage-clear, CSRF guard, and testAI recording', async (t) => {
  const prevDir = env.dataDir;
  const realFetch = globalThis.fetch;
  const dir = tmp('faic-usage-http-');
  const ledger = createUsageLedger({ dir: path.join(dir, 'usage') });
  let controller;
  let server;
  t.after(() => {
    controller?.stop();
    server?.close();
    globalThis.fetch = realFetch;
    env.dataDir = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  env.dataDir = dir;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null, provider: 'echo', preset: 'echo' }));

  controller = createController({ usageLedger: ledger, findWowDirs: () => [] });
  // Echo testAI must NOT record.
  await controller.testAI();
  assert.equal((await controller.status()).usage.totalRecords, 0);

  // Real provider testAI records kind: 'test'.
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    guideUrl: null,
    preset: 'chatgpt',
    keys: { chatgpt: 'sk-test-key' },
  }));
  controller.stop();
  controller = createController({ usageLedger: ledger, findWowDirs: () => [] });
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init);
    return new Response(JSON.stringify({
      model: 'gpt-5-mini',
      choices: [{ message: { content: 'Test works.' } }],
      usage: { prompt_tokens: 250, completion_tokens: 15, total_tokens: 265, prompt_tokens_details: { cached_tokens: 100 } },
    }), { status: 200 });
  };
  await controller.testAI();
  const st = await controller.status();
  assert.equal(st.usage.todayTurns, 1);
  assert.equal(st.usage.todayTokens, 265);
  assert.equal(st.usage.todayCachePct, 40);

  // Use a thin wrapper for usage-open so tests never launch Explorer.
  let openedCount = 0;
  const serverController = {
    status: () => controller.status(),
    getUsage: (q) => controller.getUsage(q),
    openUsageDir: () => { openedCount += 1; return { dir: ledger.getDir() }; },
    clearUsage: () => controller.clearUsage(),
  };
  server = createServer(serverController);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const qRes = await fetch(`${base}/api/usage?range=7d&kind=test`).then((r) => r.json());
  assert.equal(qRes.kpis.turns, 1);
  assert.equal(qRes.kpis.total, 265);

  // CSRF header enforced on POST routes.
  const deniedOpen = await fetch(`${base}/api/usage-open`, { method: 'POST' });
  assert.equal(deniedOpen.status, 403);
  const deniedClear = await fetch(`${base}/api/usage-clear`, { method: 'POST' });
  assert.equal(deniedClear.status, 403);

  const openRes = await fetch(`${base}/api/usage-open`, { method: 'POST', headers: { 'x-forever-ai-companion': '1' } });
  assert.equal(openRes.status, 200);
  assert.equal(openedCount, 1);

  const clearRes = await fetch(`${base}/api/usage-clear`, { method: 'POST', headers: { 'x-forever-ai-companion': '1' } }).then((r) => r.json());
  assert.equal(clearRes.cleared, 1);
  assert.equal(clearRes.usage.totalRecords, 0);
});

test('ui.html has single <script>, zero orphan es/de keys, and renders cleanly with missing or populated status.usage', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'app', 'ui.html'), 'utf8');
  assert.equal((html.match(/<script>/g) || []).length, 1, 'only one <script> tag allowed');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const i18n = new Function(`${script.slice(0, script.indexOf('const I18N_MAC ='))}; return I18N;`)();
  for (const l of ['es', 'de']) {
    for (const k of Object.keys(i18n[l])) {
      assert.ok(k in i18n.en, `orphan ${l} key missing in en: ${k}`);
    }
    assert.equal(Object.keys(i18n[l]).some((k) => k.startsWith('usage.')), false, `no fork-only usage.* keys in ${l}`);
  }

  const renderWithStatus = async (statusPayload) => {
    const byId = new Map();
    const makeEl = () => ({
      textContent: '',
      innerHTML: '',
      className: '',
      style: {},
      value: '',
      attrs: {},
      dataset: {},
      _html: '',
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener() {},
      contains: () => false,
      querySelectorAll: () => [],
      querySelector: () => makeEl(),
      classList: { toggle() {}, add() {}, remove() {} },
    });
    const document = {
      documentElement: { lang: '' },
      activeElement: null,
      getElementById: (id) => { if (!byId.has(id)) byId.set(id, makeEl()); return byId.get(id); },
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      addEventListener() {},
    };
    const fetch = async (url) => {
      if (String(url).includes('/api/status')) return { ok: true, json: async () => statusPayload };
      if (String(url).includes('/api/usage')) {
        return {
          ok: true,
          json: async () => ({
            rev: 1,
            range: '7d',
            kind: 'all',
            kpis: { turns: 3, ok: 2, errors: 1, cancelled: 0, timeouts: 0, overflowRetries: 0, input: 1500, cached: 900, cacheWrite: 0, cacheHitPct: 60, output: 200, thought: 40, total: 1700, avgTokensPerTurn: 567, avgContextPct: 22.5, peakContextPct: 40, avgDurationMs: 1200, providerCost: { count: 1, byCurrency: { USD: 0.005 } } },
            byProviderModel: [{ provider: 'claude-code', model: 'claude-sonnet-5-5', turns: 3, input: 1500, cached: 900, cacheHitPct: 60, output: 200, total: 1700, avgContextPct: 22.5, avgDurationMs: 1200 }],
            trend: [{ key: '2026-12-21', label: '12-21', turns: 3, input: 1500, cached: 900, output: 200, total: 1700 }],
            skippedLines: 2,
          }),
        };
      }
      return { ok: true, json: async () => ({ supported: false, active: false }) };
    };
    const ctx = {
      document,
      window: { addEventListener() {}, location: { search: '' } },
      navigator: { platform: 'Win32', language: 'en-US' },
      fetch,
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      Date, Math, JSON, Object, Array, Set, Map, Number, String, Boolean, RegExp, Error, Promise,
      encodeURIComponent,
      console,
    };
    vm.runInNewContext(`${script}\n;globalThis.__test = { renderDash, ACTIONS, setStatus: (s) => { status = s; mode = 'dash'; }, loadUsage };`, ctx);
    ctx.__test.setStatus(statusPayload);
    ctx.__test.renderDash();
    const collapsedHtml = byId.get('dash-inner').innerHTML;
    ctx.__test.ACTIONS.toggleUsage();
    await new Promise((r) => setImmediate(r));
    const expandedHtml = byId.get('dash-inner').innerHTML;
    return { collapsedHtml, expandedHtml };
  };

  const baseStatus = {
    version: '2.1.0',
    platform: 'win32',
    lang: 'en',
    tray: true,
    autostart: false,
    closeAction: 'ask',
    wow: { valid: true, dir: 'C:\\WoW', addonInstalled: true, addonVersion: '2.1.0' },
    ai: { preset: 'claude-code', provider: 'claude-code', keys: {}, models: {}, defaults: {}, efforts: {}, effortDefaults: {}, modelLists: {}, webSearch: true, issue: null },
    running: true,
    problem: null,
    events: [],
    memory: { rev: 0, total: 0, account: 0, characters: 0 },
    update: null,
    guide: null,
  };

  const withoutUsage = await renderWithStatus(baseStatus);
  assert.match(withoutUsage.collapsedHtml, /Token usage/);
  assert.match(withoutUsage.collapsedHtml, /Local, prose-free token and context history/);

  const withUsage = await renderWithStatus({ ...baseStatus, usage: { rev: 1, todayTurns: 3, todayTokens: 1700, todayCachePct: 60, totalRecords: 3 } });
  assert.match(withUsage.collapsedHtml, /Today: 3 turns/);
  assert.match(withUsage.expandedHtml, /<svg class="usage-svg"/);
  assert.match(withUsage.expandedHtml, /claude-sonnet-5-5/);
  assert.match(withUsage.expandedHtml, /2 malformed ledger line\(s\) skipped/);
  assert.match(withUsage.expandedHtml, /0\.005 USD/);
  assert.match(withUsage.expandedHtml, /Open folder/);
  assert.match(withUsage.expandedHtml, /Clear history/);
});

test('usage ledger review regressions: charKey spaces, secrets, prototype keys, rev bump, call_mcp_tool dedup, noText/attempt2/XSS (#79)', async (t) => {
  const dir = tmp('faic-usage-reg-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = createUsageLedger({ dir });

  // Multi-word charKey kept; control chars dropped; new secret prefixes redacted.
  ledger.record({
    ts: '2026-12-21T12:00:00.000Z',
    kind: 'manual',
    outcome: 'ok',
    charKey: 'Thrall-Twisting Nether',
    provider: { id: 'antigravity', preset: 'antigravity', resolvedModel: 'gemini-4-hydrogen' },
    usage: { input: 100, cached: 50, output: 20 },
    contextUsage: { used: 100, size: 1000, cost: { amount: 0.01, currency: '__proto__' } },
    rawUsage: {
      input_tokens: 100,
      cache_read_input_tokens: 50,
      output_tokens: 20,
      x: 'xai-1234567890',
      g: 'gsk_1234567890',
      a: 'AKIAIOSFODNN7EXAMPLE',
      j: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    },
  });
  ledger.record({
    ts: '2026-12-21T12:05:00.000Z',
    kind: 'manual',
    outcome: 'ok',
    charKey: 'Bad\nName',
    provider: { id: 'antigravity', preset: 'antigravity', resolvedModel: 'gemini-4-hydrogen' },
    usage: { input: 10, cached: 0, output: 5 },
    contextUsage: { used: 10, size: 1000, cost: { currency: 'USD' } }, // no amount/total
  });
  const q = ledger.query({ range: 'all', kind: 'all' });
  assert.equal(q.kpis.providerCost.count, 1, 'cost without numeric amount/total must not inflate costCount');
  assert.equal(Object.hasOwn(q.kpis.providerCost.byCurrency, '__proto__'), false);
  assert.equal(Object.hasOwn(q.kpis.providerCost.byCurrency, 'toString'), false);
  assert.equal(({}).polluted, undefined);
  assert.equal(q.kpis.providerCost.byCurrency.unknown, 0.01);

  const rawJson = fs.readFileSync(path.join(dir, '2026-12.jsonl'), 'utf8');
  assert.equal(rawJson.includes('Thrall-Twisting Nether'), true);
  assert.equal(rawJson.includes('Bad\\nName'), false);
  for (const leaked of ['xai-1234567890', 'gsk_1234567890', 'AKIAIOSFODNN7EXAMPLE', 'eyJhbGciOiJIUzI1NiJ9']) {
    assert.equal(rawJson.includes(leaked), false, `secret prefix leaked: ${leaked}`);
  }

  // Fresh ledger reader bumps rev on first read of an externally created monthly file.
  const reader = createUsageLedger({ dir });
  assert.equal(reader.getRev(), 0);
  const sum = reader.summary(new Date('2026-12-21T15:00:00.000Z'));
  assert.equal(sum.totalRecords, 2);
  assert.ok(reader.getRev() > 0, 'first read of external monthly file must bump rev');

  // OpenAI-compatible noText error retains usageTelemetry when json.usage exists.
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    model: 'gemini-4-hydrogen',
    choices: [{ message: { content: '' } }],
    usage: { prompt_tokens: 42, completion_tokens: 0, total_tokens: 42 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    await assert.rejects(
      runInLang('en', () => openaiCompatible({
        timeoutMs: 5000,
        openai: { baseUrl: 'https://example.test/v1', model: 'gemini-4-hydrogen', apiKey: 'k' },
      }, 'sys', [{ role: 'user', content: 'hi' }])),
      (e) => {
        assert.deepEqual(e.usageTelemetry?.usage, { input: 42, cached: 0, output: 0 });
        assert.equal(e.usageTelemetry?.resolvedModel, 'gemini-4-hydrogen');
        return true;
      },
    );
  } finally {
    globalThis.fetch = prevFetch;
  }

  // Antigravity call_mcp_tool wrapper with kind: 'execute' and title prefix must not double-count.
  const { createTurnToolTracker } = await import('../src/acp/engine.js');
  const tracker = createTurnToolTracker({ mcpAuthoritative: true });
  tracker.observeAcpToolCall({ toolCallId: 't1', kind: 'execute', name: 'call_mcp_tool', title: 'forever_ai_companion_wow:get_storage' });
  tracker.observeAcpToolCall({ toolCallId: 't2', kind: 'execute', name: 'run_command', title: 'echo forever_ai_companion_wow:get_storage' });
  const toolsSum = tracker.summarize({ totalCalls: 1, byName: { get_storage: 1 }, denialCount: 0 });
  assert.equal(toolsSum.totalCalls, 2, 'only real MCP call (1) + non-MCP command (1) counted');
  assert.equal(toolsSum.byName.get_storage, 1);

  // ui.html escapes provider, model, and cost.currency in expanded usage panel.
  const html = fs.readFileSync(new URL('../src/app/ui.html', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const byId = new Map();
  const makeEl = () => ({ innerHTML: '', textContent: '', className: '', style: {}, setAttribute() {}, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, classList: { toggle() {}, add() {}, remove() {} } });
  const ctx = {
    document: { documentElement: { lang: 'en' }, activeElement: null, getElementById: (id) => { if (!byId.has(id)) byId.set(id, makeEl()); return byId.get(id); }, querySelector: () => makeEl(), querySelectorAll: () => [], addEventListener() {} },
    window: { addEventListener() {}, location: { search: '' } },
    navigator: { platform: 'Win32', language: 'en-US' },
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
    Date, Math, JSON, Object, Array, Set, Map, Number, String, Boolean, RegExp, Error, Promise, encodeURIComponent, console,
  };
  vm.runInNewContext(`${script}\n;stopped = true; globalThis.__t = { renderUsagePanel, set: (d) => { usageOpen = true; usageData = d; } };`, ctx);
  ctx.__t.set({
    rev: 1,
    range: '7d',
    kind: 'all',
    kpis: { turns: 1, ok: 1, errors: 0, cancelled: 0, timeouts: 0, overflowRetries: 0, input: 10, cached: 0, cacheWrite: 0, cacheHitPct: 0, output: 5, thought: 0, total: 15, avgTokensPerTurn: 15, avgContextPct: 10, peakContextPct: 10, avgDurationMs: 100, providerCost: { count: 1, byCurrency: { '<img src=x onerror=1>': 0.5 } } },
    byProviderModel: [{ provider: '<script>bad</script>', model: 'm"evil', turns: 1, input: 10, cached: 0, cacheHitPct: 0, output: 5, total: 15, avgContextPct: 10, avgDurationMs: 100 }],
    trend: [],
    skippedLines: 0,
  });
  const panel = ctx.__t.renderUsagePanel();
  assert.equal(panel.includes('<script>bad</script>'), false);
  assert.equal(panel.includes('<img src=x'), false);
  assert.equal(panel.includes('&lt;script&gt;bad&lt;/script&gt;'), true);
  assert.equal(panel.includes('m&quot;evil'), true);
});

// --- recordInvocation: the one recording seam (#89) --------------------------

function invocationLedger(t) {
  const dir = tmp('faic-usage-inv-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse('2026-12-22T10:00:05.000Z');
  const ledger = createUsageLedger({ dir, now: () => new Date(nowMs) });
  const lines = () => fs.readdirSync(dir)
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
  return { ledger, lines, startedAt: nowMs - 5000 };
}

test('recordInvocation maps a provider answer, preferring what the provider reported over the config', (t) => {
  const { ledger, lines, startedAt } = invocationLedger(t);
  ledger.recordInvocation({
    kind: 'manual',
    cfg: { provider: 'claude-code', preset: 'claude-code', claudeCode: { model: 'sonnet', effort: 'low' } },
    turnId: 'q1',
    chatId: 'c1',
    charKey: 'Thrall-Forever',
    addonVersion: '2.1.0',
    startedAt,
  }, {
    replyChars: 42,
    result: {
      text: 'SECRET ANSWER',
      model: 'Sonnet · your subscription',
      resolvedModel: 'claude-sonnet-5-5',
      usage: { input: 100, cached: 40, output: 20 },
      rawUsage: { inputTokens: 60 },
      contextUsage: { used: 100, size: 1000 },
      telemetry: {
        attempt: 2,
        durationMs: 1234,
        effort: 'high',
        protocolGen: 'v1',
        sessionId: 's1',
        session: { isNew: false, reused: true, resumed: false, turnIndex: 3, compactionSource: 'handoff' },
        context: { mode: 'delta', historyTurns: 2 },
        tools: { totalCalls: 1, byName: { get_storage: 1 }, webSearchCalls: 0, denialCount: 0 },
      },
    },
  });
  const [r] = lines();
  assert.equal(r.kind, 'manual');
  assert.equal(r.outcome, 'ok');
  assert.equal(r.errCode, null);
  assert.equal(r.attempt, 2);
  assert.equal(r.turnId, 'q1');
  assert.equal(r.chatId, 'c1');
  assert.equal(r.sessionId, 's1');
  assert.equal(r.charKey, 'Thrall-Forever');
  assert.equal(r.versions.addonVersion, '2.1.0');
  assert.deepEqual(r.provider, {
    id: 'claude-code', preset: 'claude-code', requestedModel: 'sonnet', resolvedModel: 'claude-sonnet-5-5', effort: 'high', protocolGen: 'v1', webSearchEnabled: true,
  });
  assert.equal(r.usage.total, 120);
  assert.deepEqual(r.contextUsage, { used: 100, size: 1000, cost: null });
  assert.equal(r.timing.durationMs, 1234);
  assert.equal(r.replyChars, 42);
  assert.deepEqual(r.session, { isNew: false, reused: true, resumed: false, turnIndex: 3, compactionSource: 'handoff' });
  assert.equal(r.context.mode, 'delta');
  assert.equal(r.tools.totalCalls, 1);
  assert.equal(JSON.stringify(r).includes('SECRET ANSWER'), false);
});

const CLAUDE_CTX = { kind: 'manual', cfg: { provider: 'claude-code', preset: 'claude-code' }, turnId: 'q1' };
const coded = (message, props = {}) => Object.assign(new Error(message), props);

test('recordInvocation classifies cancelled, timeout and error the same way for every kind', (t) => {
  const { ledger, lines } = invocationLedger(t);
  const cases = [
    [coded('stop', { code: 'ACP_CANCELLED' }), 'cancelled', 'cancelled'],
    [coded('slow', { code: 'ACP_TIMEOUT' }), 'timeout', 'timeout'],
    [coded('slow', { code: 'ETIMEDOUT' }), 'timeout', 'timeout'],
    [coded('nope', { status: 429 }), 'error', 'rate_limit'],
    [coded('boom'), 'error', 'unknown'],
  ];
  for (const kind of ['manual', 'proactive', 'compaction', 'test']) {
    for (const [error] of cases) ledger.recordInvocation({ ...CLAUDE_CTX, kind }, { error });
  }
  const got = lines().map((r) => [r.kind, r.outcome, r.errCode]);
  assert.deepEqual(got, ['manual', 'proactive', 'compaction', 'test']
    .flatMap((kind) => cases.map(([, outcome, errCode]) => [kind, outcome, errCode])));
});

test('recordInvocation lets the caller name the outcome of a cancelled or overflowed attempt', (t) => {
  const { ledger, lines } = invocationLedger(t);
  // The answer arrived after the player had already cancelled.
  ledger.recordInvocation(CLAUDE_CTX, { outcome: 'cancelled', result: { text: 'late', usage: { input: 10, cached: 0, output: 5 } } });
  ledger.recordInvocation(CLAUDE_CTX, { outcome: 'overflow_retry', error: coded('prompt is too long') });
  const got = lines();
  assert.deepEqual(got.map((r) => [r.outcome, r.errCode]), [['cancelled', 'cancelled'], ['overflow_retry', 'context_overflow']]);
  assert.equal(got[0].usage.total, 15);
});

test('recordInvocation finds partial telemetry on the error or anywhere down its cause chain', (t) => {
  const { ledger, lines } = invocationLedger(t);
  const usageTelemetry = {
    usage: { input: 30, cached: 10, output: 2 },
    contextUsage: { used: 30, size: 1000 },
    resolvedModel: 'claude-sonnet-5-5',
    effort: 'low',
    protocolGen: 'v1',
    sessionId: 's9',
    isNewSession: false,
    reusedSession: true,
    resumedSession: false,
    turnIndex: 4,
    compactionSource: 'handoff',
    tools: { totalCalls: 2, byName: { get_bags: 2 }, webSearchCalls: 0, denialCount: 0 },
    replyChars: 7,
  };
  const engineError = coded('raw', { usageTelemetry });
  ledger.recordInvocation(CLAUDE_CTX, { error: engineError });
  ledger.recordInvocation(CLAUDE_CTX, { error: new Error('friendly', { cause: new Error('mid', { cause: engineError }) }) });
  const got = lines();
  assert.equal(got.length, 2);
  for (const r of got) {
    assert.equal(r.outcome, 'error');
    assert.equal(r.usage.total, 32);
    assert.equal(r.contextUsage.used, 30);
    assert.equal(r.provider.resolvedModel, 'claude-sonnet-5-5');
    assert.equal(r.sessionId, 's9');
    assert.deepEqual(r.session, { isNew: false, reused: true, resumed: false, turnIndex: 4, compactionSource: 'handoff' });
    assert.equal(r.tools.totalCalls, 2);
    assert.equal(r.replyChars, 7);
  }
});

test('recordInvocation never throws: cyclic causes, thrown non-errors, hostile or missing input', (t) => {
  const { ledger, lines } = invocationLedger(t);
  const a = new Error('a');
  a.cause = new Error('b', { cause: a });
  ledger.recordInvocation(CLAUDE_CTX, { error: a });
  ledger.recordInvocation(CLAUDE_CTX, { error: 'just a string' });
  assert.deepEqual(lines().map((r) => [r.outcome, r.usage]), [['error', null], ['error', null]]);

  const hostile = { get telemetry() { throw new Error('gotcha'); } };
  assert.equal(ledger.recordInvocation(CLAUDE_CTX, { result: hostile }), null);
  assert.equal(ledger.recordInvocation(null, { result: {} }), null);
  assert.equal(ledger.recordInvocation(undefined, undefined), null);
  assert.equal(lines().length, 2, 'unusable input writes nothing');
});

test('recordInvocation maps a raw engine result for Auto-Compaction from explicit provider details', (t) => {
  const { ledger, lines, startedAt } = invocationLedger(t);
  const context = {
    kind: 'compaction',
    provider: { id: 'antigravity', preset: 'antigravity', requestedModel: 'gemini-4-hydrogen', effort: 'low' },
    webSearchEnabled: false,
    turnId: 'q1',
    chatId: 'c1',
    startedAt,
    extras: { compactionStage: 'handoff', background: false },
  };
  ledger.recordInvocation(context, {
    replyChars: 0,
    result: {
      text: '',
      stopReason: 'end_turn',
      model: 'gemini-4-hydrogen-001',
      usage: { input: 50, cached: 0, output: 9 },
      rawUsage: null,
      effort: 'medium',
      contextUsage: null,
      protocolGen: 'v1',
      sessionId: 's2',
      turnCount: 6,
      isNewSession: false,
      reusedSession: true,
      resumedSession: false,
      compactionSource: 'handoff',
      toolTelemetry: { totalCalls: 0, byName: {}, webSearchCalls: 0, denialCount: 1 },
    },
  });
  ledger.recordInvocation(context, { error: coded('boom') });
  const [ok, failed] = lines();
  assert.deepEqual(ok.provider, {
    id: 'antigravity', preset: 'antigravity', requestedModel: 'gemini-4-hydrogen', resolvedModel: 'gemini-4-hydrogen-001', effort: 'medium', protocolGen: 'v1', webSearchEnabled: false,
  });
  assert.equal(ok.sessionId, 's2');
  assert.deepEqual(ok.session, { isNew: false, reused: true, resumed: false, turnIndex: 6, compactionSource: null }, 'a compaction is not itself fed by a compaction');
  assert.equal(ok.tools.denialCount, 1);
  assert.equal(ok.timing.durationMs, 5000);
  assert.equal(ok.replyChars, 0, 'a real empty reply is 0');
  assert.deepEqual(ok.extras, { compactionStage: 'handoff', background: false });
  assert.equal(failed.provider.webSearchEnabled, false);
  assert.equal(failed.provider.effort, 'low');
  assert.equal(failed.replyChars, null, 'an unknown reply length is null, not 0');
  assert.equal(failed.session, null);
  assert.deepEqual(failed.extras, { compactionStage: 'handoff', background: false });
});

test('recordInvocation uses what the caller measured when the provider reported nothing', (t) => {
  const { ledger, lines } = invocationLedger(t);
  ledger.recordInvocation({
    ...CLAUDE_CTX,
    kind: 'proactive',
    proactiveKind: 'level',
    attempt: 2,
    promptContext: { mode: 'baseline', historyTurns: 1 },
    tools: { totalCalls: 3, byName: { get_bags: 3 }, webSearchCalls: 0, denialCount: 0 },
  }, { outcome: 'overflow_retry', error: coded('too long') });
  const [r] = lines();
  assert.equal(r.attempt, 2);
  assert.equal(r.proactiveKind, 'level');
  assert.equal(r.context.mode, 'baseline');
  assert.equal(r.tools.totalCalls, 3);
  assert.equal(r.provider.webSearchEnabled, false, 'a Field Notes tip never searches the web');
  assert.equal(r.timing.durationMs, null);
});

test('recordInvocation keeps error text, prompts and secrets off disk', (t) => {
  const { ledger, lines } = invocationLedger(t);
  const secret = 'sk-ant-abcdef1234567890';
  const error = coded(`PRIVATE_PROSE rejected ${secret}`, {
    usageTelemetry: { usage: { input: 5, cached: 0, output: 1 }, rawUsage: { input_tokens: 5, prompt: 'PRIVATE_PROSE', echo: secret }, sessionId: secret },
  });
  const context = {
    ...CLAUDE_CTX,
    cfg: { ...CLAUDE_CTX.cfg, anthropic: { apiKey: secret } },
    question: 'PRIVATE_PROSE',
    promptContext: { mode: 'baseline', text: 'PRIVATE_PROSE' },
    extras: { note: 'PRIVATE_PROSE', apiKey: secret },
  };
  ledger.recordInvocation(context, { error });
  ledger.recordInvocation(context, { result: { text: `PRIVATE_PROSE ${secret}`, model: 'PRIVATE_PROSE', telemetry: { sessionId: secret } } });
  assert.equal(lines().length, 2);
  assert.equal(lines()[0].usage.total, 6);
  assert.doesNotMatch(JSON.stringify(lines()), /PRIVATE_PROSE|sk-ant/);
});

test('recordInvocation skips the echo provider', (t) => {
  const { ledger, lines } = invocationLedger(t);
  const result = { text: 'echo', model: 'echo' };
  ledger.recordInvocation({ kind: 'manual', cfg: { provider: 'echo' } }, { result });
  ledger.recordInvocation({ kind: 'test', cfg: { provider: 'openai', preset: 'echo' } }, { result });
  assert.equal(ledger.summary().totalRecords, 0);
  ledger.recordInvocation(CLAUDE_CTX, { result });
  assert.equal(lines().length, 1);
});

test('a compaction that times out without an ACP code is recorded as a timeout, like a turn', async (t) => {
  const { ledger, lines } = invocationLedger(t);
  const compactor = createCompactionCoordinator({
    engine: { prompt: async () => { throw coded('slow', { code: 'ETIMEDOUT' }); } },
    usageLedger: ledger,
  });
  await compactor.runInlineCompaction({ provider: 'claude-code', chatId: 'c1', enginePromptOpts: {}, history: [] });
  assert.ok(lines().length > 0);
  assert.ok(lines().every((r) => r.kind === 'compaction' && r.outcome === 'timeout' && r.errCode === 'timeout'));
});

test('a failed subscription turn keeps its partial usage behind the friendly error', async (t) => {
  const { ledger, lines } = invocationLedger(t);
  const cwd = tmp('faic-usage-wrap-');
  const prevDir = env.dataDir;
  env.dataDir = cwd;
  t.after(() => { env.dataDir = prevDir; fs.rmSync(cwd, { recursive: true, force: true }); });
  const engine = {
    prompt: async () => { throw coded('model exploded', { usageTelemetry: { usage: { input: 70, cached: 0, output: 3 }, sessionId: 's5' } }); },
  };
  const almanac = createForeverAlmanac({ dir: path.join(cwd, 'guide'), autoStart: false });
  const opts = { cwd, almanac, findClaudeAcp: () => ({ kind: 'bin', binPath: 'x' }) };
  const base = { ...loadConfig('no-cfg.json'), timeoutMs: 5000 };
  const adapters = [
    [askClaudeCode, { ...base, provider: 'claude-code', preset: 'claude-code' }],
    [askAntigravity, { ...base, provider: 'antigravity', preset: 'antigravity', antigravity: { ...base.antigravity, bin: process.execPath } }],
  ];
  for (const [askFn, cfg] of adapters) {
    // With and without character data.
    for (const req of [{ id: 'h', context: { character: { name: 'Thrall' } } }, { id: 'p' }]) {
      const error = await runInLang('en', () => askFn(engine, cfg, 'sys', [{ role: 'user', content: 'hi' }], req, opts)).then(() => null, (e) => e);
      assert.notEqual(error?.message, 'model exploded', 'the player sees a friendly message');
      ledger.recordInvocation({ kind: 'manual', cfg, turnId: req.id }, { error });
    }
  }
  assert.deepEqual(lines().map((r) => [r.provider.id, r.turnId, r.usage?.total, r.sessionId]), [
    ['claude-code', 'h', 73, 's5'], ['claude-code', 'p', 73, 's5'],
    ['antigravity', 'h', 73, 's5'], ['antigravity', 'p', 73, 's5'],
  ]);
});
