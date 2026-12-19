// Fork edition isolation & migration invariants:
// - ForeverAICompanionNext maps addon/ForeverAICompanion/ -> ForeverAICompanionNext/ at bundle/install time
// - Never deletes or overwrites co-installed upstream ForeverAICompanion, S01..S50, sig/, or AzerothIA*
// - Wire framing isolates FAIN from upstream FAIC (decodeGrid silently returns null for FAIC grids)
// - Legacy migrate.js helpers stay functional for reference / upstream extraction
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADDON_NAME, LEGACY_NAME, envVar, loadConfig, wowPaths } from '../src/config.js';
import { ADDON_COMPARTMENT_FUNC, ADDON_SAVED_VARS, DISPLAY_NAME, FRAME_MAGIC } from '../src/identity.js';
import { createDownlink, decodeSlotFont } from '../src/downlink/pool.js';
import {
  bundledAddonVersion, ensureAddon, finishLegacyMigration, hasLegacyAddon, install, installedAddonVersion,
  isAddonInstalled, uninstall, writeAddonFiles,
} from '../src/install.js';
import {
  DATA_MIGRATED_MARK, LEGACY_VOICE_DLL, SAVED_VARIABLE_RENAMES, SV_COPY_MARK, migrateDataDir, migrateSavedVariables,
  removeLegacyInstallDir, tidyLegacyDataDir,
} from '../src/migrate.js';
import { addonFiles } from '../src/assets.js';
import { decodeGrid, parseFrame } from '../src/uplink/grid.js';
import { renderGrid, runLua } from './helpers.js';

const OLD_DB = `${LEGACY_NAME}_DB`;
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const write = (file, content, enc) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content, enc); };
const ago = (file, seconds) => { const t = new Date(Date.now() - seconds * 1000); fs.utimesSync(file, t, t); };

const oldSaved = (answer) => `\n${OLD_DB} = {\n\t["chats"] = {\n\t\t{\n\t\t\t["title"] = "Misión ñandú",\n\t\t\t["answer"] = "${answer}",\n\t\t},\n\t},\n\t["${OLD_DB}"] = "a string that only looks like the name",\n\t["button"] = {\n\t\t["shown"] = true,\n\t},\n}\n`;

const readNew = (file) => runLua(`
  assert(load(SV))()
  local db = assert(${ADDON_SAVED_VARS}, "variable not renamed")
  RESULT = db.chats[1].title .. "|" .. db.chats[1].answer .. "|" .. tostring(db.button.shown) .. "|" .. tostring(${OLD_DB})`,
{ SV: fs.readFileSync(file, 'utf8') }, []);

function fakeWtf() {
  const wow = tmp('faic-wtf-');
  const account = path.join(wow, 'WTF', 'Account', 'MYACCOUNT');
  const files = {
    account: path.join(account, 'SavedVariables', `${LEGACY_NAME}.lua`),
    character: path.join(account, 'Forever', 'Thoradin', 'SavedVariables', `${LEGACY_NAME}.lua`),
    saved: path.join(account, 'Forever', 'Lyra', 'SavedVariables', `${LEGACY_NAME}.lua`),
  };
  write(files.account, oldSaved('hola'), 'utf8');
  write(files.character, oldSaved('per character'), 'utf8');
  write(files.saved, oldSaved('old'), 'utf8');
  write(path.join(path.dirname(files.saved), `${ADDON_NAME}.lua`), `\n${ADDON_SAVED_VARS} = {\n}\n`);
  write(path.join(account, 'SavedVariables', 'Details.lua'), `\n${OLD_DB} = 1\n`);
  return { wow, files, newFile: (f) => path.join(path.dirname(f), `${ADDON_NAME}.lua`) };
}

test('emitted fork .toc maps title, saved variables, and compartment global to ForeverAICompanionNext', () => {
  const files = addonFiles();
  assert.ok(!('ForeverAICompanion.toc' in files), 'source .toc is renamed to fork addon name');
  const toc = files[`${ADDON_NAME}.toc`];
  assert.ok(toc, `expected ${ADDON_NAME}.toc`);
  const declared = [...toc.matchAll(/^## SavedVariables(?:PerCharacter)?:\s*(.+)$/gm)].flatMap((m) => m[1].split(',').map((s) => s.trim()));
  assert.deepEqual(declared, [ADDON_SAVED_VARS]);
  assert.deepEqual(Object.values(SAVED_VARIABLE_RENAMES).sort(), declared.sort());
  assert.match(toc, new RegExp(`^## Title: ${DISPLAY_NAME}$`, 'm'));
  assert.match(toc, new RegExp(`^## AddonCompartmentFunc: ${ADDON_COMPARTMENT_FUNC}$`, 'm'));
});

test('saved variables helper handles UTF-8 BOM and copies without overwriting existing files', (t) => {
  const wow = tmp('faic-bom-');
  t.after(() => fs.rmSync(wow, { recursive: true, force: true }));
  const old = path.join(wow, 'WTF', 'Account', 'ACC', 'SavedVariables', `${LEGACY_NAME}.lua`);
  write(old, `﻿${OLD_DB} = {\n\t["chats"] = {\n\t\t{\n\t\t\t["title"] = "Mazmorras ñandú",\n\t\t\t["answer"] = "sí",\n\t\t},\n\t},\n\t["button"] = {\n\t\t["shown"] = true,\n\t},\n}\n`, 'utf8');
  assert.equal(migrateSavedVariables(wow).length, 1);
  const copy = path.join(path.dirname(old), `${ADDON_NAME}.lua`);
  assert.ok(!fs.readFileSync(copy, 'utf8').includes('﻿'), 'no byte order mark left in the middle of the file');
  assert.equal(readNew(copy), 'Mazmorras ñandú|sí|true|nil');
});

test('saved variables helper copies account and character files cleanly', () => {
  const { wow, files, newFile } = fakeWtf();
  try {
    const written = migrateSavedVariables(wow);
    assert.deepEqual(written.sort(), [newFile(files.account), newFile(files.character)].sort());
    for (const [f, answer] of [[files.account, 'hola'], [files.character, 'per character']]) {
      const text = fs.readFileSync(newFile(f), 'utf8');
      assert.ok(text.startsWith(SV_COPY_MARK));
      assert.match(text, new RegExp(`^${ADDON_SAVED_VARS} = \\{`, 'm'));
      assert.equal(readNew(newFile(f)), `Misión ñandú|${answer}|true|nil`, 'same data, accents intact, old global gone');
      assert.ok(text.includes(`["${OLD_DB}"] = "a string`), 'only top-level assignments are renamed');
      assert.ok(fs.existsSync(f), 'the old file stays as a backup');
    }
    assert.equal(fs.readFileSync(newFile(files.saved), 'utf8'), `\n${ADDON_SAVED_VARS} = {\n}\n`, 'never overwrites the game\'s own file');
    assert.deepEqual(migrateSavedVariables(wow), []);

    ago(newFile(files.account), 60);
    write(files.account, oldSaved('newer chat'), 'utf8');
    assert.deepEqual(migrateSavedVariables(wow), [newFile(files.account)]);
    assert.equal(readNew(newFile(files.account)), 'Misión ñandú|newer chat|true|nil');

    write(newFile(files.character), `\n${ADDON_SAVED_VARS} = {\n["x"] = 1,\n}\n`);
    ago(newFile(files.character), 60);
    write(files.character, oldSaved('stale'), 'utf8');
    assert.deepEqual(migrateSavedVariables(wow), []);
  } finally {
    fs.rmSync(wow, { recursive: true, force: true });
  }
});

test('fork install, live update, and uninstall coexist safely with upstream addon folders', () => {
  const wow = tmp('faic-parallel-');
  const dataDir = tmp('faic-state-');
  const stateFile = path.join(dataDir, 'state.json');
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir: wow };
  const fork = wowPaths(wow);
  const upstream = wowPaths(wow, 'ForeverAICompanion');
  const old = wowPaths(wow, LEGACY_NAME);
  try {
    // Co-installed upstream addon with mailbox folders and sig/ + AzerothIA leftovers.
    write(path.join(upstream.addonDir, 'ForeverAICompanion.toc'), '## Interface: 16001\n## Version: 1.13.1\n');
    write(path.join(upstream.sigDir, 'ok.wav'), 'RIFF');
    for (let i = 1; i <= 3; i++) {
      write(path.join(upstream.slotDir(i), 'Inbox.lua'), 'ForeverAICompanion_Inbox = {}\n');
    }
    write(path.join(old.addonDir, `${LEGACY_NAME}.toc`), '## Interface: 16001\n## Version: 1.7.0\n');

    // Fork does not treat upstream folders as legacy migration triggers.
    assert.equal(hasLegacyAddon(wow), false);
    assert.equal(installedAddonVersion(wow), null);
    assert.equal(isAddonInstalled(wow, { poolSize: 10 }), false);
    assert.equal(ensureAddon(cfg, { wowDir: wow, wowRunning: false, poolSize: 10, stateFile }), false);

    // Explicit fork install creates ForeverAICompanionNext/ + slots/ without touching upstream.
    install(cfg, { wowDir: wow, wowRunning: false, poolSize: 10, stateFile, log: () => {} });
    assert.ok(isAddonInstalled(wow, { poolSize: 10 }));
    assert.equal(installedAddonVersion(wow), bundledAddonVersion());
    assert.match(installedAddonVersion(wow), /^\d+\.\d+\.\d+$/);
    assert.ok(fs.existsSync(fork.sentinelFont) && fs.statSync(fork.sentinelFont).size > 0);
    assert.ok(fs.existsSync(fork.downlinkSlot(10)));

    // Live Lua-only update never truncates active slots/.
    const dl = createDownlink({ wowDir: wow, stateFile, poolSize: 10 });
    dl.sendReply({ id: 'q1', ok: true, text: 'hola' });
    const liveSlotSize = fs.statSync(fork.downlinkSlot(1)).size;
    assert.ok(liveSlotSize > 0);
    writeAddonFiles(wow);
    assert.equal(fs.statSync(fork.downlinkSlot(1)).size, liveSlotSize, 'writeAddonFiles must never touch slots/');
    assert.equal(decodeSlotFont(fs.readFileSync(fork.downlinkSlot(1))).payload.text, 'hola');

    // finishLegacyMigration & uninstall leave upstream completely untouched.
    assert.equal(finishLegacyMigration(wow, { wowRunning: false }), true);
    uninstall(cfg, wow);
    assert.ok(!fs.existsSync(fork.addonDir), 'fork addon folder removed');
    assert.ok(fs.existsSync(path.join(upstream.addonDir, 'ForeverAICompanion.toc')), 'upstream addon untouched');
    assert.ok(fs.existsSync(upstream.slotDir(1)) && fs.existsSync(upstream.sigDir), 'upstream mailbox/sig untouched');
    assert.ok(fs.existsSync(old.addonDir), 'legacy folder untouched');
  } finally {
    fs.rmSync(wow, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the app data folder moves to the new name without losing or overwriting anything', () => {
  const root = tmp('faic-data-');
  const oldDir = path.join(root, LEGACY_NAME);
  const newDir = path.join(root, ADDON_NAME);
  try {
    write(path.join(oldDir, 'config.json'), '{"keys":{"claude":"sk-test"}}');
    write(path.join(oldDir, 'knowledge', 'notes.md'), 'mine');
    write(path.join(oldDir, `${LEGACY_NAME.toLowerCase()}.log`), 'old log');
    write(path.join(oldDir, `${LEGACY_NAME}Tts.cs`), '// old source');
    assert.equal(migrateDataDir(oldDir, newDir), 'moved');
    assert.ok(!fs.existsSync(oldDir));
    assert.equal(fs.readFileSync(path.join(newDir, 'config.json'), 'utf8'), '{"keys":{"claude":"sk-test"}}');
    assert.equal(fs.readFileSync(path.join(newDir, 'knowledge', 'notes.md'), 'utf8'), 'mine');
    assert.equal(fs.readFileSync(path.join(newDir, 'forever-ai-companion.log.old'), 'utf8'), 'old log');
    assert.deepEqual(fs.readdirSync(newDir).filter((n) => n.toLowerCase().includes(LEGACY_NAME.toLowerCase())), []);
    assert.ok(fs.existsSync(path.join(newDir, DATA_MIGRATED_MARK)));

    write(path.join(oldDir, 'tts-inbox', '1.txt'), `${FRAME_MAGIC}:x:1/1:AAAA`);
    write(path.join(oldDir, 'tts-engine.log'), 'engine');
    assert.equal(migrateDataDir(oldDir, newDir), 'none');
    assert.ok(!fs.existsSync(path.join(newDir, 'tts-inbox', '1.txt')));
    tidyLegacyDataDir(oldDir);
    assert.ok(fs.existsSync(path.join(oldDir, 'tts-inbox', '1.txt')), 'unread message kept');
    fs.rmSync(path.join(oldDir, 'tts-inbox', '1.txt'));
    assert.equal(tidyLegacyDataDir(oldDir), true);
    assert.ok(!fs.existsSync(oldDir));

    fs.rmSync(path.join(newDir, DATA_MIGRATED_MARK));
    write(path.join(oldDir, 'config.json'), '{"old":true}');
    write(path.join(oldDir, 'state.json'), '{"nextSig":7}');
    write(path.join(oldDir, 'guide', 'g.md'), 'guide');
    write(path.join(oldDir, 'tts-inbox', '2.txt'), 'x');
    assert.equal(migrateDataDir(oldDir, newDir), 'merged');
    assert.equal(fs.readFileSync(path.join(newDir, 'config.json'), 'utf8'), '{"keys":{"claude":"sk-test"}}');
    assert.equal(fs.readFileSync(path.join(newDir, 'state.json'), 'utf8'), '{"nextSig":7}');
    assert.equal(fs.readFileSync(path.join(newDir, 'guide', 'g.md'), 'utf8'), 'guide');
    assert.ok(!fs.existsSync(path.join(newDir, 'tts-inbox', '2.txt')));
    assert.ok(fs.existsSync(path.join(oldDir, 'config.json')), 'copying leaves the old folder');
    assert.equal(migrateDataDir(oldDir, newDir), 'none', 'only once');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the old install folder goes, except the voice DLL while Windows still uses it', () => {
  const dir = path.join(tmp('faic-programs-'), LEGACY_NAME);
  try {
    write(path.join(dir, 'ForeverAICompanion.exe'), 'exe');
    write(path.join(dir, `${LEGACY_NAME}.exe`), 'first exe');
    write(path.join(dir, 'ForeverAICompanionTray.exe'), 'tray');
    write(path.join(dir, LEGACY_VOICE_DLL), 'dll');
    write(path.join(dir, `${LEGACY_VOICE_DLL}.source-sha256`), 'hash');
    assert.equal(removeLegacyInstallDir(dir, { keepVoiceDll: true }), false);
    assert.deepEqual(fs.readdirSync(dir), [LEGACY_VOICE_DLL]);
    assert.equal(removeLegacyInstallDir(dir), true);
    assert.ok(!fs.existsSync(dir));
    assert.equal(removeLegacyInstallDir(dir), true, 'nothing to do');
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('FAIN frames decode cleanly while upstream FAIC grids are silently ignored', () => {
  const frame = Buffer.from(runLua('RESULT = ns.Voice.Base64(ns.Uplink.Frame(J))', { J: '{"id":"x"}' }, ['core/Json.lua', 'transport/Uplink.lua', 'transport/Voice.lua']), 'base64');
  assert.equal(frame.toString('latin1', 0, 4), FRAME_MAGIC);
  assert.equal(parseFrame(frame).toString(), '{"id":"x"}');
  for (const foreign of ['FAIC', 'AZIA', 'XXXX']) {
    const other = Buffer.from(frame);
    other.write(foreign, 0, 'latin1');
    assert.throws(() => parseFrame(other), `parseFrame rejects ${foreign}`);
  }

  // Pixel Strip carrying upstream FAIC magic returns null (not GridUnreadableError) so both companions can stay open.
  const out = runLua(`
    ns.Uplink.MAGIC = "FAIC"
    local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame('{"id":"up"}'), 120)
    RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")
  `);
  const [W, H, ...cells] = out.split(',').map(Number);
  assert.equal(decodeGrid(renderGrid(W, H, cells, { pitch: 6 })), null, 'upstream FAIC Pixel Strip ignored silently');

  const saved = { ...process.env };
  try {
    delete process.env.FAIC_PROVIDER;
    process.env.AZIA_PROVIDER = 'echo-old';
    assert.equal(envVar('PROVIDER'), 'echo-old');
    process.env.FAIC_PROVIDER = 'echo-new';
    assert.equal(envVar('PROVIDER'), 'echo-new');
  } finally {
    for (const k of ['FAIC_PROVIDER', 'AZIA_PROVIDER']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  }
});
