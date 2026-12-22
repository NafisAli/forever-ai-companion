import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveContext } from '../src/context/cache.js';

test('unchanged sections are filled in from the cache', () => {
  const cache = {};
  const first = {
    charKey: 'Sharp-Forever',
    context: { character: { name: 'Sharp' }, quests: [1, 2], localTime: 'x' },
    hashes: { character: 11, quests: 22 },
    same: {},
  };
  assert.deepEqual(resolveContext(first, cache), []);

  const second = {
    charKey: 'Sharp-Forever',
    context: { quests: [1, 2, 3], localTime: 'y' },
    hashes: { quests: 33 },
    same: { character: 11 },
  };
  assert.deepEqual(resolveContext(second, cache), []);
  assert.deepEqual(second.context.character, { name: 'Sharp' });
  assert.deepEqual(second.context.quests, [1, 2, 3]);
  assert.equal(cache['Sharp-Forever'].quests.hash, 33);
  assert.equal(cache['Sharp-Forever'].localTime, undefined, 'unhashed sections are not cached');
});

test('a section the cache does not have is reported as missing', () => {
  const cache = { 'Sharp-Forever': { character: { hash: 1, value: {} } } };
  const req = { charKey: 'Sharp-Forever', context: {}, hashes: {}, same: { character: 2, bank: 9 } };
  assert.deepEqual(resolveContext(req, cache).sort(), ['bank', 'character']);
  assert.equal(req.context.character, undefined);
});

test('characters do not mix', () => {
  const cache = {};
  resolveContext({ charKey: 'A-R', context: { stats: { a: 1 } }, hashes: { stats: 5 } }, cache);
  const req = { charKey: 'B-R', context: {}, same: { stats: 5 } };
  assert.deepEqual(resolveContext(req, cache), ['stats']);
});

// --- Context Sync Token (Track 9, contract §1) -------------------------------
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { contextSyncToken, resolveSync } from '../src/context/cache.js';

const VECTORS = JSON.parse(fs.readFileSync(
  fileURLToPath(new URL('./fixtures/context-sync/vectors.json', import.meta.url)), 'utf8'));

test('contextSyncToken reproduces every vector of the wire contract', () => {
  assert.ok(VECTORS.tokens.length >= 5);
  for (const v of VECTORS.tokens) {
    assert.equal(contextSyncToken(v.skipped), v.sync, v.canonical);
  }
  assert.equal(contextSyncToken({}), '00000001');
});

const A = 'Sharp-Forever';
const skippedOf = (cache, names) => Object.fromEntries(names.map((n) => [n, cache[A][n].hash]));

test('a sync request whose token matches is filled from the synced entries, and gets a derived same', () => {
  const cache = {};
  resolveSync({ charKey: A, context: { character: { n: 1 }, gear: { g: 1 }, quests: [1] }, hashes: { character: 11, gear: 22, quests: 33 }, sync: '00000001' }, cache);
  const req = {
    charKey: A, context: { quests: [1, 2], localTime: 'x' }, hashes: { quests: 44 },
    sync: contextSyncToken({ character: 11, gear: 22 }),
  };
  const r = resolveSync(req, cache);
  assert.equal(r.matched, true);
  assert.deepEqual(req.context.character, { n: 1 });
  assert.deepEqual(req.context.gear, { g: 1 });
  assert.deepEqual(req.context.quests, [1, 2], 'the section sent this turn is not overwritten by the cache');
  assert.deepEqual(req.same, { character: 11, gear: 22 }, 'derived for downstream code');
  assert.equal(cache[A].quests.hash, 44);
  assert.equal(cache[A].quests.synced, true);
  assert.equal(cache[A].localTime, undefined, 'unhashed sections are not stored');
});

test('gone entries are marked unsynced and left out of the candidates', () => {
  const cache = {};
  resolveSync({ charKey: A, context: { character: { n: 1 }, bank: { b: 1 } }, hashes: { character: 11, bank: 22 }, sync: '00000001' }, cache);
  const req = { charKey: A, context: {}, gone: ['bank'], sync: contextSyncToken({ character: 11 }) };
  assert.equal(resolveSync(req, cache).matched, true);
  assert.equal(cache[A].bank.synced, false);
  assert.equal(cache[A].bank.value.b, 1, 'the value stays readable for MCP');
  assert.equal(req.context.bank, undefined);
  assert.deepEqual(req.same, { character: 11 });
});

test('gone is every acked section the request neither skips nor hashes: a trimmed one and one no longer collected stay consistent', () => {
  const cache = {};
  resolveSync({ charKey: A, context: { character: { n: 1 }, gear: { g: 1 }, quests: [1], bank: { b: 1 } }, hashes: { character: 11, gear: 22, quests: 33, bank: 44 }, sync: '00000001' }, cache);
  // The addon trimmed quests to fit (sent without a hash, so the cache cannot trust it), bank is not collected
  // any more, character and gear are skipped.
  const req = {
    charKey: A, context: { quests: ['trimmed'] }, hashes: {}, gone: ['bank', 'quests'],
    sync: contextSyncToken({ character: 11, gear: 22 }),
  };
  assert.equal(resolveSync(req, cache).matched, true);
  assert.deepEqual(req.context.quests, ['trimmed'], 'what was sent is used as it came');
  assert.deepEqual(cache[A].quests.value, [1], 'but never stored as the section the addon acked');
  assert.equal(cache[A].quests.synced, false);
  assert.equal(cache[A].bank.synced, false);
  assert.deepEqual(req.same, { character: 11, gear: 22 });
  // After the ack the addon forgot both: the next request skips only the two that are left.
  const next = { charKey: A, context: {}, sync: contextSyncToken({ character: 11, gear: 22 }) };
  assert.equal(resolveSync(next, cache).matched, true);
  assert.equal(next.context.quests, undefined, 'a section the addon no longer vouches for is not filled in');
});

test('entries without a synced flag count as synced (upgrade path)', () => {
  const cache = { [A]: { character: { hash: 11, value: { n: 1 }, seenAt: 't' } } };
  const req = { charKey: A, context: {}, sync: contextSyncToken({ character: 11 }) };
  assert.equal(resolveSync(req, cache).matched, true);
  assert.deepEqual(req.context.character, { n: 1 });
});

test('a mismatch marks every entry of the character unsynced and keeps the values', () => {
  const cache = { B: { x: { hash: 1, value: 1, seenAt: 't' } } };
  resolveSync({ charKey: A, context: { character: { n: 1 }, gear: { g: 1 } }, hashes: { character: 11, gear: 22 }, sync: '00000001' }, cache);
  const req = { charKey: A, context: { quests: [1] }, hashes: { quests: 33 }, sync: contextSyncToken({ character: 11, gear: 23 }) };
  const r = resolveSync(req, cache);
  assert.equal(r.matched, false);
  for (const name of ['character', 'gear', 'quests']) assert.equal(cache[A][name].synced, false, name);
  assert.deepEqual(cache[A].character.value, { n: 1 });
  assert.equal(req.context.character, undefined, 'a mismatched request is not completed');
  assert.equal(req.same, undefined);
  assert.equal(cache.B.x.synced, undefined, 'other characters are untouched');
});

test('after a mismatch a full resend matches again', () => {
  const cache = {};
  resolveSync({ charKey: A, context: { character: { n: 1 } }, hashes: { character: 11 }, sync: '00000001' }, cache);
  assert.equal(resolveSync({ charKey: A, context: {}, sync: 'deadbeef' }, cache).matched, false);
  const full = { charKey: A, context: { character: { n: 1 }, gear: { g: 1 } }, hashes: { character: 11, gear: 22 }, sync: '00000001' };
  assert.equal(resolveSync(full, cache).matched, true);
  assert.equal(cache[A].character.synced, true);
  // The next request can skip both again.
  const next = { charKey: A, context: {}, sync: contextSyncToken(skippedOf(cache, ['character', 'gear'])) };
  assert.equal(resolveSync(next, cache).matched, true);
  assert.deepEqual(next.context.gear, { g: 1 });
});

test('resolveContext keeps the legacy same path when the request has no sync', () => {
  const cache = { [A]: { character: { hash: 11, value: { n: 1 }, synced: false } } };
  const req = { charKey: A, context: {}, same: { character: 11 } };
  assert.deepEqual(resolveContext(req, cache), []);
  assert.deepEqual(req.context.character, { n: 1 }, 'legacy ignores the synced flag');
});
