// scripts/smoke-windows.mjs runs the built exe on a Windows desktop (CI only), but its edition
// handling can be checked offline: the frames it builds must carry the Next edition's magic,
// and it must not hard-code the upstream names again (it broke once, when d29ec61 isolated
// the identity and nobody updated the smoke script).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRAME_MAGIC } from '../src/identity.js';
import { decodeGrid } from '../src/uplink/grid.js';
import { createAssembler } from '../src/uplink/voice-inbox.js';
import {
  haloWindowImage, legacyStripImage, loadGoldenHalo, parseElevation, toBmp, uplinkFrame, voiceMessage,
} from '../scripts/smoke-support.mjs';

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const REQ = { id: 'smoke-1', question: 'Hello', lang: 'en', context: { zone: 'Stormwind City' }, history: [] };

test('smoke frames carry the edition magic', () => {
  assert.equal(uplinkFrame(REQ).toString('latin1', 0, 4), FRAME_MAGIC);
});

test('the smoke voice message is read by the companion voice inbox', () => {
  const payload = createAssembler().add(voiceMessage(REQ.id, uplinkFrame(REQ)));
  assert.deepEqual(JSON.parse(payload.toString('utf8')), REQ);
});

test('the smoke legacy strip decodes through decodeGrid (self-checked) and is a BMP', () => {
  const img = legacyStripImage(REQ);
  assert.deepEqual(JSON.parse(decodeGrid(img).toString('utf8')), REQ);
  const bmp = toBmp(img);
  assert.equal(bmp.toString('latin1', 0, 2), 'BM');
  assert.equal(bmp.readInt32LE(22), -img.height);
});

test('the smoke Rune Halo window decodes to the golden bytes', () => {
  const golden = loadGoldenHalo();
  const img = haloWindowImage(golden);
  assert.ok(img.width > golden.crop.width && img.height > golden.crop.height);
  assert.deepEqual(decodeGrid(img), golden.payload);
  assert.equal(golden.payload.toString('utf8'), golden.text);
});

test('elevation is read from the integrity level of the token', () => {
  assert.equal(parseElevation('"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288","Mandatory group, Enabled by default, Enabled group"'), true);
  assert.equal(parseElevation('"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192","Mandatory group, Enabled by default, Enabled group"'), false);
  assert.equal(parseElevation(''), false);
});

test('smoke-windows.mjs and its helper do not hard-code another edition\'s names', () => {
  for (const file of ['smoke-windows.mjs', 'smoke-support.mjs']) {
    const lines = fs.readFileSync(path.join(SCRIPTS, file), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      // FAIC_* are environment variables the app still reads (config.js envVar); comments may name them.
      const code = line.replace(/\/\/.*$/, '').replace(/FAIC_[A-Z_]+/g, '');
      assert.doesNotMatch(code, /FAIC|AZIA/, `${file}:${i + 1} hard-codes an upstream frame magic or prefix: ${line.trim()}`);
      assert.doesNotMatch(code, /['"`/\\]ForeverAICompanion(?!Capture|Next)/, `${file}:${i + 1} hard-codes the upstream app/addon/voice name: ${line.trim()}`);
      assert.doesNotMatch(code, /ForeverAICompanion\.exe|ForeverAICompanion\*/, `${file}:${i + 1} hard-codes the upstream exe or voice name: ${line.trim()}`);
    });
  }
});
