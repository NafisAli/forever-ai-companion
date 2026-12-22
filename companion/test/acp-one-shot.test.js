// Turns without a session key (Test AI, `npm run ask`) run the same turn as a
// Chat's, but on an agent process of their own (#88).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAcpEngine } from '../src/acp/engine.js';
import { runInLang } from '../src/i18n.js';

// Speaks ACP v1 (Antigravity) or v2 (Claude); the prompt's first word picks the outcome.
const FAKE_AGENT = `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
let [, , gen, dir, start] = process.argv;
fs.writeFileSync(path.join(dir, process.pid + '.pid'), '');
const v2 = gen === 'v2';
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const update = (u) => send({ method: 'session/update', params: { sessionId: 's-1', update: u } });
let model = 'claude-sonnet-5-5';
let running = null;
const config = () => ({ configOptions: [{
  ...(v2 ? { configId: 'model' } : { id: 'model' }), category: 'model', type: 'select', name: 'Model', currentValue: model,
  options: [{ value: 'claude-sonnet-5-5', name: 'Sonnet 5.5' }, { value: 'claude-opus-5-5', name: 'Opus 5.5' }],
}] });
const end = (id, stopReason) => {
  if (v2) update({ sessionUpdate: 'state_update', state: 'idle', stopReason });
  else send({ id, result: { stopReason } });
};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    if (start === 'stuck') return;
    if (start === 'slow') { start = ''; setTimeout(() => rl.emit('line', line), 200); return; }
    send({ id, result: v2 ? { protocolVersion: 2, info: { name: 'fake' }, capabilities: { session: {} } } : { protocolVersion: 1, agentInfo: { name: 'fake' }, agentCapabilities: {} } });
  } else if (method === 'session/new') {
    send({ id, result: { sessionId: 's-1', ...config() } });
  } else if (method === 'session/set_config_option') {
    model = params.value;
    send({ id, result: config() });
  } else if (method === 'session/cancel') {
    if (running) end(running, 'cancelled');
    running = null;
  } else if (method === 'session/prompt') {
    const kind = params.prompt[0].text.split(' ')[0];
    if (kind === 'fail') return send({ id, error: { code: -32000, message: 'agent exploded' } });
    if (v2) send({ id, result: { messageId: 'm-1' } });
    update({ sessionUpdate: 'state_update', state: 'running' });
    if (kind === 'wait') { running = id; return; }
    if (kind === 'refuse') return end(id, 'refusal');
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello.' } });
    end(id, 'end_turn');
  }
}).on('close', () => process.exit(0));
`;

function rig(t, gen = 'v1', { storeFile = null, start = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-one-shot-'));
  const script = path.join(dir, 'agent.mjs');
  fs.writeFileSync(script, FAKE_AGENT);
  const observed = [];
  const catalog = {
    observe: (preset, options) => observed.push([preset, options[0].options.map((o) => o.value)]),
    matchesAlias: () => true,
  };
  const store = storeFile && path.join(dir, storeFile);
  const engine = createAcpEngine({ storeFile: store, catalog });
  t.after(async () => {
    await engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ask = (prompt, opts = {}) => runInLang('en', () => engine.prompt({
    provider: 'fake', bin: process.execPath, args: [script, gen, dir, start], cwd: dir, prompt, timeoutMs: 10000, ...opts,
  }));
  // Resolves once the agent says it is working on the prompt.
  const askUntilRunning = async (prompt, opts = {}) => {
    let reply;
    await new Promise((resolve, reject) => {
      reply = ask(prompt, { ...opts, onUpdate: (ev) => { if (ev.state === 'running') resolve(); } });
      reply.catch(reject);
    });
    return { reply };
  };
  const pids = () => fs.readdirSync(dir).filter((f) => f.endsWith('.pid')).map((f) => Number.parseInt(f, 10));
  return { engine, ask, askUntilRunning, observed, pids, store };
}

function isRunning(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const until = async (check) => {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the agent');
    await new Promise((r) => setTimeout(r, 10));
  }
};

for (const gen of ['v1', 'v2']) {
  for (const sessionKey of ['chat-1', null]) {
    test(`ACP ${gen} turn ${sessionKey ? 'in a Chat' : 'without a Chat'}: model alias, live models, refusal and cancel`, async (t) => {
      const { engine, ask, askUntilRunning, observed } = rig(t, gen);

      const res = await ask('hello', { sessionKey, model: 'opus' });
      assert.equal(res.text, 'Hello.');
      assert.equal(res.model, 'claude-opus-5-5', 'the stored family alias finds the listed model');
      assert.equal(res.protocolGen, gen);
      assert.equal(res.turnCount, 1);
      assert.deepEqual(observed[0], ['fake', ['claude-sonnet-5-5', 'claude-opus-5-5']]);

      await assert.rejects(ask('refuse', { sessionKey }), /declined to answer/);

      const { reply } = await askUntilRunning('wait', { sessionKey });
      const stopped = assert.rejects(reply, (e) => e.code === 'ACP_CANCELLED');
      assert.equal((await engine.cancelActiveTurn({ provider: 'fake' })).cancelled, true);
      await stopped;
    });
  }
}

test('a turn without a Chat has its own process, waits for nobody and leaves stored ACP Sessions alone', async (t) => {
  const { engine, ask, askUntilRunning, pids, store } = rig(t, 'v1', { storeFile: 'acp-sessions.json' });
  await ask('hello', { sessionKey: 'chat-1', turnId: 't1' });
  engine.setPendingHandoff('fake', 'chat-2', { summary: 'So far...', charKey: null, source: 'soft' });
  const stored = fs.readFileSync(store, 'utf8');
  const [warm] = pids();

  const { reply } = await askUntilRunning('wait', { sessionKey: 'chat-1', lastTurnId: 't1', turnId: 't2' });
  assert.deepEqual(pids(), [warm], 'the Chat keeps its warm process');
  const res = await ask('hello');
  assert.equal(res.text, 'Hello.', 'answered while the Chat was still busy');
  assert.equal(pids().length, 2);
  assert.deepEqual(pids().filter(isRunning), [warm], 'only the warm process is left');
  assert.equal(fs.readFileSync(store, 'utf8'), stored);

  await Promise.all([assert.rejects(reply), engine.cancelActiveTurn({ sessionKey: 'chat-1' })]);
});

test('a turn without a Chat never leaves its process running', async (t) => {
  const { engine, ask, askUntilRunning, pids } = rig(t);
  const nothingLeft = (why) => {
    assert.deepEqual(pids().filter(isRunning), [], why);
    assert.deepEqual(engine.stats(), { servers: 0, sessions: 0 }, why);
  };

  await ask('hello');
  nothingLeft('success');
  await assert.rejects(ask('fail'), /agent exploded/);
  nothingLeft('error');
  await assert.rejects(ask('refuse'));
  nothingLeft('refusal');
  await assert.rejects(ask('wait', { inactivityTimeoutMs: 100 }), (e) => e.code === 'ACP_TIMEOUT');
  nothingLeft('timeout');

  for (const recycleOnCancel of [false, true]) {
    const { reply } = await askUntilRunning('wait', { recycleOnCancel });
    const stopped = assert.rejects(reply, (e) => e.code === 'ACP_CANCELLED');
    await engine.cancelActiveTurn({ provider: 'fake' });
    await stopped;
    nothingLeft(`cancel, recycleOnCancel ${recycleOnCancel}`);
  }

  const { reply } = await askUntilRunning('wait');
  const closed = assert.rejects(reply);
  await engine.close();
  await closed;
  nothingLeft('engine closed');
});

test('closing the engine also stops an agent that is still starting', async (t) => {
  for (const sessionKey of [null, 'chat-1']) {
    const { engine, ask, pids } = rig(t, 'v1', { start: 'stuck' });
    const failed = assert.rejects(ask('hello', { sessionKey }), (e) => e.code !== 'ACP_TIMEOUT');
    await until(() => pids().length === 1);
    await engine.close();
    await failed;
    assert.deepEqual(pids().filter(isRunning), []);
  }
});

test('cancelling a turn without a Chat stops an agent that is slow to start, or never does', async (t) => {
  for (const start of ['slow', 'stuck']) {
    const { engine, ask, pids } = rig(t, 'v1', { start });
    const stopped = assert.rejects(ask('hello'), (e) => e.code === 'ACP_CANCELLED');
    await until(() => pids().length === 1);
    assert.equal((await engine.cancelActiveTurn({ provider: 'fake' })).cancelled, true);
    await stopped;
    assert.deepEqual(pids().filter(isRunning), []);
  }
});

test('closing the engine right after a turn without a Chat is asked starts no agent', async (t) => {
  const { engine, ask, pids } = rig(t);
  const stopped = assert.rejects(ask('hello'), (e) => e.code === 'ACP_CANCELLED');
  await engine.close();
  await stopped;
  assert.deepEqual(pids(), []);
});
