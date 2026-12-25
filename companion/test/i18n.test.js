// English by default, Spanish for Spanish-speaking players, German for German-speaking ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import vm from 'node:vm';
import { getAppLang, messagesFor, normalizeLang, resolveAppLang, runInLang, setAppLang, t } from '../src/i18n.js';
import { DEFAULT_LANGUAGE } from '../src/identity.js';
import { DEFAULTS, env, loadConfig } from '../src/config.js';
import { createController } from '../src/app/controller.js';
import { CUE_CODES, ERR_CODES } from '../src/downlink/progress.js';
import { trayTexts } from '../src/tray.js';
import { runLua } from './helpers.js';
import { ADDON_SRC } from '../src/config.js';
import fs from 'node:fs';
import path from 'node:path';

test('languages: Spanish locales map to es, German to de, everything else to English', () => {
  for (const l of ['es', 'es-CL', 'es_MX', 'esES', 'ES-AR']) assert.equal(normalizeLang(l), 'es', l);
  for (const l of ['de', 'de-DE', 'de_DE', 'deDE', 'DE-AT']) assert.equal(normalizeLang(l), 'de', l);
  for (const l of ['en', 'en-US', 'enGB']) assert.equal(normalizeLang(l), 'en', l);
  for (const l of ['fr-FR', 'itIT', '', null]) assert.equal(normalizeLang(l), null, String(l));
});

test('present Spanish and German messages match English placeholders, and missing keys fall back to English', () => {
  const en = messagesFor('en');
  const vars = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const [lang, name] of [['es', 'Spanish'], ['de', 'German']]) {
    const msgs = messagesFor(lang);
    for (const key of Object.keys(msgs)) {
      assert.ok(key in en, `orphan ${name} key missing in English: ${key}`);
      assert.equal(vars(msgs[key]), vars(en[key]), `placeholders differ (${lang}): ${key}`);
    }
  }
  assert.equal(runInLang('en', () => t('tooSlow', { bin: 'codex' })), 'codex took too long to answer.');
  assert.equal(runInLang('es', () => t('tooSlow', { bin: 'codex' })), 'codex tardó demasiado en responder.');
  assert.equal(runInLang('de-DE', () => t('tooSlow', { bin: 'codex' })), 'codex hat zu lange für die Antwort gebraucht.');
  assert.equal(runInLang('fr', () => t('noSuchKey')), 'noSuchKey', 'unknown keys never crash');
});

test('the tray icon gets its texts in the app language', () => {
  const decode = (b64) => Object.fromEntries(Buffer.from(b64, 'base64').toString('utf8').split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const en = runInLang('en', () => decode(trayTexts()));
  assert.equal(en.keep, 'Keep running in the background');
  assert.match(en.askText, /\\n\\n/, 'line breaks travel escaped');
  const es = runInLang('es', () => decode(trayTexts()));
  assert.equal(es.quit, 'Cerrar la app');
  const de = runInLang('de', () => decode(trayTexts()));
  assert.equal(de.quit, 'App schließen');
});

test('addon Locale.lua and Personas.lua cover all 14 cues and 11 errors for Fizzi and Rizzik without jargon or es/de orphans', () => {
  const out = runLua(`
    ns.db = {}
    local en, es, de = ns.Locales.en, ns.Locales.es, ns.Locales.de
    local orphans = {}
    for k in pairs(es) do if rawget(en, k) == nil then orphans[#orphans + 1] = "es:" .. k end end
    for k in pairs(de) do if rawget(en, k) == nil then orphans[#orphans + 1] = "de:" .. k end end

    local cueCodes = {}
    for _, c in ipairs(ns.Personas.CUE_CODES) do cueCodes[#cueCodes + 1] = c end
    local errCodes = {}
    for _, e in ipairs(ns.Personas.ERR_CODES) do errCodes[#errCodes + 1] = e end

    local issues = {}
    local lines = {}
    for _, pid in ipairs(ns.Personas.ORDER) do
      local p = ns.Personas.list[pid]
      ns.Personas:Set(pid)
      if type(p.cancelling) ~= "string" or p.cancelling == "" then issues[#issues + 1] = pid .. ":cancelling" end
      if type(p.cancelledPartial) ~= "string" or p.cancelledPartial == "" then issues[#issues + 1] = pid .. ":cancelledPartial" end
      if type(p.cancelledEmpty) ~= "string" or p.cancelledEmpty == "" then issues[#issues + 1] = pid .. ":cancelledEmpty" end
      lines[#lines + 1] = p.cancelling
      lines[#lines + 1] = p.cancelledPartial
      lines[#lines + 1] = p.cancelledEmpty
      for _, c in ipairs(cueCodes) do
        local tmpl = p.cues and p.cues[c]
        if not tmpl then
          issues[#issues + 1] = pid .. ":missing-cue:" .. c
        else
          local plain = ns.Personas:CueText(c, nil, 0)
          local withArg = ns.Personas:CueText(c, "100% Frost", 1)
          if type(plain) ~= "string" or plain == "" then issues[#issues + 1] = pid .. ":empty-cue:" .. c end
          if type(tmpl) == "table" and tmpl.withArg and not withArg:find("100% Frost", 1, true) then
            issues[#issues + 1] = pid .. ":arg-sub:" .. c
          end
          lines[#lines + 1] = plain
          lines[#lines + 1] = withArg
        end
      end
      for _, ec in ipairs(errCodes) do
        local entry = p.errors and p.errors[ec]
        if not entry or type(entry.headline) ~= "string" or entry.headline == ""
          or type(entry.recovery) ~= "string" or entry.recovery == "" then
          issues[#issues + 1] = pid .. ":missing-err:" .. ec
        else
          local h, r, rc = ns.Personas:ErrorCopy(ec)
          if rc ~= ec then issues[#issues + 1] = pid .. ":err-resolve:" .. ec end
          lines[#lines + 1] = h
          lines[#lines + 1] = r
        end
      end
    end

    RESULT = table.concat({
      table.concat(orphans, ","),
      table.concat(cueCodes, ","),
      table.concat(errCodes, ","),
      table.concat(issues, ","),
      table.concat(lines, "\\n"),
    }, "#")
  `, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Personas.lua'], 'GetLocale = function() return "enUS" end');

  const [orphans, luaCues, luaErrs, issues, allLines] = out.split('#');
  assert.equal(orphans, '', 'no orphan keys in es or de');
  assert.deepEqual(luaCues.split(','), [...CUE_CODES]);
  assert.deepEqual(luaErrs.split(','), [...ERR_CODES]);
  assert.equal(issues, '', `missing or broken cue/error entries: ${issues}`);
  assert.doesNotMatch(allLines, /\b(?:JSON|MCP|ACP|LLM|API|UTF-8|\.ttf)\b/, 'diegetic copy must contain zero dev jargon');
  assert.doesNotMatch(allLines, /\b(?:wot|fer|gonna|wanna|ya'll|dat|dis)\b/i, 'diegetic copy must avoid phonetic slang');
});

// The Rune Halo replaced the top-edge strip (ADR-0015): what the player reads about a
// failed send must point at the runes, in every language we ship, not at a screen edge.
test('unreadable-uplink copy talks about the Uplink runes, not the old top-edge strip', () => {
  const OLD = /top edge|top-left|top of (your|the) screen|borde superior|esquina superior|oberen? (Rand|Ecke)|strip|franja|Streifen/i;
  for (const lang of ['en', 'es', 'de']) {
    const msg = runInLang(lang, () => t('unreadableUplink'));
    assert.doesNotMatch(msg, OLD, `unreadableUplink (${lang})`);
    assert.match(msg, /rune|runa|Rune/i, `unreadableUplink (${lang}) names the runes`);
  }
  for (const lang of ['es', 'de']) assert.notEqual(messagesFor(lang).unreadableUplink, messagesFor('en').unreadableUplink, `${lang} carries its own text`);

  const locale = fs.readFileSync(path.join(ADDON_SRC, 'core', 'Locale.lua'), 'utf8');
  const cues = [...locale.matchAll(/unreadable = \{\s*headline = "([^"]*)",\s*recovery = "([^"]*)"/g)];
  assert.equal(cues.length, 2, 'Fizzi and Rizzik cues');
  for (const [, headline, recovery] of cues) {
    assert.doesNotMatch(headline + ' ' + recovery, OLD);
    assert.match(headline + ' ' + recovery, /rune/i);
  }
  for (const key of ['VIA_STRIP', 'CHANNEL_STRIP']) {
    for (const m of locale.matchAll(new RegExp(`\\b${key} = "([^"]*)"`, 'g'))) assert.doesNotMatch(m[1], OLD, key);
  }
});

test('next edition defaults companion language to English with FAIC_LANG > config.language > en precedence', () => {
  assert.equal(DEFAULT_LANGUAGE, 'en');
  assert.equal(DEFAULTS.language, 'en');

  // Non-English OS locale alone does not override the English default on next.
  assert.equal(resolveAppLang(undefined, { env: {}, systemLocale: () => 'es' }), 'en');
  assert.equal(resolveAppLang(null, { env: {}, systemLocale: () => 'de' }), 'en');

  // Explicit config.language chooses a language, or "auto" opts back into OS locale.
  assert.equal(resolveAppLang('es', { env: {}, systemLocale: () => 'de' }), 'es');
  assert.equal(resolveAppLang('de', { env: {}, systemLocale: () => 'es' }), 'de');
  assert.equal(resolveAppLang('auto', { env: {}, systemLocale: () => 'es' }), 'es');
  assert.equal(resolveAppLang('auto', { env: {}, systemLocale: () => 'de' }), 'de');

  // FAIC_LANG / AZIA_LANG take highest precedence over config.json language.
  assert.equal(resolveAppLang('de', { env: { FAIC_LANG: 'es' }, systemLocale: () => 'en' }), 'es');
  assert.equal(resolveAppLang('es', { env: { AZIA_LANG: 'de' }, systemLocale: () => 'en' }), 'de');
  assert.equal(resolveAppLang('en', { env: { FAIC_LANG: 'auto' }, systemLocale: () => 'es' }), 'es');

  // Unrecognized FAIC_LANG falls through to config.language rather than clobbering it.
  assert.equal(resolveAppLang('es', { env: { FAIC_LANG: 'fr' }, systemLocale: () => 'de' }), 'es');
  assert.equal(resolveAppLang(undefined, { env: { FAIC_LANG: 'fr' }, systemLocale: () => 'de' }), 'en');
});

test('controller status.lang honors FAIC_LANG > config.json language > English default', async (t) => {
  const prevDir = env.dataDir;
  const prevFaic = process.env.FAIC_LANG;
  const prevAzia = process.env.AZIA_LANG;
  const prevLang = getAppLang();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-lang-test-'));
  const controllers = [];
  t.after(() => {
    for (const c of controllers) c.stop();
    env.dataDir = prevDir;
    if (prevFaic === undefined) delete process.env.FAIC_LANG; else process.env.FAIC_LANG = prevFaic;
    if (prevAzia === undefined) delete process.env.AZIA_LANG; else process.env.AZIA_LANG = prevAzia;
    setAppLang(prevLang);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  env.dataDir = dir;
  delete process.env.FAIC_LANG;
  delete process.env.AZIA_LANG;

  // 1. No language in config.json and no FAIC_LANG -> defaults to 'en'.
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null }));
  assert.equal(loadConfig().language, 'en');
  const c1 = createController({ findWowDirs: () => [] });
  controllers.push(c1);
  assert.equal((await c1.status()).lang, 'en');

  // 2. Explicit config.json language -> 'es'.
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ guideUrl: null, language: 'es' }));
  const c2 = createController({ findWowDirs: () => [] });
  controllers.push(c2);
  assert.equal((await c2.status()).lang, 'es');

  // 3. FAIC_LANG overrides config.json language ('de' beats 'es').
  process.env.FAIC_LANG = 'de';
  const c3 = createController({ findWowDirs: () => [] });
  controllers.push(c3);
  assert.equal((await c3.status()).lang, 'de');
});

test('companion web UI initializes in English even on a Spanish browser and still adopts status.lang', async () => {
  const html = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'app', 'ui.html'), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const makeEl = () => ({
    textContent: '',
    innerHTML: '',
    className: '',
    style: {},
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => makeEl(),
    classList: { toggle() {}, add() {}, remove() {} },
  });
  const byId = new Map();
  const navSteps = makeEl();
  const document = {
    documentElement: { lang: '' },
    getElementById: (id) => { if (!byId.has(id)) byId.set(id, makeEl()); return byId.get(id); },
    querySelector: (sel) => (sel === 'nav.steps' ? navSteps : makeEl()),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  let nextStatusLang = null;
  let releaseStatus;
  const firstStatusWait = new Promise((r) => { releaseStatus = r; });
  const makeStatusPayload = (lang) => ({
    version: '2.1.0',
    platform: 'win32',
    lang,
    tray: true,
    autostart: false,
    closeAction: 'ask',
    webSearch: true,
    wow: { valid: false, dir: null, addonInstalled: false, addonVersion: null, bundledVersion: '2.1.0', addonOutdated: false, wowRunning: false },
    ai: { configured: false, preset: null, provider: 'echo', model: null, effort: 'low', modelLists: {}, hasKey: {} },
    watcher: { running: false, error: null },
    update: null,
    guide: { updated: null },
    events: [],
  });
  const fetch = async (url) => {
    if (String(url).includes('/api/status')) {
      if (!nextStatusLang) await firstStatusWait;
      return { ok: true, json: async () => makeStatusPayload(nextStatusLang) };
    }
    return { ok: true, json: async () => ({ supported: false, active: false }) };
  };
  const ctx = {
    document,
    window: { addEventListener() {}, location: { search: '' } },
    navigator: { language: 'es-ES', platform: 'Win32' },
    fetch,
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
    URLSearchParams,
    console,
  };
  vm.runInNewContext(script, ctx);

  // Before /api/status resolves, initial render must be English despite es-ES browser.
  assert.equal(document.documentElement.lang, 'en', 'initial render must be English despite es-ES browser');
  assert.equal(byId.get('btn-next').textContent, 'Next');

  // Once /api/status resolves with lang: 'es', refresh() switches the UI to Spanish.
  nextStatusLang = 'es';
  releaseStatus();
  await vm.runInNewContext('refresh(true)', ctx);
  assert.equal(document.documentElement.lang, 'es');
  assert.equal(byId.get('btn-next').textContent, 'Siguiente');

  // And switching to 'de' via /api/status works too.
  nextStatusLang = 'de';
  await vm.runInNewContext('refresh(true)', ctx);
  assert.equal(document.documentElement.lang, 'de');
  assert.equal(byId.get('btn-next').textContent, 'Weiter');
});
