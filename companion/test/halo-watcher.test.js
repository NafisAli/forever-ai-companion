// Watcher wiring for the Rune Halo (Track 8, #43): screen-reader frames carrying
// golden / painted Beats flow decodeGrid -> retransmit -> parseFrame -> parseRequest
// -> enqueue, with selective retransmit and the req.id dedup (ADR-0017).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { decodeTGA } from '../src/uplink/image.js';
import { paintRequest } from './halo-image.js';
import { rig } from './halo-rig.js';
import { renderGrid, runLua } from './helpers.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rune-halo');
const VECTORS = JSON.parse(fs.readFileSync(path.join(DIR, 'vectors.json'), 'utf8'));
const golden = (name) => VECTORS.cases.find((c) => c.name === name);
const loadTga = (name) => decodeTGA(zlib.gunzipSync(fs.readFileSync(path.join(DIR, name))));
const BURST_ID = 0xa5c3;

const REQ = { id: 'r-halo-1', question: 'Where do I find Linen Cloth? '.repeat(40), context: { character: { name: 'Sharp' } } };

function legacyStripImage(json) {
  const out = runLua(
    `local json = ${JSON.stringify(json)}
     local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame(json), 240)
     RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")`,
    {},
  );
  const [W, H, ...cells] = out.split(',').map(Number);
  return renderGrid(W, H, cells, { pitch: 6, noise: 2, width: 2560, height: 160 });
}

// Paints over the lower glyph ring so the halo's checksum fails while the Capstone
// (cell rows 0-7, ~46-54% down a painted Beat) stays readable.
function damaged(img) {
  const d = { ...img, data: Buffer.from(img.data) };
  const w = img.width;
  for (let y = Math.floor(img.height * 0.6); y < Math.floor(img.height * 0.85); y++) {
    for (let x = Math.floor(w * 0.1); x < Math.floor(w * 0.9); x++) {
      const i = (y * w + x) * 3;
      d.data[i] = 0; d.data[i + 1] = 0; d.data[i + 2] = 0;
    }
  }
  return d;
}

test('a multi-Beat burst of painted Beats completes into exactly one request, with one ack', async (t) => {
  const r = rig(t);
  const beats = paintRequest(REQ);
  assert.ok(beats.length >= 3);
  for (const b of beats) r.feed(b.img);
  await r.settle();
  assert.deepEqual(r.asked, ['r-halo-1']);
  const acks = r.controls('ack');
  assert.equal(acks.length, 1);
  assert.equal(acks[0].id, 'r-halo-1');
  assert.deepEqual(r.controls('retransmit'), []);
  assert.deepEqual(r.controls('failed'), []);
  const replies = r.downlinkFrames().filter((f) => f.type === FRAME_TYPE.REPLY);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].payload.text, 'answer r-halo-1');
});

test('dropping Beat 1 yields CONTROL(retransmit) missing [1]; feeding it again completes the request', async (t) => {
  const r = rig(t);
  const beats = paintRequest(REQ);
  assert.ok(beats.length >= 3, `need >= 3 Beats, got ${beats.length}`);
  // The last Beat's arrival NACKs immediately (0 ms).
  beats.forEach((b) => { if (b.index !== 1) r.feed(b.img); });
  const retx = r.controls('retransmit');
  assert.equal(retx.length, 1);
  assert.deepEqual(retx[0], { kind: 'retransmit', burstId: BURST_ID, round: 1, missing: [1] });
  assert.deepEqual(r.asked, []);
  // The addon replays only Beat 1.
  r.feed(beats[1].img);
  await r.settle();
  assert.deepEqual(r.asked, ['r-halo-1']);
  assert.equal(r.controls('ack').length, 1);
  r.advance(60000);
  assert.equal(r.controls('retransmit').length, 1, 'no further round after completion');
});

test('golden: a multi-Beat burst is reassembled and handed to parseRequest once', async (t) => {
  const r = rig(t);
  const c = golden('context-rizzik4-c2');
  c.beats.forEach((b) => r.feed(loadTga(b.tga)));
  await r.settle();
  // The golden texts use a compact request schema (numeric id, `q`) that today's
  // parseRequest rejects: reaching that rejection exactly once proves reassembly.
  assert.equal(r.invalid(), 1, r.logs.join('\n'));
  assert.deepEqual(r.controls('retransmit'), []);
  r.advance(60000);
  assert.deepEqual(r.controls('failed'), []);
});

test('golden: dropping Beat 1 of a 3-Beat burst NACKs [1]; feeding it completes the burst', async (t) => {
  const r = rig(t);
  const c = golden('context-rizzik4-c2');
  r.feed(loadTga(c.beats[0].tga));
  r.feed(loadTga(c.beats[2].tga));
  assert.deepEqual(r.controls('retransmit'), [{ kind: 'retransmit', burstId: BURST_ID, round: 1, missing: [1] }]);
  assert.equal(r.invalid(), 0, 'not complete yet');
  r.feed(loadTga(c.beats[1].tga));
  assert.equal(r.invalid(), 1, 'reassembled and parsed after Beat 1 came back');
});

test('golden: a single-frame request is routed as a single frame, not as a Beat', async (t) => {
  const r = rig(t);
  r.feed(loadTga(golden('cancel-fizzi4-c2').beats[0].tga));
  await r.settle();
  // Compact schema again (numeric id): rejected by parseRequest, never fed to the Beat machine.
  assert.equal(r.invalid(), 1);
  r.advance(60000);
  assert.deepEqual(r.controls('retransmit'), []);
  assert.deepEqual(r.controls('failed'), []);
});

test('a blind-replayed identical burst never starts a second LLM turn', async (t) => {
  let release;
  const asked = [];
  const r = rig(t, {
    askFn: async (cfg, sys, msgs, req) => {
      asked.push(req.id);
      await new Promise((res) => { release = res; });
      return { text: 'done', model: 'test' };
    },
  });
  const beats = paintRequest(REQ);
  beats.forEach((b) => r.feed(b.img)); // first playback: the turn starts and blocks
  await r.settle();
  beats.forEach((b) => r.feed(b.img)); // blind replay while the turn is active
  await r.settle();
  assert.deepEqual(asked, ['r-halo-1']);
  release();
  await r.settle();
  beats.forEach((b) => r.feed(b.img)); // and once more after the turn is done
  await r.settle();
  assert.deepEqual(asked, ['r-halo-1'], 'never a second turn');
  assert.equal(r.controls('ack').length, 1, 'never a second ack');
  r.advance(60000);
  assert.deepEqual(r.controls('retransmit'), [], 'replayed Beats of a finished burst start no retransmit');
  assert.deepEqual(r.controls('failed'), []);
});

test('a NACK round followed by a full replay (same req.id) still runs exactly one turn', async (t) => {
  const r = rig(t);
  const beats = paintRequest(REQ);
  beats.forEach((b) => { if (b.index !== 1) r.feed(b.img); }); // NACK [1]
  beats.forEach((b) => r.feed(b.img));                           // the addon replays everything
  await r.settle();
  assert.deepEqual(r.asked, ['r-halo-1']);
});

test('a single-frame Cancel is routed to enqueue (cancelled control)', async (t) => {
  const r = rig(t);
  r.feed(paintRequest({ id: 'r-cancel', cancel: true })[0].img);
  await r.settle();
  const cancelled = r.controls('cancelled');
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].id, 'r-cancel');
});

test('a Cancel frame silently discards a partial burst: no stale retransmit or failed', async (t) => {
  const r = rig(t);
  r.feed(paintRequest(REQ)[0].img);
  r.feed(paintRequest({ id: 'r-other', cancel: true })[0].img);
  r.advance(60000);
  assert.deepEqual(r.controls('retransmit'), []);
  assert.deepEqual(r.controls('failed'), []);
});

test('a burst that never completes fails with its burstId after two rounds and reports a problem', async (t) => {
  const r = rig(t);
  r.feed(paintRequest(REQ)[0].img);
  r.advance(60000);
  assert.deepEqual(r.controls('retransmit').map((x) => x.round), [1, 2]);
  const failed = r.controls('failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].burstId, BURST_ID);
  assert.equal(failed[0].errCode, 'unreadable');
  assert.ok(failed[0].failedAt > 1.7e9);
  const problems = r.events.filter((e) => e.type === 'problem');
  assert.equal(problems.length, 1);
  assert.equal(problems[0].errCode, 'unreadable');
  assert.deepEqual(r.asked, []);
});

// A whole burst whose Beats are all readable but whose request is not.
for (const background of [false, true]) {
  test(`a complete but corrupt ${background ? 'background' : 'manual'} burst fails with its burstId and reports ${background ? 'no' : 'one'} problem`, async (t) => {
    const r = rig(t);
    for (const b of paintRequest(REQ, { background, corrupt: true })) r.feed(b.img);
    await r.settle();
    assert.equal(r.invalid(), 1);
    assert.deepEqual(r.controls('failed').map((x) => x.burstId), [BURST_ID]);
    assert.equal(r.events.filter((e) => e.type === 'problem').length, background ? 0 : 1);
    assert.deepEqual(r.asked, []);
  });
}

test('an unreadable frame (attempt 3) reports failed after 750 ms with no burstId; attempts 1-2 do nothing', async (t) => {
  const r = rig(t);
  const bad = damaged(paintRequest(REQ)[0].img);
  r.feed(bad, { seq: 1, attempt: 1 });
  r.feed(bad, { seq: 1, attempt: 2 });
  r.advance(60000);
  assert.deepEqual(r.controls('failed'), []);
  r.feed(bad, { seq: 1, attempt: 3 });
  r.advance(749);
  assert.deepEqual(r.controls('failed'), []);
  r.advance(1);
  const failed = r.controls('failed');
  assert.equal(failed.length, 1);
  assert.ok(!('burstId' in failed[0]));
  assert.equal(failed[0].errCode, 'unreadable');
  assert.equal(r.events.filter((e) => e.type === 'problem').length, 1);
});

test('an occluded Beat 0 does not kill the burst: later Beats within 750 ms cancel the deferred failure', async (t) => {
  const r = rig(t);
  const beats = paintRequest(REQ);
  r.feed(damaged(beats[0].img), { seq: 100, attempt: 3 });
  r.advance(300);
  beats.slice(1).forEach((b) => r.feed(b.img));
  assert.deepEqual(r.controls('failed'), []);
  assert.deepEqual(r.controls('retransmit').map((x) => x.missing), [[0]]);
  r.feed(beats[0].img);
  await r.settle();
  assert.deepEqual(r.asked, ['r-halo-1']);
  assert.deepEqual(r.controls('failed'), []);
});

test('unreadable frames during an active burst are ignored (the burst deadlines cover them)', async (t) => {
  const r = rig(t);
  const beats = paintRequest(REQ);
  r.feed(beats[0].img);
  r.feed(damaged(beats[1].img), { seq: 50, attempt: 3 });
  r.advance(749);
  assert.deepEqual(r.controls('failed'), []);
});

test('the per-seq dedup stays: a handled seq is ignored on later attempts', async (t) => {
  const r = rig(t);
  const cancel = paintRequest({ id: 'r-c', cancel: true })[0].img;
  r.feed(cancel, { seq: 7, attempt: 1 });
  r.feed(damaged(cancel), { seq: 7, attempt: 3 }); // a bad late grab of the same appearance
  r.advance(60000);
  assert.deepEqual(r.controls('failed'), [], 'a done seq must not turn into an unreadable report');
});

test('a legacy Obsidian strip frame still routes straight to enqueue', async (t) => {
  const r = rig(t);
  r.feed(legacyStripImage(JSON.stringify({ id: 'r-legacy', question: 'hello' })));
  await r.settle();
  assert.deepEqual(r.asked, ['r-legacy']);
  assert.equal(r.controls('ack').length, 1);
});

test('an unreadable legacy strip at attempt 3 reports failure through the same deferral', async (t) => {
  const r = rig(t);
  const img = legacyStripImage(JSON.stringify({ id: 'r-legacy2', question: 'hello' }));
  // Wipe the data rows: ruler and calibration stay, the frame is destroyed.
  for (let y = 12; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 3;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = 200;
    }
  }
  r.feed(img, { seq: 3, attempt: 3 });
  r.advance(749);
  assert.deepEqual(r.controls('failed'), []);
  r.advance(1);
  const failed = r.controls('failed');
  assert.equal(failed.length, 1);
  assert.ok(!('burstId' in failed[0]));
});
