// The app's brain: owns the config, the watcher and the activity log, and
// implements every action the window can trigger.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EFFORTS, PRESETS, ROOT, env, canSearch, presetEffort, presetFieldNotesTip, envVar, loadConfig, readUserConfig, saveConfig } from '../config.js';
import {
  DISPLAY_NAME, EDITION, EDITION_BADGE, LEGACY_MIGRATION_ENABLED, UPSTREAM_UPDATER_ENABLED,
  displayVersion, readDevBuildInfo,
} from '../identity.js';
import { startBeacon } from '../downlink/beacon.js';
import { findWowDirs as defaultFindWowDirs, isWowRunning, isWowRunningAsync, normalizeWowDir } from '../detect.js';
import { createDownlink } from '../downlink/pool.js';
import {
  bundledAddonVersion, ensureAddon, finishLegacyMigration, hasLegacyAddon, install, installedAddonVersion, isAddonInstalled,
  uninstall as uninstallAddon,
} from '../install.js';
import { normalizeStateKey } from '../downlink/state.js';
import { knowledgeReadme, sampleContext } from '../assets.js';
import { splitSummary } from '../context/summary.js';
import { DEFAULT_PERSONA, buildMessages, buildSystem, cleanAnswer, loadKnowledge, plainAnswer } from '../context/prompt.js';
import modelCatalog from '../models/catalog.js';
import { IN_GAME_EFFORT_PRESETS, buildStatusEffort, isInGameEffortPreset } from '../models/effort.js';
import { resolveDiscoveryContext } from '../models/discovery.js';
import { setModelRepairHook, setModelRepairLog, modelRepairNotice } from '../models/repair.js';
import { ask, closeProviderSessions, getCompanionMemory, sandboxDir } from '../providers/index.js';
import { loadContextCache } from '../context/cache.js';
import { startWatcher } from '../uplink/watcher.js';
import { DEFAULT_CLI_ADAPTERS } from './cli-adapters.js';
import { ttsEngineSource } from '../assets.js';
import {
  ENGINE_DLL, compileEngine, installVoiceMachineWide, isLegacyEngineRegistered, isLegacyVoiceVisible, isVoiceVisible,
  machineEngineState, uninstallVoiceMachineWide,
} from '../uplink/tts-voice.js';
import { removeLegacyInstallDir } from '../migrate.js';
import { disableMacVoice, enableMacVoice, macVoiceStatus, removeMacVoice, requestScreenAccess } from '../platform/macos/mac-voice.js';
import { installMacUpdate } from '../platform/macos/mac-update.js';
import { removeKeychainKey } from '../secrets.js';
import * as sys from './system.js';
import { err, getAppLang, setAppLang, t } from '../i18n.js';
import { createForeverAlmanac } from '../context/almanac.js';
import { resolveCharKey } from '../context/compactor.js';
import { getUsageLedger, setUsageAppVersion } from '../usage/index.js';
import { createUpdater } from '../updater.js';
import { addRecentQuestion } from './recent-questions.js';

export const VERSION = '2.2.1';
setUsageAppVersion(VERSION);

// Where the silent voice's DLL lives (it is loaded by the game while in use).
// Only programs running as the player load this copy (per-user registration);
// elevated ones load an admin-only copy under Program Files (see tts-voice.js).
const voiceDll = () => path.join(sys.isPackaged() ? sys.installDir() : env.dataDir, ENGINE_DLL);
const engineSourceHash = () => crypto.createHash('sha256').update(ttsEngineSource()).digest('hex');
// How often to check whether the game was closed, while the addon under the
// project's previous name is still in the AddOns folder.
const LEGACY_ADDON_CHECK_MS = 10000;
// How often to check that the chosen subscription AI is still signed in.
const LOGIN_CHECK_MS = 5 * 60 * 1000;

// onUpdateAvailable(version): a newer release was found (tray notice).
export function createController({
  log = () => {},
  onUpdateAvailable = () => {},
  onQuit = () => process.exit(0),
  openUrl = sys.openUrl,
  memory = getCompanionMemory(),
  usageLedger = getUsageLedger(),
  cliAdapters = DEFAULT_CLI_ADAPTERS,
  findWowDirs = defaultFindWowDirs,
  isWowRunning: isWowRunningFn = isWowRunningAsync,
  catalog = modelCatalog,
} = {}) {
  if (process.env.NODE_TEST_CONTEXT && (!env.dataDir || sys.samePath(env.dataDir, ROOT))) {
    throw new Error(
      'createController() refuses to use the default env.dataDir under `node --test`: ' +
      'point env.dataDir to a temporary folder before creating a controller.',
    );
  }
  const adapters = Array.isArray(cliAdapters) ? cliAdapters : DEFAULT_CLI_ADAPTERS;
  const cliAdapterByProvider = new Map(adapters.map((a) => [a.provider, a]));

  // First run: find the game on our own before loadConfig() or env.dataDir setup
  // so test safeguards fail loudly before any file is written (including secret sealing).
  const initialWowDir = (!process.env.NODE_TEST_CONTEXT && envVar('WOW_DIR')) || readUserConfig().wowDir || null;
  let detectedWowDir = null;
  if (!(initialWowDir && fs.existsSync(initialWowDir))) {
    const [found] = findWowDirs();
    if (found) detectedWowDir = found;
  }

  let cfg = loadConfig();
  const wowDirValid = () => Boolean(cfg.wowDir && fs.existsSync(cfg.wowDir));

  setAppLang(cfg.language);
  let watcher = null;
  let watcherError = null;
  let downlink = null;   // sole owner of Downlink Slot Pool & cursor for cfg.wowDir
  let beacon = null;     // app status for the game (see beacon.js)
  let loginTimer = null;
  let autostart; // cached: reading it spawns reg.exe
  let trayReady = false; // icon next to the Windows clock is running
  const events = [];
  const bundledVersion = bundledAddonVersion();

  const knowledgeDir = () => path.join(env.dataDir, 'knowledge');
  const ensureKnowledgeDir = () => {
    const dir = knowledgeDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'README.md'), knowledgeReadme());
    }
  };
  ensureKnowledgeDir();

  // Updates from GitHub releases: disabled on the personal fork unless an
  // explicit test server (FAIC_UPDATE_API) is configured.
  const updateApi = envVar('UPDATE_API');
  const updater = (sys.isPackaged() && UPSTREAM_UPDATER_ENABLED) || updateApi ? createUpdater({
    currentVersion: VERSION,
    dir: path.join(env.dataDir, 'updates'),
    log,
    onAvailable: onUpdateAvailable,
    ...(updateApi ? { apiUrl: updateApi, allowUrl: (u) => /^http:\/\/127\.0\.0\.1:\d+\//.test(u) } : {}),
  }) : null;
  const devBuild = sys.isPackaged() ? null : readDevBuildInfo(ROOT);

  // WoW Forever Almanac: dual-source freshest-wins updater over built-in guides + user knowledge/.
  const guideDir = path.join(env.dataDir, 'guide');
  const almanac = createForeverAlmanac({
    dir: guideDir,
    knowledgeDir: knowledgeDir(),
    guideUrl: cfg.guideUrl,
    log,
  });
  const guides = {
    almanac,
    current: () => almanac.getBaseGuide(),
    topics: () => almanac.getTopicsGuide(),
    onPatch: () => almanac.checkUpdates('patch'),
  };

  const addonOk = () => wowDirValid() && isAddonInstalled(cfg.wowDir);

  function getDownlink() {
    if (!addonOk()) { downlink = null; return null; }
    if (downlink && normalizeStateKey(downlink.wowDir) === normalizeStateKey(cfg.wowDir)) {
      return downlink;
    }
    downlink = createDownlink({
      wowDir: cfg.wowDir,
      onFrameWritten: () => beacon?.noteFrameWritten(),
      log,
    });
    return downlink;
  }

  // The addon under the project's previous name stays while the game runs (it
  // may have it loaded); once the game is closed it is removed and the saved
  // chats are copied again if the game saved them since.
  let legacyTimer = null;
  let legacyChecking = false;
  function watchLegacyAddon() {
    if (legacyTimer || !wowDirValid() || !hasLegacyAddon(cfg.wowDir)) return;
    legacyTimer = setInterval(async () => {
      if (legacyChecking) return;
      legacyChecking = true;
      try {
        const dir = cfg.wowDir;
        if (!dir || !fs.existsSync(dir) || !hasLegacyAddon(dir)) { clearInterval(legacyTimer); legacyTimer = null; return; }
        const running = await isWowRunningAsync();
        if (finishLegacyMigration(dir, { wowRunning: running, log })) { clearInterval(legacyTimer); legacyTimer = null; }
      } catch (e) {
        log(`Addon with the previous name: ${e.message}`);
      } finally {
        legacyChecking = false;
      }
    }, LEGACY_ADDON_CHECK_MS);
    legacyTimer.unref?.();
  }

  function restartWatcher() {
    if (watcher) watcher.stop();
    watcher = null;
    watcherError = null;
    if (!wowDirValid()) { watcherError = t('needGameFolder'); return; }
    try {
      // Keep the in-game addon up to date with this app's version; coming
      // from before the rename, install it under its current name.
      ensureAddon(cfg, { wowDir: cfg.wowDir, log });
    } catch (e) {
      log(`Could not update the addon: ${e.message}`);
    }
    watchLegacyAddon();
    if (!addonOk()) { watcherError = t('needAddon'); downlink = null; return; }
    try {
      watcher = startWatcher({ cfg, wowDir: cfg.wowDir, downlink: getDownlink(), log, onEvent: (e) => addRecentQuestion(events, e), guides, usageLedger });
      log(`Waiting for questions (${cfg.provider}) in ${cfg.wowDir}`);
    } catch (e) {
      watcherError = e.message;
      log(`Could not start: ${e.message}`);
    }
  }

  function save(patch) {
    const prevProvider = cfg.provider;
    cfg = saveConfig(patch);
    restartWatcher();
    if (cfg.provider === prevProvider) beacon?.refresh();
    checkLogin();
  }

  // A turn succeeded with a model other than the stored one, which was retired (#72): keep the
  // substitute and leave one notice for the app window. Written straight to the config (a
  // settings save would restart the watcher in the middle of the answer). Several turns may
  // report the same repair: only the first still finds the retired choice stored.
  setModelRepairLog(log);
  setModelRepairHook((r) => {
    if (r?.scope === 'fieldNotesTips') {
      const currentTip = String(cfg.fieldNotesTips?.[r.preset]?.model || '').trim();
      if (!currentTip || currentTip !== String(r.substitutedFrom).trim()) return;
      cfg = saveConfig({
        fieldNotesTips: { [r.preset]: { model: null, effort: null } },
        modelNotice: { preset: r.preset, text: modelRepairNotice(r), at: Date.now() },
      });
      log(`Field Notes tip model repaired for ${r.preset}: ${r.substitutedFrom} -> Same as chat`);
      return;
    }
    // An unset choice means the built-in default was in use. applyPreset() fills the runners' model with
    // that default, so the repair sees it as the stored id and it is persisted like any other choice once
    // the live catalog proved it gone; this keeps the same fallback from happening on every turn. The
    // plan default ('default') is never gone, so it is never rewritten.
    const current = String(cfg.models?.[r.preset] || PRESETS[r.preset]?.model || '').trim();
    if (current !== String(r.substitutedFrom).trim()) return;
    cfg = saveConfig({ models: { [r.preset]: r.id }, modelNotice: { preset: r.preset, text: modelRepairNotice(r), at: Date.now() } });
    log(`Model repaired for ${r.preset}: ${r.substitutedFrom} -> ${r.id}`);
    beacon?.refresh();
  });

  // Whether the chosen subscription AI is installed and signed in:
  // true / false, or null when unknown or not needed. Checked now
  // and then (it runs the AI's own program), and whenever settings change.
  let aiSignedIn = null;
  let aiSignedInProvider = null;
  let loginCheck = null;
  const signedInByProvider = new Map();

  function noteProviderReady(provider, ready) {
    const prev = signedInByProvider.get(provider);
    if (!ready) {
      signedInByProvider.set(provider, false);
      return;
    }
    if (prev) return;
    signedInByProvider.set(provider, true);
    const pending = catalog.discoverIfMissing?.(provider);
    if (!pending) return;
    Promise.resolve(pending)
      .then((r) => {
        // If the agent isn't installed yet (e.g. Claude ACP installed after CLI sign-in),
        // allow a later status/sign-in check to retry once it becomes available.
        if (r?.error === 'unavailable') signedInByProvider.set(provider, false);
      })
      .catch(() => {});
  }

  function checkLogin() {
    const provider = cfg.provider;
    const adapter = cliAdapterByProvider.get(provider);
    if (!adapter) {
      aiSignedIn = null;
      aiSignedInProvider = null;
      beacon?.refresh();
      return Promise.resolve();
    }
    if (aiSignedInProvider !== provider) {
      aiSignedIn = signedInByProvider.has(provider) ? signedInByProvider.get(provider) : null;
      aiSignedInProvider = aiSignedIn !== null ? provider : null;
    }
    // Not installed: false. The status check itself failing: unknown.
    const run = Promise.resolve().then(() => adapter.checkLogin(cfg));
    loginCheck = run;
    return run
      .then((ok) => {
        if (typeof ok === 'boolean') noteProviderReady(provider, ok);
        if (loginCheck === run) {
          aiSignedIn = typeof ok === 'boolean' ? ok : null;
          aiSignedInProvider = typeof ok === 'boolean' ? provider : null;
        }
      })
      .catch(() => { if (loginCheck === run) { aiSignedIn = null; aiSignedInProvider = null; } })
      .finally(() => beacon?.refresh());
  }

  // The window checked the sign-in itself (setup and dashboard): use that too,
  // so signing in shows up in the game right away — and if this provider has
  // never had a model list yet, look it up right after sign-in.
  function noteSignIn(provider, s) {
    if (s?.error) return;
    const ok = Boolean(s?.installed && s?.loggedIn);
    noteProviderReady(provider, ok);
    if (cfg.provider !== provider) return;
    loginCheck = null;
    if (ok !== aiSignedIn || aiSignedInProvider !== provider) {
      aiSignedIn = ok;
      aiSignedInProvider = provider;
      beacon?.refresh();
    }
  }

  // Why questions from the game can't be answered right now (null: ready).
  // Shown in the addon's chat header (beacon.js).
  function notReadyReason() {
    if (watcherError) return 'problem';
    // Without a choice the app falls back to "echo" (a test that repeats the
    // question): that is no AI. A provider set by hand in config.json counts.
    const preset = cfg.preset || null;
    let configured = Boolean(preset) || Boolean(envVar('PROVIDER'));
    if (!configured) {
      try { configured = Boolean(readUserConfig().provider); } catch { configured = false; }
    }
    if (!configured) return 'need-ai';
    if (preset && PRESETS[preset]?.needsKey && !cfg.keys?.[preset]) return 'need-ai';
    if (aiSignedIn === false) return 'need-login';
    return null;
  }

  function notReadyDetail() {
    if (watcherError) return watcherError;
    return null;
  }

  // (Re)compiles the silent voice when its source changed (app updates).
  // Registration stays the same, so no administrator prompt is needed.
  async function refreshVoiceDll(force = false) {
    const dll = voiceDll();
    const source = ttsEngineSource();
    const hash = engineSourceHash();
    const hashFile = `${dll}.source-sha256`;
    const current = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, 'utf8') : null;
    if (!force && current === hash && fs.existsSync(dll)) return dll;
    const src = path.join(env.dataDir, ENGINE_DLL.replace(/\.dll$/i, '.cs'));
    fs.mkdirSync(env.dataDir, { recursive: true });
    fs.writeFileSync(src, source);
    await compileEngine(src, dll);
    fs.writeFileSync(hashFile, hash);
    log('Invisible voice updated.');
    return dll;
  }
  if (sys.isWindows) {
    Promise.all([isVoiceVisible(), LEGACY_MIGRATION_ENABLED ? isLegacyVoiceVisible() : Promise.resolve(false)])
      .then(([active, legacy]) => (active || legacy ? refreshVoiceDll() : null))
      .catch((e) => log(`Could not update the invisible voice: ${e.message}`));
  }
  // macOS: the silent voice ships inside the app and is on unless the player
  // turned it off. Registering it again on every start keeps it pointing at
  // this copy of the app (after updates or moving the app).
  if (sys.isMac && cfg.macVoice !== false && !envVar('NO_MAC_VOICE')) {
    enableMacVoice({ log }).catch((e) => log(`Could not enable the invisible voice: ${e.message}`));
  }

  const cliActions = {};
  const cliActionCtx = {
    getConfig: () => cfg,
    save,
    noteSignIn,
    checkLogin,
    log,
    openUrl,
    sys,
    closeProviderSessions,
    sandboxDir,
    version: VERSION,
  };
  for (const adapter of adapters) {
    const routes = adapter.actions?.(cliActionCtx);
    if (!routes || typeof routes !== 'object') continue;
    for (const [route, handler] of Object.entries(routes)) {
      if (typeof handler !== 'function') continue;
      if (Object.hasOwn(cliActions, route)) throw new Error(`Duplicate CLI action route: ${route}`);
      cliActions[route] = handler;
    }
  }

  // First run: persist the game folder found above, if any.
  if (detectedWowDir) {
    cfg = saveConfig({ wowDir: detectedWowDir });
    log(`WoW Forever found in ${detectedWowDir}`);
  }
  restartWatcher();

  function currentStatusEffort() {
    const model = cfg.provider === 'claude-code'
      ? (cfg.claudeCode?.model || cfg.models?.['claude-code'] || PRESETS['claude-code'].model)
      : cfg.provider === 'antigravity'
        ? (cfg.antigravity?.model || cfg.models?.antigravity || PRESETS.antigravity.model)
        : null;
    return buildStatusEffort(cfg.provider, { model, catalog });
  }

  // Tells the game whether this app is open and ready (the addon's chat header).
  beacon = startBeacon({
    downlink: getDownlink,
    reason: notReadyReason,
    detail: notReadyDetail,
    provider: () => cfg.preset || cfg.provider,
    effort: currentStatusEffort,
    version: displayVersion(VERSION),
    isWowRunning: isWowRunningFn,
    log,
  });
  const unsubscribeCatalog = catalog.onChange?.(() => beacon?.refresh()) || null;
  checkLogin();
  loginTimer = setInterval(checkLogin, LOGIN_CHECK_MS);
  loginTimer.unref?.();

  const mask =(k) => (k ? `••••${String(k).slice(-4)}` : null);

  function memorySnapshot(filter = {}) {
    const listed = memory.list(filter);
    const cacheKeys = Object.keys(loadContextCache());
    const knownCharacters = [...new Set([...(listed.characterKeys || []), ...cacheKeys])].sort();
    return {
      ...listed,
      knownCharacters,
    };
  }

  return {
    cliActions,
    async status() {
      const preset = cfg.preset || (cfg.provider === 'echo' ? 'echo' : null);
      const mem = memory.list();
      return {
        version: VERSION,
        displayVersion: displayVersion(VERSION),
        edition: EDITION,
        editionBadge: EDITION_BADGE,
        displayName: DISPLAY_NAME,
        devBuild,
        platform: process.platform,
        lang: getAppLang(),
        packaged: sys.isPackaged(),
        wow: {
          dir: cfg.wowDir,
          valid: wowDirValid(),
          addonInstalled: addonOk(),
          addonVersion: wowDirValid() ? installedAddonVersion(cfg.wowDir) : null,
          bundledVersion,
        },
        ai: {
          preset,
          provider: cfg.provider,
          keys: Object.fromEntries(Object.keys(PRESETS).map((p) => [p, mask(cfg.keys?.[p])])),
          models: cfg.models || {},
          modelNotice: cfg.modelNotice?.text ? { preset: cfg.modelNotice.preset, text: cfg.modelNotice.text } : null,
          // Each catalog preset's list (live, else seed), so the picker has rows before /api/models answers.
          modelLists: Object.fromEntries(catalog.presets().map((p) => [p, catalog.list(p).models])),
          catalogPresets: catalog.presets(),
          searchPresets: Object.entries(PRESETS)
            .filter(([, v]) => canSearch({ provider: v.provider, webSearch: true }))
            .map(([k]) => k),
          inGameEffortPresets: [...IN_GAME_EFFORT_PRESETS],
          effortLevels: [...EFFORTS],
          defaults: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, catalog.defaultChoice(k) ?? v.model ?? null])),
          // Reasoning chosen for each AI that has it, and the recommended one.
          efforts: Object.fromEntries(Object.keys(PRESETS).filter((k) => PRESETS[k].effort).map((k) => [k, presetEffort(cfg, k)])),
          effortDefaults: Object.fromEntries(Object.entries(PRESETS).filter(([, v]) => v.effort).map(([k, v]) => [k, v.effort])),
          fieldNotesTips: Object.fromEntries(IN_GAME_EFFORT_PRESETS.map((k) => [k, presetFieldNotesTip(cfg, k)])),
          webSearch: cfg.webSearch !== false,
          antigravityUseDefaultProfile: Boolean(cfg.antigravity?.useDefaultProfile),
          // Why the chosen AI can't answer yet: "need-ai" (no AI or no key),
          // "need-login" (Claude Code / Codex signed out), or null.
          issue: ['need-ai', 'need-login'].includes(notReadyReason()) ? notReadyReason() : null,
        },
        running: Boolean(watcher),
        problem: watcherError,
        events: [...events].reverse(),
        autostart: autostart === undefined ? (autostart = await sys.getAutostart()) : autostart,
        closeAction: cfg.closeAction || 'ask',
        tray: trayReady,
        guide: almanac.getStatus(),
        memory: {
          rev: mem.memoryRev,
          total: mem.counts.total,
          account: mem.counts.account,
          characters: mem.characterKeys.length,
        },
        usage: usageLedger.summary(),
        update: updater ? updater.state() : null,
      };
    },

    listMemory({ scope = 'all', charKey = null, category = null, query = null } = {}) {
      return memorySnapshot({ scope, charKey, category, query });
    },

    upsertMemory({ scope, charKey = null, category, text, replaceId = null, id = null } = {}) {
      const res = memory.upsert({
        scope,
        charKey,
        category,
        text,
        source: 'player',
        replaceId: replaceId || id || null,
      });
      return {
        ...res,
        memory: memorySnapshot(),
      };
    },

    removeMemory({ id } = {}) {
      const res = memory.remove({ id });
      return {
        ...res,
        memory: memorySnapshot(),
      };
    },

    clearMemory({ scope = 'all', charKey = null } = {}) {
      const res = memory.clear({ scope, charKey });
      return {
        ...res,
        memory: memorySnapshot(),
      };
    },

    getUsage({ range = '7d', kind = 'all' } = {}) {
      return usageLedger.query({ range, kind });
    },

    openUsageDir() {
      const dir = usageLedger.getDir();
      sys.openFolder(dir);
      return { dir };
    },

    clearUsage() {
      const res = usageLedger.clear();
      return {
        ...res,
        usage: usageLedger.summary(),
      };
    },

    async checkUpdate() {
      if (!updater) return { status: 'unsupported' };
      return updater.check();
    },

    // Downloads and verifies the new version, then runs it: it closes this
    // app, replaces it and starts again in the background (the window reloads).
    async installUpdate() {
      if (!updater) throw err('updateUnsupported');
      const exe = await updater.download();
      log(`Installing update from ${exe}`);
      if (sys.isMac) {
        // The new app replaces this one once it has quit, and starts again.
        await installMacUpdate(exe, { log });
        setTimeout(() => onQuit(), 300);
        return { restarting: true };
      }
      sys.relaunch(exe, ['--background']);
      return { restarting: true };
    },

    async checkGuide() {
      const r = await almanac.checkUpdates('manual');
      return { updated: r.updated, date: r.date };
    },

    setTrayReady(v) { trayReady = Boolean(v); },
    setWebSearch({ enabled }) {
      save({ webSearch: Boolean(enabled) });
      return { webSearch: Boolean(enabled) };
    },
    closeAction() { return cfg.closeAction || 'ask'; },
    setCloseAction({ action }) {
      if (!['ask', 'tray', 'quit'].includes(action)) throw err('unknownOption');
      save({ closeAction: action });
      return { closeAction: action };
    },

    detectWow() {
      const dirs = findWowDirs();
      if (dirs[0]) save({ wowDir: dirs[0] });
      return { found: dirs };
    },

    async pickWow() {
      const chosen = await sys.pickFolder();
      if (!chosen) return { cancelled: true };
      const dir = normalizeWowDir(chosen);
      if (!dir) throw err('notForeverFolder');
      save({ wowDir: dir });
      return { dir };
    },

    installAddon() {
      if (!wowDirValid()) throw err('needGameFolder');
      const wowRunning = isWowRunning();
      install(cfg, { wowDir: cfg.wowDir, log, wowRunning });
      downlink = null;
      restartWatcher();
      beacon?.refresh();
      return { wowRunning };
    },

    setAI({ preset, apiKey, model, effort, fieldNotesTips }) {
      if (!PRESETS[preset]) throw err('unknownAI');
      const patch = { preset };
      if (typeof apiKey === 'string' && apiKey.trim()) patch.keys = { [preset]: apiKey.trim() };
      if (typeof model === 'string') patch.models = { [preset]: model.trim() || null };
      if (!isInGameEffortPreset(preset) && PRESETS[preset].effort && EFFORTS.includes(effort)) {
        patch.efforts = { [preset]: effort };
      }
      if (isInGameEffortPreset(preset) && fieldNotesTips && typeof fieldNotesTips === 'object') {
        const tipModel = typeof fieldNotesTips.model === 'string' && fieldNotesTips.model.trim()
          ? fieldNotesTips.model.trim()
          : null;
        const rawTipEffort = typeof fieldNotesTips.effort === 'string' ? fieldNotesTips.effort.trim().toLowerCase() : '';
        const tipEffort = rawTipEffort && rawTipEffort !== 'default' ? rawTipEffort : null;
        patch.fieldNotesTips = { [preset]: { model: tipModel, effort: tipEffort } };
      }
      if (PRESETS[preset].needsKey && !patch.keys && !cfg.keys?.[preset]) {
        throw err('pasteKey');
      }
      save(patch);
      return {};
    },

    // The player saw the notice about a repaired model.
    dismissModelNotice() {
      // (config merging cannot set a whole object to null: blank its fields)
      if (cfg.modelNotice?.text) cfg = saveConfig({ modelNotice: { preset: null, text: null, at: null } });
      return {};
    },

    async testAI() {
      const req = { id: 'test', question: t('testQuestion'), context: sampleContext(getAppLang()), history: [] };
      const started = Date.now();
      const baseGuide = almanac.getBaseGuide();
      const system = buildSystem(loadKnowledge(), DEFAULT_PERSONA, { canSearch: canSearch(cfg), client: req.context?.client, ...(baseGuide ? { guide: baseGuide } : {}) });
      const recordTest = (ended) => usageLedger?.recordInvocation({
        kind: 'test',
        cfg,
        turnId: req.id,
        charKey: resolveCharKey(req.context, null),
        startedAt: started,
      }, ended);
      try {
        const res = await ask(cfg, system, buildMessages(req), req, { almanac, usageLedger, modelCatalog: catalog });
        const cleanText = plainAnswer(cleanAnswer(splitSummary(res.text).text));
        recordTest({ result: res, replyChars: cleanText.length });
        return { text: cleanText, model: res.model, seconds: ((Date.now() - started) / 1000).toFixed(1) };
      } catch (e) {
        recordTest({ error: e });
        throw e;
      }
    },

    async voiceStatus() {
      if (sys.isMac) return macVoiceStatus();
      if (!sys.isWindows) return { supported: false };
      const active = await isVoiceVisible();
      const legacyName = LEGACY_MIGRATION_ENABLED && !active ? await isLegacyVoiceVisible() : false;
      const legacyEngine = LEGACY_MIGRATION_ENABLED && (active || legacyName) ? await isLegacyEngineRegistered() : false;
      // Registered machine-wide from the user's own folder (installs before
      // the protected copy), or from an older engine: one prompt updates it.
      const machine = active && !legacyEngine ? await machineEngineState(engineSourceHash()).catch(() => 'ok') : 'ok';
      const unprotected = machine === 'outside' || machine === 'stale';
      const legacy = legacyName || legacyEngine || unprotected;
      const legacyReason = legacyName || legacyEngine ? 'name' : unprotected ? 'protect' : null;
      return { supported: true, active: active || legacyName, legacy, legacyReason, dll: fs.existsSync(voiceDll()) };
    },

    // Compiles the silent voice and registers it (one administrator prompt).
    async installVoice() {
      if (sys.isMac) {
        if (cfg.macVoice === false) save({ macVoice: true });
        const active = await enableMacVoice({ log });
        return { active, wowRunning: isWowRunning() };
      }
      const dll = await refreshVoiceDll(true);
      await installVoiceMachineWide(dll, env.dataDir, { sourceHash: engineSourceHash() });
      log('Invisible voice enabled.');
      // The old install folder was kept only for the previous voice's DLL.
      if (LEGACY_MIGRATION_ENABLED && sys.isPackaged()) removeLegacyInstallDir(sys.legacyInstallDir());
      return { active: await isVoiceVisible(), wowRunning: isWowRunning() };
    },

    // macOS: the on-screen line needs the Screen Recording permission. Asks for
    // it (the first time) and opens its page in System Settings.
    async openScreenSettings() {
      if (!sys.isMac) return {};
      const screen = await requestScreenAccess();
      if (screen !== 'granted') {
        sys.openUrl('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
      }
      return { screen };
    },

    async uninstallVoice() {
      if (sys.isMac) {
        save({ macVoice: false });
        await disableMacVoice({ log });
        // The on-screen line reads the game window: macOS asks for permission.
        const screen = await requestScreenAccess();
        return { active: false, screen };
      }
      await uninstallVoiceMachineWide(env.dataDir);
      log('Invisible voice disabled.');
      return { active: await isVoiceVisible() };
    },

    // How the Model Catalog may launch an agent or query an API to ask for its models (null: unavailable).
    modelDiscoveryContext(preset, opts = {}) {
      return resolveDiscoveryContext(preset, cfg, { ...opts, log: opts?.log ?? log });
    },

    async setAutostart({ enabled }) {
      autostart = await sys.setAutostart(Boolean(enabled));
      return { autostart };
    },

    openKnowledge() {
      ensureKnowledgeDir();
      sys.openFolder(knowledgeDir());
      return {};
    },

    stop() {
      unsubscribeCatalog?.();
      for (const adapter of adapters) adapter.stop?.();
      closeProviderSessions().catch(() => {});
      beacon.stop();
      clearInterval(loginTimer);
      almanac.stop();
      updater?.stop();
      if (legacyTimer) clearInterval(legacyTimer);
      legacyTimer = null;
      if (watcher) watcher.stop();
      watcher = null;
    },

    // Removes everything this app created. The caller then exits.
    async uninstall() {
      this.stop();
      if (wowDirValid()) uninstallAddon(cfg, cfg.wowDir);
      if (sys.isWindows) await uninstallVoiceMachineWide(env.dataDir).catch((e) => log(e.message));
      if (sys.isMac) {
        await removeMacVoice().catch((e) => log(e.message));
        if (sys.isPackaged()) removeKeychainKey();
      }
      if (sys.isPackaged()) {
        await sys.setAutostart(false).catch(() => {});
        await sys.removeShortcuts().catch(() => {});
      }
      fs.rmSync(env.dataDir, { recursive: true, force: true });
      if (sys.isPackaged()) {
        if (LEGACY_MIGRATION_ENABLED) {
          // Leftovers of the project's previous name, if any.
          removeLegacyInstallDir(sys.legacyInstallDir());
          try { fs.rmSync(sys.legacyAppDataDir(), { recursive: true, force: true }); } catch { /* in use */ }
        }
        sys.scheduleSelfDelete(sys.installDir());
      }
      return {};
    },
  };
}
