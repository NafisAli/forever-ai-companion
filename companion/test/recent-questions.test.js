// "Recent questions" in the app window, fed by the real dispatcher's events.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addRecentQuestion } from '../src/app/recent-questions.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';

const settled = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const events = [];
  const processed = new Set();
  const calls = new Map();
  const dispatcher = createTurnDispatcher({
    cfg: { provider: 'claude-code', preset: 'claude-code', claudeCode: { model: 'sonnet' }, timeoutMs: 180000 },
    downlink: {
      isProcessed: (id) => processed.has(id),
      markProcessed: (id) => processed.add(id),
      syncCursor: () => {},
      sendControl: () => {},
      sendReply: () => {},
      getBudgetTier: () => 'full',
    },
    system: 's',
    contextCache: {},
    memory: null,
    transcripts: { recordTurn: () => {}, processForget: () => [] },
    askFn: (cfg, system, messages, req) => new Promise((resolve, reject) => {
      calls.set(req.id, { resolve, reject });
    }),
    cancelTurnFn: async () => ({ cancelled: true }),
    closeSessionsFn: async () => {},
    onEvent: (e) => addRecentQuestion(events, e),
  });
  const ask = (id) => dispatcher.submit({
    id, chat: { id: `chat-${id}` }, question: `Question ${id}`, context: { character: { name: 'Thrall', realm: 'Forever' } },
  });
  return { events, dispatcher, ask, calls };
}

test('a stopped question is listed once and no longer waits for an answer', async () => {
  const h = harness();
  h.ask('q1');
  await settled();
  assert.deepEqual(h.events.map((e) => [e.id, e.pending]), [['q1', true]]);
  await h.dispatcher.cancel('q1');
  h.calls.get('q1').reject(Object.assign(new Error('cancelled'), { code: 'ACP_CANCELLED' }));
  await settled();
  assert.deepEqual(
    h.events.map((e) => [e.id, e.question, e.pending, e.answer]),
    [['q1', 'Question q1', false, 'The question was cancelled.']],
  );
  assert.notEqual(h.events[0].ok, false, 'stopping is not an error');
});

test('a question stopped before it arrived adds nothing', async () => {
  const h = harness();
  await h.dispatcher.cancel('never-arrived');
  await settled();
  assert.deepEqual(h.events, []);
});

test('a question stopped while it waits its turn leaves no entry waiting', async () => {
  const h = harness();
  h.ask('q1');
  h.ask('q2');
  await settled();
  await h.dispatcher.cancel('q2');
  h.calls.get('q1').resolve({ text: 'Done.' });
  for (let i = 0; i < 20; i++) await settled();
  assert.deepEqual(h.events.filter((e) => e.pending), []);
  assert.equal(h.events.find((e) => e.id === 'q1').ok, true);
});

test('a stop that lands after the answer keeps the answer', () => {
  const events = [];
  addRecentQuestion(events, { type: 'question', id: 'q1', question: 'Q' });
  addRecentQuestion(events, { type: 'answer', id: 'q1', ok: true, answer: 'A' });
  addRecentQuestion(events, { type: 'cancelled', id: 'q1' });
  assert.equal(events.length, 1);
  assert.equal(events[0].answer, 'A');
});

test('an unreadable question is listed as a failure, and only the newest 20 stay', () => {
  const events = [];
  for (let i = 0; i < 20; i++) addRecentQuestion(events, { type: 'question', id: `q${i}`, question: 'Q' });
  addRecentQuestion(events, { type: 'problem', message: 'covered' });
  assert.equal(events.length, 20);
  assert.equal(events[0].id, 'q1');
  const last = events.at(-1);
  assert.deepEqual([last.ok, last.pending, last.answer], [false, false, 'covered']);
});
