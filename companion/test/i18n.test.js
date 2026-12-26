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

test('addon Locale.lua and Personas.lua cover all 14 cues, 11 errors, and ADR-0012 copy across all 8 personas without jargon or es/de orphans', () => {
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
    local function checkStr(pid, field, val)
      if type(val) ~= "string" or val == "" then
        issues[#issues + 1] = pid .. ":" .. field
      else
        if val:find("{name}", 1, true) or val:find("{device}", 1, true) or val:find("{arg}", 1, true) then
          issues[#issues + 1] = pid .. ":unresolved:" .. field
        end
        lines[#lines + 1] = val
      end
    end

    for _, pid in ipairs(ns.Personas.ORDER) do
      local p = ns.Personas.list[pid]
      ns.Personas:Set(pid)
      checkStr(pid, "hello", string.format(p.hello, "Alden"))
      checkStr(pid, "helloNoName", p.helloNoName)
      checkStr(pid, "sub", p.sub)
      checkStr(pid, "placeholder", p.placeholder)
      checkStr(pid, "pitch", p.pitch)
      checkStr(pid, "sample", p.sample)
      checkStr(pid, "notifyOk", p.notifyOk)
      checkStr(pid, "notifyFail", p.notifyFail)
      checkStr(pid, "tooltipThinking", p.tooltipThinking)
      checkStr(pid, "whatsNewTitle", p.whatsNewTitle)
      checkStr(pid, "cancelling", p.cancelling)
      checkStr(pid, "cancelledPartial", ns.Personas:CancelledCopy(true))
      checkStr(pid, "cancelledEmpty", ns.Personas:CancelledCopy(false))
      checkStr(pid, "combatHold", ns.Personas:CombatHoldCopy())
      local vn, vnr = ns.Personas:VersionCopy(true)
      local vo, vor = ns.Personas:VersionCopy(false)
      checkStr(pid, "versionNewer", vn)
      checkStr(pid, "versionNewerRec", vnr)
      checkStr(pid, "versionOlder", vo)
      checkStr(pid, "versionOlderRec", vor)
      checkStr(pid, "restoredOne", ns.Personas:RestoredCopy(1))
      checkStr(pid, "restoredMany", ns.Personas:RestoredCopy(3))
      local rt1, ro1 = ns.Personas:RestoreOfferCopy(1)
      local rt2, ro2 = ns.Personas:RestoreOfferCopy(4)
      local rwt, rw = ns.Personas:RestoreWorkingCopy()
      local rst, rs = ns.Personas:RestoreStalledCopy()
      checkStr(pid, "restoreTitle1", rt1); checkStr(pid, "restoreOfferOne", ro1)
      checkStr(pid, "restoreTitle2", rt2); checkStr(pid, "restoreOfferMany", ro2)
      checkStr(pid, "restoreWorkingTitle", rwt); checkStr(pid, "restoreWorking", rw)
      checkStr(pid, "restoreStalledTitle", rst); checkStr(pid, "restoreStalled", rs)

      for _, c in ipairs(cueCodes) do
        local tmpl = (p.cues and p.cues[c]) or (ns.L.PERSONA_FALLBACK_CUES and ns.L.PERSONA_FALLBACK_CUES[c])
        if not tmpl then
          issues[#issues + 1] = pid .. ":missing-cue:" .. c
        else
          local plain = ns.Personas:CueText(c, nil, 0)
          local withArg = ns.Personas:CueText(c, "100% Frost", 1)
          checkStr(pid, "cue:" .. c, plain)
          checkStr(pid, "cueArg:" .. c, withArg)
          if type(tmpl) == "table" and tmpl.withArg and not withArg:find("100% Frost", 1, true) then
            issues[#issues + 1] = pid .. ":arg-sub:" .. c
          end
        end
      end
      for _, ec in ipairs(errCodes) do
        local h, r, rc = ns.Personas:ErrorCopy(ec)
        if rc ~= ec then
          issues[#issues + 1] = pid .. ":err-resolve:" .. ec
        else
          checkStr(pid, "errH:" .. ec, h)
          checkStr(pid, "errR:" .. ec, r)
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
  assert.equal(issues, '', `missing or broken ADR-0012 copy entries: ${issues}`);
  assert.doesNotMatch(allLines, /\b(?:JSON|MCP|ACP|LLM|API|UTF-8|\.ttf)\b/, 'diegetic copy must contain zero dev jargon');
  assert.doesNotMatch(allLines, /\b(?:wot|fer|gonna|wanna|ya'll|dat|dis)\b/i, 'diegetic copy must avoid phonetic slang');

  // Fizzi and Rizzik preserve their bespoke en/es/de localized strings intact.
  for (const [wowLoc, expectedFizzi, expectedRizzik] of [
    ['enUS', 'Fizzi Sparkwrench|Pocket Gnomish Communicator|Fizzi has an answer!', 'Rizzik Fastfuse|Goblin Deluxe Transmitter|Rizzik closed the deal!'],
    ['esES', 'Fizzi Chispatuerca|Comunicador Gnómico de Bolsillo|¡Fizzi tiene una respuesta!', 'Rizzik Bujíaveloz|Transmisor Goblin Deluxe|¡Rizzik cerró el trato!'],
    ['deDE', 'Fizzi Funkenschlüssel|Gnomischer Taschenkommunikator|Fizzi hat eine Antwort!', 'Rizzik Schnellzünder|Goblin-Deluxe-Sender|Rizzik hat den Deal klargemacht!'],
  ]) {
    const locOut = runLua(`
      local f, r = ns.Personas.list.fizzi, ns.Personas.list.rizzik
      RESULT = f.fullName .. "|" .. f.device .. "|" .. f.notifyOk .. "#" .. r.fullName .. "|" .. r.device .. "|" .. r.notifyOk
    `, {}, ['core/Locale.lua', 'core/CharKey.lua', 'core/Personas.lua'], `GetLocale = function() return "${wowLoc}" end`);
    const [fGot, rGot] = locOut.split('#');
    assert.equal(fGot, expectedFizzi, `${wowLoc} Fizzi bespoke strings preserved`);
    assert.equal(rGot, expectedRizzik, `${wowLoc} Rizzik bespoke strings preserved`);
  }
});

// The Visual Uplink replaced the top-edge strip (ADR-0015): what the player reads about a
// failed send must point at it, not at a screen edge. English names it for every Uplink
// Style; es and de still say runes.
test('unreadable-uplink copy talks about the Visual Uplink, not the old top-edge strip', () => {
  const OLD = /top edge|top-left|top of (your|the) screen|borde superior|esquina superior|oberen? (Rand|Ecke)|strip|franja|Streifen/i;
  for (const lang of ['en', 'es', 'de']) {
    const msg = runInLang(lang, () => t('unreadableUplink'));
    assert.doesNotMatch(msg, OLD, `unreadableUplink (${lang})`);
    assert.match(msg, lang === 'en' ? /Visual Uplink/ : /runa|Rune/, `unreadableUplink (${lang}) names it`);
  }
  for (const lang of ['es', 'de']) assert.notEqual(messagesFor(lang).unreadableUplink, messagesFor('en').unreadableUplink, `${lang} carries its own text`);

  const locale = fs.readFileSync(path.join(ADDON_SRC, 'core', 'Locale.lua'), 'utf8');
  const cues = [...locale.matchAll(/unreadable = \{\s*headline = "([^"]*)",\s*recovery = "([^"]*)"/g)];
  assert.equal(cues.length, 3, 'Fizzi, Rizzik, and fallback unreadable error copy');
  for (const [, headline, recovery] of cues) {
    assert.doesNotMatch(headline + ' ' + recovery, OLD);
    assert.match(headline + ' ' + recovery, /Visual Uplink/);
    assert.doesNotMatch(headline + ' ' + recovery, /rune/i, 'runes are only one Uplink Style');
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
