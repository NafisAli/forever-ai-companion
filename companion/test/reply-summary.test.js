// Issue #58: reply summary (companion side). splitSummary / stripSummary,
// partial previews, and the summary riding the final REPLY frame only.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { wowPaths } from '../src/config.js';
import { FRAME_TYPE, encodeFrames } from '../src/downlink/frame.js';
import { createDownlink, decodeSlotFont, ensurePool } from '../src/downlink/pool.js';
import { createTurnProgressEmitter } from '../src/downlink/progress.js';
import { deriveSummary, splitSummary, stripSummary } from '../src/context/summary.js';
import { buildAcpSystem, buildSystem, cleanAnswer, plainAnswer } from '../src/context/prompt.js';

test('splitSummary strips a closed block and returns its text', () => {
  const r = splitSummary('Go to Goldshire.\n\n<summary>Head to Goldshire, it is close.</summary>');
  assert.equal(r.text, 'Go to Goldshire.');
  assert.equal(r.summary, 'Head to Goldshire, it is close.');
});

test('splitSummary strips an unclosed block', () => {
  const r = splitSummary('Go to Goldshire.\n<summary>Head to Goldshire, it is');
  assert.equal(r.text, 'Go to Goldshire.');
  assert.equal(r.summary, 'Head to Goldshire, it is');
});

test('splitSummary strips tokens and markdown, and caps at 160 chars on a word boundary', () => {
  const r = splitSummary('x\n<summary>**Buy** {{item:9999|Leotardos}} at {{way:Elwynn Forest|42,65|Goldshire}}</summary>');
  assert.equal(r.summary, 'Buy [Leotardos] at Goldshire (42, 65)');
  const long = splitSummary(`x\n<summary>${'word '.repeat(60)}</summary>`);
  assert.ok(long.summary.length <= 160, String(long.summary.length));
  assert.match(long.summary, /word\.\.\.$/);
  assert.ok(!long.text.includes('summary'));
});

test('splitSummary falls back to the first sentence when there is no block', () => {
  const r = splitSummary('**Fizzi** says: go north. Then turn left at the {{quest:12|Big Quest}}.\nMore.');
  assert.equal(r.text, '**Fizzi** says: go north. Then turn left at the {{quest:12|Big Quest}}.\nMore.');
  assert.equal(r.summary, 'Fizzi says: go north. Then turn left at the [Big Quest].');
  const noStop = deriveSummary(`${'alpha '.repeat(50)}`);
  assert.ok(noStop.length <= 140);
  assert.equal(deriveSummary(''), '');
});

test('stripSummary hides complete, unclosed and half-typed summary tags in a stream', () => {
  assert.equal(stripSummary('Hello\n<summary>Hi</summary>'), 'Hello');
  assert.equal(stripSummary('Hello\n<summary>Hi th'), 'Hello');
  assert.equal(stripSummary('Hello\n<summ', { partial: true }), 'Hello');
  assert.equal(stripSummary('Hello <', { partial: true }), 'Hello');
  assert.equal(stripSummary('Hello <'), 'Hello <');
  assert.equal(stripSummary('a < b and more'), 'a < b and more');
});

test('partial previews never carry <summary> text', () => {
  const sent = [];
  const emitter = createTurnProgressEmitter({
    id: 't1',
    downlink: { getBudgetTier: () => 'full', sendControl: (c) => { sent.push(c); return { ok: true }; } },
    req: {},
    now: () => 0,
    setTimer: () => 1,
    clearTimer: () => {},
  });
  emitter.onUpdate({ type: 'text_delta', text: 'Go north.\n<summ' });
  emitter.flush();
  emitter.onUpdate({ type: 'text_delta', text: 'ary>Head nor' });
  emitter.flush();
  const state = emitter.finish();
  assert.equal(state.partial, 'Go north.');
  for (const c of sent) {
    assert.ok(!String(c.delta || '').includes('<'), JSON.stringify(c));
    assert.ok(!String(c.replace || '').includes('summary'), JSON.stringify(c));
  }
});

test('the system prompts ask for the summary line', () => {
  assert.match(buildSystem(null, 'fizzi', {}), /<summary>/);
  assert.match(buildAcpSystem(null, 'fizzi', {}), /<summary>/);
});

test('sendReply carries summary on the final chunk only, one frame for a normal answer', () => {
  const frames = encodeFrames(FRAME_TYPE.REPLY, { id: 'q', ok: true, text: 'hello', summary: 'Hi.' }, { messageId: 1, gen: 1 });
  assert.equal(frames.length, 1);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-sum-'));
  try {
    const wowDir = path.join(root, '_forever_');
    const p = wowPaths(wowDir);
    ensurePool(wowDir, { poolSize: 50 });
    const dl = createDownlink({ wowDir, stateFile: path.join(root, 's.json'), poolSize: 50, now: () => 1700000000 });
    const r = dl.sendReply({ id: 'q', ok: true, text: 'hello', summary: 'Hi there.' }, { lang: 'en' });
    assert.equal(r.written, 1);
    assert.equal(decodeSlotFont(fs.readFileSync(p.downlinkSlot(r.slots[0]))).payload.summary, 'Hi there.');

    // Multi-chunk: summary only on the terminal chunk.
    const big = crypto.randomBytes(15000).toString('base64');
    const multi = encodeFrames(FRAME_TYPE.REPLY, { id: 'q2', ok: true, text: big, summary: 'S.' }, { messageId: 2, gen: 1 });
    assert.ok(multi.length > 1);
    const decoded = multi.map((f) => decodeSlotFont(f.ttf).payload);
    decoded.slice(0, -1).forEach((d) => assert.equal(d.summary, undefined));
    assert.equal(decoded.at(-1).summary, 'S.');

    // Metadata too big for any frame: retried once without summary.
    const retry = dl.sendReply({ id: 'q3', ok: true, text: 'hey', summary: 'x'.repeat(200000) }, { lang: 'en' });
    assert.equal(retry.ok, true);
    const rp = decodeSlotFont(fs.readFileSync(p.downlinkSlot(retry.slots[0]))).payload;
    assert.equal(rp.text, 'hey');
    assert.equal(rp.summary, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('streamed frames reconstruct the final text when the visible text shrinks back', () => {
  for (const tail of [' a < b', ' <b>x']) {
    const sent = [];
    const emitter = createTurnProgressEmitter({
      id: 't2',
      downlink: { getBudgetTier: () => 'full', sendControl: (c) => { sent.push(c); return { ok: true }; } },
      req: {},
      now: () => 0,
      setTimer: () => 1,
      clearTimer: () => {},
    });
    emitter.onUpdate({ type: 'text_delta', text: 'Hello <' });
    emitter.flush();
    emitter.onUpdate({ type: 'text_replace', text: `Hello${tail}` });
    emitter.flush();
    let shown = '';
    for (const c of sent) {
      if (c.replace !== undefined) shown = c.replace;
      else if (c.delta !== undefined) shown += c.delta;
    }
    assert.equal(shown, `Hello${tail}`);
    // A finished text keeps a legitimate trailing "<".
    assert.equal(stripSummary('x <'), 'x <');
  }
});

test('the dashboard test-ask path (split, clean, plain) never shows the summary line', () => {
  const raw = '**Go** north.\n<summary>Head north.</summary>';
  assert.equal(plainAnswer(cleanAnswer(splitSummary(raw).text)), 'Go north.');
});
