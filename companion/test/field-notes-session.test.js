// Field Notes ACP Session (Track 9, contract §6, ADR-0016 points 2, 3 and 5):
// an automated tip and a manual follow-up in the same Field Notes chat share ONE
// persistent ACP Session. The anchored prefix and session parameters are
// identical for both kinds of turn; the tip's guardrails (no web, read-only
// Memory, no streaming, the tip instructions) are enforced per turn instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { askClaudeCode } from '../src/acp/claude.js';
import { createAcpEngine } from '../src/acp/engine.js';
import { createForeverAlmanac } from '../src/context/almanac.js';
import { createCompanionMemory } from '../src/context/memory.js';
import { createWowMcpServer } from '../src/context/wow-mcp.js';
import { createCompactionCoordinator } from '../src/context/compactor.js';
import { runHybridAcpTurn } from '../src/acp/turn.js';
import { createTurnProgressEmitter } from '../src/downlink/progress.js';
import { buildAcpSystem } from '../src/context/prompt.js';
import { applyPreset, loadConfig } from '../src/config.js';
import { runInLang } from '../src/i18n.js';

// A Claude-ACP-shaped fake that, on EVERY prompt, probes what the turn is
// allowed to do (web search/fetch, Memory writes through both the permission
// layer and the MCP server) and replies with the results as JSON.
const FAKE_FIELD_NOTES_ACP = `
import fs from 'node:fs';
const logFile = process.env.FAKE_FN_LOG;
const record = (x) => {
  const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
  prev.push(x);
  fs.writeFileSync(logFile, JSON.stringify(prev));
};
let buf = '', nextSid = 0, reqSeq = 900;
const pending = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const callClient = (method, params) => new Promise((resolve) => {
  const id = reqSeq++; pending.set(id, resolve); send({ jsonrpc: '2.0', id, method, params });
});
const OPTS = [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'reject-once', kind: 'reject_once' }];
const perm = async (sessionId, toolCall) => (await callClient('session/request_permission', { sessionId, toolCall, options: OPTS })).result.outcome.optionId;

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
      send({ jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 2,
        info: { name: 'FakeFieldNotesACP', version: '2.0' },
        capabilities: { session: { mcp: { acp: {} }, systemPrompt: { mode: { override: {} } }, compaction: {} } },
      } });
    } else if (m.method === 'session/new') {
      const sid = 'fn-sess-' + (++nextSid);
      record({ cmd: 'new', sid, params: m.params });
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, configOptions: [] } });
    } else if (m.method === 'session/resume') {
      record({ cmd: 'resume', sid: m.params.sessionId, params: m.params });
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId, configOptions: [] } });
    } else if (m.method === 'session/prompt') {
      const sid = m.params.sessionId;
      record({ cmd: 'prompt', sid, text: m.params.prompt[0].text });
      // Claude names its built-in web tools WebSearch / WebFetch, Antigravity search_web / read_url_content.
      const agy = process.env.FAKE_FN_FLAVOR === 'agy';
      const probes = {
        webSearch: await perm(sid, agy
          ? { toolCallId: 'p1', kind: 'search', name: 'search_web', title: 'Search the web: Westfall quests', rawInput: { query: 'Westfall quests' } }
          : { toolCallId: 'p1', kind: 'search', name: 'WebSearch', title: 'Search the web', rawInput: { query: 'Westfall quests WoW Forever' } }),
        webFetch: await perm(sid, agy
          ? { toolCallId: 'p2', kind: 'fetch', name: 'read_url_content', title: 'Read URL content from https://foreverdb.net/', rawInput: { Url: 'https://foreverdb.net/' } }
          : { toolCallId: 'p2', kind: 'fetch', name: 'WebFetch', title: 'Fetch https://foreverdb.net/', rawInput: { url: 'https://foreverdb.net/' } }),
        saveMemoryPerm: await perm(sid, { toolCallId: 'p3', kind: 'other', name: 'mcp__forever_ai_companion_wow__save_memory', title: 'Save note' }),
        readMemoryPerm: await perm(sid, { toolCallId: 'p4', kind: 'other', name: 'mcp__forever_ai_companion_wow__get_memories', title: 'Read notes' }),
      };
      if (process.env.FAKE_FN_NO_MCP === '1') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ ...probes, sid }) } } } });
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
        continue;
      }
      const list = await callClient('mcp/message', { serverId: 'forever_ai_companion_wow', method: 'tools/list', params: {} });
      const save = await callClient('mcp/message', {
        serverId: 'forever_ai_companion_wow',
        method: 'tools/call',
        params: { name: 'save_memory', arguments: { scope: 'account', category: 'preference', text: 'Likes quick tips' } },
      });
      probes.toolsHaveSave = list.result.tools.some((t) => t.name === 'save_memory');
      probes.saveBlocked = Boolean(save.result.isError);
      probes.sid = sid;
      const upd = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } });
      upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(probes).slice(0, 20) } });
      upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(probes).slice(20) } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5 } } });
    }
  }
});
`;

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeRig(t, { webSearch = true } = {}) {
  const dir = tmp('faic-fn-session-');
  const script = path.join(dir, 'fake-fn-acp.mjs');
  const logFile = path.join(dir, 'calls.json');
  fs.writeFileSync(script, FAKE_FIELD_NOTES_ACP);
  process.env.FAKE_FN_LOG = logFile;

  const engine = createAcpEngine({ storeFile: path.join(dir, 'acp-sessions.json'), idleTimeoutMs: 60000 });
  const memory = createCompanionMemory({ filePath: path.join(dir, 'memory.json'), now: () => new Date('2026-12-16T12:00:00.000Z') });
  const almanac = createForeverAlmanac({ autoStart: false });
  const wowMcp = createWowMcpServer({ almanac, memory });
  const compactor = createCompactionCoordinator({ engine, memory, defaultBackgroundDelayMs: 25 });
  t.after(async () => {
    compactor.cancelAll();
    await engine.close();
    await wowMcp.close();
    delete process.env.FAKE_FN_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const cfg = applyPreset({ ...loadConfig(path.join(dir, 'none.json')), preset: 'claude-code', webSearch, timeoutMs: 10000 });
  cfg.claudeCode = { ...cfg.claudeCode, model: '', effort: '' };
  const opts = {
    findClaudeAcp: () => ({ kind: 'script', nodePath: process.execPath, scriptPath: script }),
    compactor, wowMcp, almanac, memory,
    cwd: dir,
    now: new Date('2026-12-16T12:00:00.000Z'),
  };
  const calls = () => JSON.parse(fs.readFileSync(logFile, 'utf8'));
  return { dir, engine, cfg, opts, calls, memory, wowMcp, almanac, compactor };
}

const CONTEXT = {
  character: { name: 'Sharp', realm: 'Forever', level: 14, class: 'Hunter', race: 'Human' },
  position: { zone: 'Westfall' },
};
const tipReq = (id) => ({
  id,
  charKey: 'Sharp-Forever',
  chat: { id: 'field-notes-Sharp', title: 'Field Notes' },
  proactive: { kind: 'zone', key: 'zone:Westfall', zone: 'Westfall', level: 14 },
  question: '', // structured tip: the prose is synthesized on the companion
  context: CONTEXT,
});
const manualReq = (id, question) => ({
  id,
  charKey: 'Sharp-Forever',
  chat: { id: 'field-notes-Sharp', title: 'Field Notes' },
  question,
  context: CONTEXT,
});

function counted(req) {
  const sent = [];
  const emitter = createTurnProgressEmitter({
    id: req.id,
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { sent.push(c); return { ok: true }; } },
    req,
  });
  return { sent, emitter };
}

async function turn(rig, req) {
  const { sent, emitter } = counted(req);
  const messages = [{ role: 'user', content: req.question }];
  const res = await runInLang('en', () => askClaudeCode(rig.engine, rig.cfg, 'sys', messages, req, {
    ...rig.opts,
    onUpdate: emitter.onUpdate,
  }));
  emitter.finish();
  return { res, probes: JSON.parse(res.text), sent };
}

test('tip → manual → tip in one Field Notes chat reuses ONE ACP session, with per-turn guardrails', async (t) => {
  const rig = makeRig(t);

  const rev0 = rig.memory.getRev();
  const tip1 = await turn(rig, tipReq('tip-1'));
  const revAfterTip = rig.memory.getRev();
  const manual = await turn(rig, manualReq('ask-1', 'And what about the Deadmines?'));
  const revAfterManual = rig.memory.getRev();
  const tip2 = await turn(rig, tipReq('tip-2'));

  const calls = rig.calls();
  assert.equal(calls.filter((c) => c.cmd === 'new').length, 1, 'exactly one session/new');
  assert.equal(calls.filter((c) => c.cmd === 'resume').length, 0, 'no resume either');
  const prompts = calls.filter((c) => c.cmd === 'prompt');
  assert.equal(prompts.length, 3);
  assert.deepEqual([...new Set(prompts.map((p) => p.sid))], ['fn-sess-1'], 'same ACP sessionId on every turn');
  assert.deepEqual([tip1.probes.sid, manual.probes.sid, tip2.probes.sid], ['fn-sess-1', 'fn-sess-1', 'fn-sess-1']);

  // Automated tips: no web, no Memory writes (permission layer AND MCP server), read-only Memory is fine.
  for (const tip of [tip1, tip2]) {
    assert.equal(tip.probes.webSearch, 'reject-once');
    assert.equal(tip.probes.webFetch, 'reject-once');
    assert.equal(tip.probes.saveMemoryPerm, 'reject-once');
    assert.equal(tip.probes.readMemoryPerm, 'allow-once');
    // The list stays complete (a real client lists once, on the tip that opens the
    // session, and keeps it for the follow-ups); the call itself is refused.
    assert.equal(tip.probes.toolsHaveSave, true);
    assert.equal(tip.probes.saveBlocked, true);
    assert.equal(tip.sent.length, 0, 'ADR-0009: nothing streamed for a tip');
  }

  // Manual follow-up: a normal turn: web search on, Memory writes on, streaming on.
  assert.equal(manual.probes.webSearch, 'allow-once');
  assert.equal(manual.probes.webFetch, 'allow-once');
  assert.equal(manual.probes.saveMemoryPerm, 'allow-once');
  assert.equal(manual.probes.toolsHaveSave, true);
  assert.equal(manual.probes.saveBlocked, false);
  assert.ok(manual.sent.length > 0, 'a manual turn streams progress');
  assert.equal(revAfterTip, rev0, 'a tip wrote nothing to Companion Memory');
  assert.ok(revAfterManual > revAfterTip, 'the manual follow-up saved a note');
  assert.equal(rig.memory.getRev(), revAfterManual, 'the second tip wrote nothing either');
});

test('the session parameters and anchored prefix never depend on req.proactive', async (t) => {
  const rig = makeRig(t);
  await turn(rig, tipReq('tip-1'));
  const newCall = rig.calls().find((c) => c.cmd === 'new');
  const sys = newCall.params.systemPrompt.content[0].text;
  assert.ok(!/Proactive tip/i.test(sys), 'the tip instructions are not in the anchored prefix');
  assert.match(sys, /## Searching the internet/, 'web search follows cfg.webSearch only');
  assert.match(sys, /get_memories \/ save_memory \/ forget_memory/, 'the prefix names every Memory tool');
  assert.deepEqual(newCall.params._meta.claudeCode.options.tools, ['WebSearch', 'WebFetch']);

  // The same prefix is built for a manual turn of that chat.
  const prefixes = [];
  const engineStub = {
    getSessionInfo: () => null,
    getPendingHandoff: () => null,
    prompt: async (o) => { prefixes.push(o.anchoredPrefix); return { text: 'ok', stopReason: 'end_turn' }; },
  };
  for (const req of [tipReq('a'), manualReq('b', 'hi')]) {
    await runHybridAcpTurn({
      engine: engineStub, almanac: rig.almanac, provider: 'claude-code', cfg: { webSearch: true }, messages: [], req,
      buildBaseEngineOpts: ({ anchoredPrefix, webSearch }) => ({
        anchoredPrefix, webSearch, buildSessionParams: () => ({ tools: webSearch ? ['WebSearch', 'WebFetch'] : [] }),
      }),
      formatAnswer: (r) => ({ text: r.text }),
    });
  }
  assert.equal(prefixes.length, 2);
  assert.equal(prefixes[0], prefixes[1], 'identical anchored prefix for tip and manual turns');
});

test('with web search disabled, the session tools are empty for both kinds of turn', async (t) => {
  const rig = makeRig(t, { webSearch: false });
  const tip = await turn(rig, tipReq('tip-1'));
  const manual = await turn(rig, manualReq('ask-1', 'hello'));
  const calls = rig.calls();
  assert.equal(calls.filter((c) => c.cmd === 'new').length, 1);
  assert.deepEqual(calls.find((c) => c.cmd === 'new').params._meta.claudeCode.options.tools, []);
  assert.equal(tip.probes.webSearch, 'reject-once');
  assert.equal(manual.probes.webSearch, 'reject-once');
  assert.match(calls.find((c) => c.cmd === 'new').params.systemPrompt.content[0].text, /## No internet/);
});

test('the tip instructions travel in the tip turn\'s own prompt, not in later manual prompts', async (t) => {
  const rig = makeRig(t);
  await turn(rig, tipReq('tip-1'));
  await turn(rig, manualReq('ask-1', 'And the Deadmines?'));
  const prompts = rig.calls().filter((c) => c.cmd === 'prompt');
  assert.match(prompts[0].text, /## Proactive tip/);
  assert.match(prompts[0].text, /Question: We've entered Westfall at level 14\./, 'an empty req.question is synthesized from req.proactive');
  assert.match(prompts[0].text, /no internet|cannot search/i);
  assert.doesNotMatch(prompts[1].text, /## Proactive tip/);
  assert.match(prompts[1].text, /Question: And the Deadmines\?/);
});

test('a tip stands alone from other chats; the Field Notes chat\'s own history survives a session loss', async (t) => {
  const rig = makeRig(t);
  const history = [{ q: 'Which mount?', a: 'The ram.' }];
  await turn(rig, { ...tipReq('tip-1'), history });
  const tipPrompt = rig.calls().filter((c) => c.cmd === 'prompt')[0].text;
  assert.doesNotMatch(tipPrompt, /Which mount\?/, 'a tip never inherits chat history');

  // A fresh Field Notes session answering a manual follow-up gets that chat's history.
  await rig.engine.resetSession('field-notes-Sharp', 'claude-code');
  await turn(rig, { ...manualReq('ask-1', 'Thanks!'), history });
  const manualPrompt = rig.calls().filter((c) => c.cmd === 'prompt')[1].text;
  assert.match(manualPrompt, /Which mount\?/);
});

test('a manual preempt of a queued compaction does not recreate the Field Notes session', async (t) => {
  const rig = makeRig(t);
  await turn(rig, tipReq('tip-1'));
  await rig.compactor.preemptBackground({ provider: 'claude-code', chatId: 'field-notes-Sharp' });
  await turn(rig, manualReq('ask-1', 'ping'));
  assert.equal(rig.calls().filter((c) => c.cmd === 'new').length, 1);
});

test('the prefix helper ignores a legacy proactive option', () => {
  assert.equal(
    buildAcpSystem('', 'fizzi', { canSearch: true, proactive: { kind: 'level', key: 'level:2' } }),
    buildAcpSystem('', 'fizzi', { canSearch: true }),
  );
});

test('Antigravity-shaped provider: one session across tip → manual → tip, its web tools refused only on tips', async (t) => {
  const rig = makeRig(t);
  process.env.FAKE_FN_FLAVOR = 'agy';
  t.after(() => { delete process.env.FAKE_FN_FLAVOR; });
  const script = rig.opts.findClaudeAcp().scriptPath;
  const run = async (req) => {
    const res = await runHybridAcpTurn({
      engine: rig.engine, compactor: rig.compactor, wowMcp: rig.wowMcp, almanac: rig.almanac, memory: rig.memory,
      provider: 'antigravity', cfg: rig.cfg, messages: [{ role: 'user', content: req.question }], req,
      opts: { now: rig.opts.now }, transport: 'acp',
      buildBaseEngineOpts: ({ anchoredPrefix, sessionKey }) => ({
        provider: 'antigravity', sessionKey, anchoredPrefix, bin: process.execPath, args: [script], cwd: rig.dir, timeoutMs: 10000,
        // Antigravity's session parameters carry no web switch at all.
        buildSessionParams: ({ mcpServers = [] } = {}) => ({ mcpServers, systemPrompt: { mode: 'override', content: [{ type: 'text', text: anchoredPrefix }] } }),
      }),
      formatAnswer: (r) => ({ text: r.text }),
    });
    return JSON.parse(res.text);
  };
  const tip1 = await run(tipReq('tip-1'));
  const manual = await run(manualReq('ask-1', 'And the Deadmines?'));
  const tip2 = await run(tipReq('tip-2'));
  const calls = rig.calls();
  assert.equal(calls.filter((c) => c.cmd === 'new').length, 1);
  assert.deepEqual([tip1.sid, manual.sid, tip2.sid], ['fn-sess-1', 'fn-sess-1', 'fn-sess-1']);
  for (const tip of [tip1, tip2]) {
    assert.equal(tip.webSearch, 'reject-once');
    assert.equal(tip.webFetch, 'reject-once');
    assert.equal(tip.saveMemoryPerm, 'reject-once');
  }
  assert.equal(manual.webSearch, 'allow-once');
  assert.equal(manual.webFetch, 'allow-once');
  assert.equal(manual.saveMemoryPerm, 'allow-once');
});

test('a caller-supplied allowTool cannot re-open web or Memory writes on a tip, and is untouched on manual turns', async (t) => {
  const rig = makeRig(t);
  const allowAll = () => true;
  const tip = await runInLang('en', () => askClaudeCode(rig.engine, rig.cfg, 'sys', [{ role: 'user', content: '' }], tipReq('tip-1'), { ...rig.opts, allowTool: allowAll }));
  const manual = await runInLang('en', () => askClaudeCode(rig.engine, rig.cfg, 'sys', [{ role: 'user', content: 'hi' }], manualReq('ask-1', 'hi'), { ...rig.opts, allowTool: allowAll }));
  const t1 = JSON.parse(tip.text);
  const m1 = JSON.parse(manual.text);
  assert.equal(t1.webSearch, 'reject-once');
  assert.equal(t1.webFetch, 'reject-once');
  assert.equal(t1.saveMemoryPerm, 'reject-once');
  assert.equal(t1.readMemoryPerm, 'allow-once');
  assert.equal(m1.webSearch, 'allow-once');
  assert.equal(m1.saveMemoryPerm, 'allow-once');
});

test('a tip with a blank question still gets its Almanac topics, chosen from the structured fields', async (t) => {
  const rig = makeRig(t);
  const req = { ...tipReq('tip-1'), proactive: { kind: 'dungeon', key: 'dungeon:The Drowned City', instance: 'The Drowned City', level: 38 } };
  await turn(rig, req);
  const text = rig.calls().find((c) => c.cmd === 'prompt').text;
  assert.match(text, /Question: We've entered The Drowned City at level 38\./);
  assert.match(text, /### The Drowned City/, 'the instance\'s own topic is injected');
  assert.doesNotMatch(text, /### Gold making by level/, 'no generic topics from the prose');
});

test('Claude ACP turns without character context keep the session tools fixed and refuse web on a tip per turn', async (t) => {
  const rig = makeRig(t);
  process.env.FAKE_FN_NO_MCP = '1';
  t.after(() => { delete process.env.FAKE_FN_NO_MCP; });
  const plain = (req) => runInLang('en', async () => JSON.parse((await askClaudeCode(
    rig.engine, rig.cfg, 'You are Fizzi.', [{ role: 'user', content: req.question || 'tip' }], { ...req, context: undefined }, { ...rig.opts, compactor: null, wowMcp: null },
  )).text));
  const tip1 = await plain(tipReq('tip-1'));
  const manual = await plain(manualReq('ask-1', 'hi'));
  const calls = rig.calls();
  assert.equal(calls.filter((c) => c.cmd === 'new').length, 1);
  assert.deepEqual(calls.find((c) => c.cmd === 'new').params._meta.claudeCode.options.tools, ['WebSearch', 'WebFetch']);
  assert.equal(tip1.webSearch, 'reject-once');
  assert.equal(manual.webSearch, 'allow-once');
});
