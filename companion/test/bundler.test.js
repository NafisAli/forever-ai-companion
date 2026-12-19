// Tests for recursive, binary-safe addon bundling and installation:
//   - companion/src/assets.js (`addonFiles`)
//   - companion/src/install.js (`writeAddonFiles`)
//   - companion/scripts/bundle.js (`serializeEmbeddedAddonFiles`)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { ADDON_NAME, wowPaths } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { writeAddonFiles } from '../src/install.js';
import { serializeEmbeddedAddonFiles } from '../scripts/bundle.js';

const tmp = (prefix = 'faic-bundle-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('addonFiles() recursively collects subfolders, transforms root .toc, preserves binary Buffers, and excludes slots/', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const binaryTga = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const write = (rel, content) => {
    const dest = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  };

  write('ForeverAICompanion.toc', '## Title: Old\n## Author: Old\n## Version: 1.13.1\n## SavedVariables: Old_DB\n## AddonCompartmentFunc: Old_Toggle\ntransport\\Live.lua\n');
  write('core/Core.lua', 'local _, ns = ...\n');
  write('transport/DownlinkCodec.lua', 'local codec = true\n');
  write('transport/Live.lua', 'local live = true\n');
  write('assets/halo.tga', binaryTga);
  write('ui/doc.xml', '<Ui/>\n');
  write('.DS_Store', 'junk');
  write('slots/sentinel.ttf', 'should-not-bundle');
  write('slots/0/0001.ttf', 'should-not-bundle');
  write('slots/g2/0/0001.ttf', 'should-not-bundle');
  write('nested/slots/secret.lua', 'should-not-bundle');

  const files = addonFiles(dir);
  assert.equal('ForeverAICompanion.toc' in files, false);
  assert.equal(typeof files[`${ADDON_NAME}.toc`], 'string');
  assert.equal(typeof files['core/Core.lua'], 'string');
  assert.equal(typeof files['transport/DownlinkCodec.lua'], 'string');
  assert.equal(typeof files['transport/Live.lua'], 'string');
  assert.equal(typeof files['ui/doc.xml'], 'string');
  assert.equal(Buffer.isBuffer(files['assets/halo.tga']), true);
  assert.equal(files['assets/halo.tga'].equals(binaryTga), true, 'exact binary bytes preserved');
  assert.equal('.DS_Store' in files, false);
  for (const key of Object.keys(files)) {
    assert.equal(key.toLowerCase().includes('slots/'), false, `unexpected slots entry: ${key}`);
  }

  // Real repo ADDON_SRC includes transport/DownlinkCodec.lua and transport/Live.lua.
  const repoFiles = addonFiles();
  assert.equal(typeof repoFiles['transport/DownlinkCodec.lua'], 'string');
  assert.equal(typeof repoFiles['transport/Live.lua'], 'string');
  assert.equal(typeof repoFiles[`${ADDON_NAME}.toc`], 'string');
});

test('writeAddonFiles() preserves subfolders and exact binary bytes while excluding slots/ and path traversal', (t) => {
  const root = tmp('faic-write-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const p = wowPaths(wowDir);

  // Pre-seed a live slot file that must NEVER be touched by writeAddonFiles().
  fs.mkdirSync(path.dirname(p.downlinkSlot(1)), { recursive: true });
  fs.writeFileSync(p.downlinkSlot(1), Buffer.from([1, 2, 3, 4]));

  const binaryBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i));
  writeAddonFiles(wowDir, {
    [`${ADDON_NAME}.toc`]: '## Version: 1.13.1\n',
    'transport/Live.lua': 'return 1\n',
    'assets/rune.tga': binaryBytes,
    'slots/sentinel.ttf': 'overwrite-attempt',
    'slots/0/0001.ttf': 'overwrite-attempt',
    'slots/g2/0/0001.ttf': 'overwrite-attempt',
    '../escape.txt': 'escape-attempt',
    '/abs.txt': 'abs-attempt',
  });

  assert.equal(fs.readFileSync(path.join(p.addonDir, 'transport', 'Live.lua'), 'utf8'), 'return 1\n');
  assert.equal(fs.readFileSync(path.join(p.addonDir, 'assets', 'rune.tga')).equals(binaryBytes), true);
  assert.deepEqual(fs.readFileSync(p.downlinkSlot(1)), Buffer.from([1, 2, 3, 4]), 'live slot untouched');
  assert.equal(fs.existsSync(p.sentinelFont), false);
  assert.equal(fs.existsSync(p.downlinkSlot(1, 2)), false);
  assert.equal(fs.existsSync(path.join(p.addons, 'escape.txt')), false);
});

test('bundle.js serializeEmbeddedAddonFiles() round-trips binary Buffers via base64 and strips slots/', () => {
  const binaryTga = Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 37) & 0xFF));
  const code = serializeEmbeddedAddonFiles({
    [`${ADDON_NAME}.toc`]: '## Interface: 16001\n',
    'transport/DownlinkCodec.lua': 'local x = "ñandú"\n',
    'assets/capstone.tga': binaryTga,
    'slots/0/0001.ttf': Buffer.from([0xAA, 0xBB]),
    '../bad.lua': 'bad',
  });

  // Transform ESM `export const` to plain `const` and evaluate in a sandboxed VM context.
  const runnable = code.replace('export const addonFiles =', 'const addonFiles =') + '\naddonFiles();';
  const result = vm.runInNewContext(runnable, { Buffer });

  assert.equal(result[`${ADDON_NAME}.toc`], '## Interface: 16001\n');
  assert.equal(result['transport/DownlinkCodec.lua'], 'local x = "ñandú"\n');
  assert.equal(Buffer.isBuffer(result['assets/capstone.tga']), true);
  assert.equal(result['assets/capstone.tga'].equals(binaryTga), true);
  assert.equal('slots/0/0001.ttf' in result, false);
  assert.equal('../bad.lua' in result, false);
});
