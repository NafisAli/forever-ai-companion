// Tests for recursive, binary-safe addon bundling and installation:
//   - companion/src/assets.js (`addonFiles`)
//   - companion/src/install.js (`writeAddonFiles`, `pruneStaleAddonFiles`)
//   - companion/scripts/bundle.js (`serializeEmbeddedAddonFiles`)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { inflateSync } from 'node:zlib';
import { ADDON_NAME, loadConfig, wowPaths } from '../src/config.js';
import { addonFiles } from '../src/assets.js';
import { ensureAddon, install, pruneStaleAddonFiles, writeAddonFiles } from '../src/install.js';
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

// Seeds an installed addon folder the way a pre-reorganisation install looked:
// stale root copies of files that now live in core/ and transport/.
function seedStaleInstall(p) {
  const w = (rel, content) => {
    const dest = path.join(p.addonDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  };
  w('Core.lua', 'stale');
  w('Uplink.lua', 'stale');
  w('ui/Old.xml', '<Ui/>');
  w('ui/Window.lua', 'still bundled');
  w('retired/Gone.lua', 'stale');
  w('retired/deeper/Gone.xml', '<Ui/>');
  w('assets/keep.tga', 'binary-ish');
  w('NOTES.txt', 'not lua or xml');
  w('slots/stale.lua', 'live slot content');
  w('Slots/0/0001.ttf', 'live slot content');
  w('slots/keep/Odd.xml', '<Ui/>');
}

const BUNDLE = {
  [`${ADDON_NAME}.toc`]: '## Version: 2.0.0\ncore\\Core.lua\n',
  'core/Core.lua': 'new core\n',
  'transport/Uplink.lua': 'new uplink\n',
  'ui/Window.lua': 'window\n',
};

test('pruneStaleAddonFiles() removes stale .lua/.xml and empty folders but never slots/, non-lua files, or the bundle', (t) => {
  const root = tmp('faic-prune-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const p = wowPaths(wowDir);
  seedStaleInstall(p);
  writeAddonFiles(wowDir, BUNDLE);
  const outside = path.join(root, 'outside.lua');
  fs.writeFileSync(outside, 'not in addon folder');

  const removed = pruneStaleAddonFiles(wowDir, BUNDLE);

  const at = (...parts) => path.join(p.addonDir, ...parts);
  assert.equal(fs.existsSync(at('Core.lua')), false, 'stale root Core.lua removed');
  assert.equal(fs.existsSync(at('Uplink.lua')), false, 'stale root Uplink.lua removed');
  assert.equal(fs.existsSync(at('ui', 'Old.xml')), false);
  assert.equal(fs.existsSync(at('retired')), false, 'directories left empty are removed');
  assert.equal(removed.length, 5);
  assert.equal(fs.readFileSync(at('core', 'Core.lua'), 'utf8'), 'new core\n', 'bundled files survive');
  assert.equal(fs.readFileSync(at('ui', 'Window.lua'), 'utf8'), 'window\n');
  assert.equal(fs.existsSync(at(`${ADDON_NAME}.toc`)), true);
  assert.equal(fs.readFileSync(at('NOTES.txt'), 'utf8'), 'not lua or xml', 'non-lua/xml file survives');
  assert.equal(fs.readFileSync(at('assets', 'keep.tga'), 'utf8'), 'binary-ish');
  assert.equal(fs.readFileSync(at('slots', 'stale.lua'), 'utf8'), 'live slot content', 'slots/ untouched');
  assert.equal(fs.existsSync(at('slots', 'keep', 'Odd.xml')), true);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'not in addon folder', 'nothing outside the addon folder is touched');

  assert.deepEqual(pruneStaleAddonFiles(wowDir, BUNDLE), [], 'a second run finds nothing to remove');
});

test('pruneStaleAddonFiles() never follows symlinks out of the addon folder', (t) => {
  const root = tmp('faic-prune-link-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wowDir = path.join(root, '_forever_');
  const p = wowPaths(wowDir);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'Victim.lua'), 'keep me');
  fs.mkdirSync(p.addonDir, { recursive: true });
  try {
    fs.symlinkSync(elsewhere, path.join(p.addonDir, 'link'), 'junction');
  } catch {
    t.skip('cannot create a directory link on this machine');
    return;
  }

  pruneStaleAddonFiles(wowDir, BUNDLE);

  assert.equal(fs.readFileSync(path.join(elsewhere, 'Victim.lua'), 'utf8'), 'keep me');
});

test('install() and the ensureAddon() update branch prune stale root files left by older layouts', (t) => {
  const root = tmp('faic-prune-install-');
  const dataDir = tmp('faic-prune-state-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const wowDir = path.join(root, '_forever_');
  const p = wowPaths(wowDir);
  const stateFile = path.join(dataDir, 'state.json');
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir };
  const opts = { wowDir, wowRunning: false, poolSize: 10, stateFile, log: () => {} };
  seedStaleInstall(p);

  install(cfg, { ...opts, files: BUNDLE });
  assert.equal(fs.existsSync(path.join(p.addonDir, 'Core.lua')), false, 'install() prunes');
  assert.equal(fs.existsSync(path.join(p.addonDir, 'core', 'Core.lua')), true);
  assert.equal(fs.readFileSync(path.join(p.addonDir, 'slots', 'stale.lua'), 'utf8'), 'live slot content');

  // A newer bundle updates in place and prunes what the previous layout left behind.
  fs.writeFileSync(path.join(p.addonDir, 'Uplink.lua'), 'stale again');
  const newer = { ...BUNDLE, [`${ADDON_NAME}.toc`]: '## Version: 2.0.1\n' };
  assert.equal(ensureAddon(cfg, { ...opts, files: newer }), true);
  assert.equal(fs.existsSync(path.join(p.addonDir, 'Uplink.lua')), false, 'ensureAddon() update prunes');
  assert.equal(fs.existsSync(path.join(p.addonDir, 'transport', 'Uplink.lua')), true);

  // A partial file map (no toc) is never treated as the full bundle.
  fs.writeFileSync(path.join(p.addonDir, 'Core.lua'), 'must survive a partial install');
  install(cfg, { ...opts, files: { 'ui/Window.lua': 'x\n' } });
  assert.equal(fs.existsSync(path.join(p.addonDir, 'Core.lua')), true, 'partial maps do not prune');
});

test('bundle.js serializeEmbeddedAddonFiles() round-trips deflated binary Buffers and strips slots/', () => {
  const binaryTga = Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 37) & 0xFF));
  const flatTga = Buffer.alloc(64 * 1024, 7);
  const code = serializeEmbeddedAddonFiles({
    [`${ADDON_NAME}.toc`]: '## Interface: 16001\n',
    'transport/DownlinkCodec.lua': 'local x = "ñandú"\n',
    'assets/capstone.tga': binaryTga,
    'assets/sheet.tga': flatTga,
    'slots/0/0001.ttf': Buffer.from([0xAA, 0xBB]),
    '../bad.lua': 'bad',
  });

  // Transform ESM `export const` to plain `const` and evaluate in a sandboxed VM context.
  const runnable = code.replace('export const addonFiles =', 'const addonFiles =') + '\naddonFiles();';
  const result = vm.runInNewContext(runnable, { Buffer, inflateSync });

  assert.equal(result[`${ADDON_NAME}.toc`], '## Interface: 16001\n');
  assert.equal(result['transport/DownlinkCodec.lua'], 'local x = "ñandú"\n');
  assert.equal(Buffer.isBuffer(result['assets/capstone.tga']), true);
  assert.equal(result['assets/capstone.tga'].equals(binaryTga), true);
  assert.equal(result['assets/sheet.tga'].equals(flatTga), true);
  assert.ok(code.length < 4096, 'large flat textures are embedded compressed');
  assert.equal('slots/0/0001.ttf' in result, false);
  assert.equal('../bad.lua' in result, false);
});
