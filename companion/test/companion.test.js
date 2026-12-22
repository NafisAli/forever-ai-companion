// Companion side: install into a fake WoW folder, process a screenshot
// request with the "echo" provider, and check what the addon would load.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADDON_NAME, loadConfig } from '../src/config.js';
import { ADDON_COMPARTMENT_FUNC, ADDON_SAVED_VARS, DISPLAY_NAME } from '../src/identity.js';
import { POOL_SIZE, createDownlink, decodeSlotFont } from '../src/downlink/pool.js';
import { FRAME_TYPE } from '../src/downlink/frame.js';
import { install } from '../src/install.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { readRequest } from '../src/uplink/watcher.js';
import { cleanAnswer, buildSystem, flattenPrompt } from '../src/context/prompt.js';
import { anthropicWebTools, ask, canSearch, openaiUsage } from '../src/providers/index.js';
import { claudeCodeArgs } from '../src/providers/index.js';
import { applyPreset } from '../src/config.js';
import { t } from '../src/i18n.js';
import { encodePNG, renderGrid, runLua } from './helpers.js';

function tempWow() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-wow-'));
  fs.mkdirSync(path.join(dir, 'Interface', 'AddOns'), { recursive: true });
  return dir;
}

test('install creates addon and Metric Font Slot Pool (zero legacy S01..S50 or sig/)', (t) => {
  const wowDir = tempWow();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-data-'));
  t.after(() => {
    fs.rmSync(wowDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir };
  const p = install(cfg, { log: () => {}, wowRunning: false, stateFile: path.join(dataDir, 'state.json') });
  const tocPath = path.join(p.addonDir, `${ADDON_NAME}.toc`);
  assert.ok(fs.existsSync(tocPath));
  const toc = fs.readFileSync(tocPath, 'utf8');
  assert.match(toc, new RegExp(`^## Title: ${DISPLAY_NAME}$`, 'm'));
  assert.match(toc, new RegExp(`^## SavedVariables: ${ADDON_SAVED_VARS}$`, 'm'));
  assert.match(toc, new RegExp(`^## AddonCompartmentFunc: ${ADDON_COMPARTMENT_FUNC}$`, 'm'));
  assert.equal(fs.statSync(p.downlinkSlot(1)).size, 0);
  assert.equal(fs.statSync(p.downlinkSlot(POOL_SIZE)).size, 0);
  assert.ok(fs.statSync(p.sentinelFont).size > 0);
  assert.equal(decodeSlotFont(fs.readFileSync(p.sentinelFont)).isSentinel, true);
  assert.equal(fs.existsSync(p.slotDir(1)), false, 'no legacy S01 folder');
  assert.equal(fs.existsSync(p.sigDir), false, 'no legacy sig/ folder');
});

test('screenshot request -> Metric Font .ttf reply decoded by addon Lua', async (t) => {
  const wowDir = tempWow();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-data-'));
  t.after(() => {
    fs.rmSync(wowDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const stateFile = path.join(dataDir, 'state.json');
  const cfg = { ...loadConfig(path.join(os.tmpdir(), 'no-config.json')), wowDir, provider: 'echo' };
  const p = install(cfg, { log: () => {}, wowRunning: false, poolSize: 10, stateFile });
  const downlink = createDownlink({ wowDir, stateFile, poolSize: 10 });
  const gen = downlink.getState().poolGen;

  // The addon builds the request (real Lua) and "takes the screenshot".
  const out = runLua(`
    local json = ns.Json.Encode({ v = 2, id = "abc123", downlink = { gen = ${gen}, nextSlot = 2 }, lang = "es", question = "¿Dónde estoy?",
      context = { character = { name = "Thoradin", class = "Paladín", level = 24, race = "Enano" },
                  position = { zone = "Montañas de Alterac", x = 38.2, y = 46.7 } } })
    local W, H, cells = ns.Uplink.BuildGrid(ns.Uplink.Frame(json), 240)
    RESULT = W .. "," .. H .. "," .. table.concat(cells, ",")`);
  const [W, H, ...cells] = out.split(',').map(Number);
  const shot = path.join(p.screenshots, 'WoWScrnShot_111226_211500.png');
  fs.writeFileSync(shot, encodePNG(renderGrid(W, H, cells, { pitch: 6.2, noise: 5 })));

  const req = readRequest(shot);
  assert.equal(req.question, '¿Dónde estoy?');

  const logs = [];
  const dispatcher = createTurnDispatcher({
    cfg, downlink, system: buildSystem(''), contextCache: {}, transcripts: null, usageLedger: null, log: (m) => logs.push(m),
  });
  const answer = await dispatcher.submit(req);
  assert.ok(answer.ok);
  // The request came from a Spanish game client: the app answers in Spanish.
  assert.match(answer.answer, /Thoradin, Enano Paladín nivel 24/);
  assert.match(answer.answer, /Prueba de conexión OK/);
  // ...but the companion's own log stays English whatever the player's language.
  assert.ok(logs.includes('Sections sent: character, position · unchanged: (none)'), logs.join('\n'));
  assert.ok(logs.some((m) => /^Reply \(.+, \d+\.\d s\):\n/.test(m)), logs.join('\n'));

  // The addon reported nextSlot = 2 in the same poolGen, so slot 1 stayed 0 bytes,
  // slot 2 got the immediate CONTROL(ack), and slot 3 got the REPLY .ttf.
  assert.equal(fs.statSync(p.downlinkSlot(1)).size, 0);
  assert.ok(fs.statSync(p.downlinkSlot(2)).size > 0);
  assert.ok(fs.statSync(p.downlinkSlot(3)).size > 0);
  assert.equal(downlink.getState().nextSlot, 4);

  // Same request again (e.g. duplicate screenshot) is ignored.
  assert.equal(await dispatcher.submit(req), null);

  // Verify the written .ttf slots decode cleanly via JS DownlinkCodec.
  const ack = decodeSlotFont(fs.readFileSync(p.downlinkSlot(2)));
  assert.equal(ack.type, FRAME_TYPE.CONTROL);
  assert.equal(ack.payload.kind, 'ack');
  assert.equal(ack.payload.id, 'abc123');
  const decoded = decodeSlotFont(fs.readFileSync(p.downlinkSlot(3)));
  assert.equal(decoded.type, FRAME_TYPE.REPLY);
  assert.equal(decoded.payload.id, 'abc123');
  assert.equal(decoded.payload.ok, true);
  assert.equal(decoded.payload.gen, gen);
  assert.equal(decoded.payload.text, answer.answer);
});

test('cleanAnswer strips markdown and emoji for the WoW font', () => {
  const raw = '## Ruta\n**Minas de la Muerte** 🗡️ es tu mejor opción.\n* Ve a `Páramos de Poniente (42, 72)`\n\n\n\nSuerte';
  assert.equal(cleanAnswer(raw), '{{h:Ruta}}\n{{b:Minas de la Muerte}} es tu mejor opción.\n- Ve a Páramos de Poniente (42, 72)\n\nSuerte');
});

test('subscription mode runs Claude Code as a plain chat model', () => {
  const args = claudeCodeArgs({ model: 'sonnet', effort: 'low' }, 'C:\\tmp\\sys.txt', false);
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(at('--system-prompt-file'), 'C:\\tmp\\sys.txt');
  assert.ok(args.includes('--no-session-persistence'), 'nothing saved in ~/.claude/projects');
  assert.equal(at('--tools'), '', 'no tools');
  assert.equal(at('--setting-sources'), '', 'no user settings or CLAUDE.md');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(at('--model'), 'sonnet');
  assert.equal(at('--effort'), 'low');
  // Through cmd.exe (claude.cmd) the empty values must be quoted to survive.
  const viaShell = claudeCodeArgs({ model: 'default' }, 'x', true);
  assert.equal(viaShell[viaShell.indexOf('--tools') + 1], '""');
  assert.ok(!viaShell.includes('--model'), '"default" leaves the plan default');
  // The prompt sent on stdin no longer repeats the system prompt.
  assert.ok(!flattenPrompt(null, [{ role: 'user', content: 'hola' }]).startsWith('null'));
  // The model picked in the window reaches the provider.
  const cfg = applyPreset({ preset: 'claude-code', models: { 'claude-code': 'haiku' }, claudeCode: { bin: 'claude' } });
  assert.equal(cfg.provider, 'claude-code');
  assert.equal(cfg.claudeCode.model, 'haiku');
});
test('Grok: xAI with low reasoning effort, its reasoning tokens counted, out of credit told apart', async () => {
  const cfg = applyPreset({ preset: 'grok', keys: { grok: 'xai-test' }, timeoutMs: 5000 });
  assert.equal(cfg.provider, 'openai');
  assert.equal(cfg.openai.baseUrl, 'https://api.x.ai/v1');
  assert.equal(cfg.openai.model, 'grok-4.3');
  assert.equal(applyPreset({ preset: 'grok', models: { grok: 'grok-4.7' } }).openai.model, 'grok-4.7');
  // Each AI keeps its own reasoning; Ollama gets none.
  assert.deepEqual(applyPreset({ ...cfg, preset: 'chatgpt' }).openai.params, { reasoning_effort: 'low' });
  assert.equal(applyPreset({ ...cfg, preset: 'ollama' }).openai.params, null);
  const subs = { efforts: { 'claude-code': 'high', codex: 'medium', claude: 'medium' } };
  assert.equal(applyPreset({ ...subs, preset: 'claude-code', claudeCode: { effort: 'low' } }).claudeCode.effort, 'high');
  assert.equal(applyPreset({ ...subs, preset: 'codex', codex: { effort: 'low' } }).codex.effort, 'medium');
  assert.equal(applyPreset({ ...subs, preset: 'claude', anthropic: { effort: 'low' } }).anthropic.effort, 'medium');
  assert.equal(applyPreset({ preset: 'claude-code', claudeCode: { effort: 'low' } }).claudeCode.effort, 'low', 'recommended by default');
  // The player can choose more thinking; anything unknown falls back to low.
  assert.deepEqual(applyPreset({ preset: 'grok', efforts: { grok: 'high' } }).openai.params, { reasoning_effort: 'high' });
  assert.deepEqual(applyPreset({ preset: 'grok', efforts: { grok: 'xhigh' } }).openai.params, { reasoning_effort: 'low' });
  assert.deepEqual(applyPreset({ preset: 'gemini', efforts: { grok: 'high', gemini: 'medium' } }).openai.params, { reasoning_effort: 'medium' });

  const realFetch = globalThis.fetch;
  const calls = [];
  const reply = (status, body) => { globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify(body), { status }); }; };
  try {
    // xAI's own example: completion_tokens leaves out the 94 reasoning tokens it bills.
    reply(200, { model: 'grok-4.3', choices: [{ message: { content: 'Hola' } }],
      usage: { prompt_tokens: 32, completion_tokens: 9, total_tokens: 135, prompt_tokens_details: { cached_tokens: 6 }, completion_tokens_details: { reasoning_tokens: 94 } } });
    const out = await ask(cfg, 'system', [{ role: 'user', content: 'hi' }]);
    assert.equal(out.text, 'Hola');
    assert.deepEqual(out.usage, { input: 32, cached: 6, output: 103 });
    assert.equal(calls[0].url, 'https://api.x.ai/v1/chat/completions');
    assert.equal(calls[0].init.headers.authorization, 'Bearer xai-test');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.model, 'grok-4.3');

    reply(403, { code: 'forbidden', error: 'Your newly created team doesn\'t have any credits yet.' });
    await assert.rejects(ask(cfg, 's', []), { message: t('apiNoCredit') });
    reply(400, { error: 'Incorrect API key provided: xa***st.' });
    await assert.rejects(ask(cfg, 's', []), { message: t('badKey') });
    reply(429, { error: 'Too many requests' });
    await assert.rejects(ask(cfg, 's', []), { message: t('apiRateLimit') });
  } finally {
    globalThis.fetch = realFetch;
  }
  // Gemini: the current Flash by default, quick thinking; a retired model says so.
  const gem = applyPreset({ preset: 'gemini', keys: { gemini: 'AIza-test' }, timeoutMs: 5000 });
  assert.equal(gem.openai.model, 'gemini-4-hydrogen');
  assert.deepEqual(gem.openai.params, { reasoning_effort: 'low' });
  try {
    reply(404, [{ error: { code: 404, message: 'This model models/gemini-2.5-flash is no longer available to new users.' } }]);
    await assert.rejects(ask({ ...gem, openai: { ...gem.openai, model: 'gemini-2.5-flash' } }, 's', []), { message: t('modelGone', { model: 'gemini-2.5-flash' }) });
    // Overloaded (503): tried again, and answered on the retry.
    let n = 0;
    globalThis.fetch = async () => (++n === 1 ? new Response('{"error":{"code":503,"message":"The model is overloaded."}}', { status: 503 })
      : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }));
    assert.equal((await ask({ ...gem, busyRetryMs: [1, 1] }, 's', [])).text, 'ok');
    assert.equal(n, 2);
    // Still overloaded after the retries: says so.
    reply(503, { error: { code: 503, message: 'The model is overloaded.' } });
    await assert.rejects(ask({ ...gem, busyRetryMs: [1, 1] }, 's', []), { message: t('apiBusy') });
  } finally {
    globalThis.fetch = realFetch;
  }
  // OpenAI already counts reasoning inside completion_tokens: unchanged.
  assert.deepEqual(openaiUsage({ prompt_tokens: 10, completion_tokens: 50, total_tokens: 60, completion_tokens_details: { reasoning_tokens: 40 } }), { input: 10, cached: 0, output: 50 });
});
test('each assistant has its own personality over the same rules', () => {
  const fizzi = buildSystem('', 'fizzi');
  const rizzik = buildSystem('', 'rizzik');
  assert.match(fizzi, /Fizzi Sparkwrench/, 'English names by default');
  assert.match(rizzik, /Rizzik Fastfuse/);
  assert.ok(!rizzik.includes('Fizzi'), 'no mixing of personalities');
  for (const s of [fizzi, rizzik]) assert.match(s, /Answer format/);
  assert.match(buildSystem('', undefined), /Fizzi/, 'old addons without the field get Fizzi');
  assert.match(buildSystem('', '<script>'), /Fizzi/, 'unknown names are ignored');
  assert.match(buildSystem('Server fact', 'rizzik'), /Server knowledge[\s\S]*Server fact/);
  // Spanish players: Spanish names, and the AI is told the client is in Spanish.
  const es = buildSystem('', 'fizzi', { lang: 'es' });
  assert.match(es, /Fizzi Chispatuerca/);
  assert.match(es, /client is in Spanish/);
  assert.match(buildSystem('', 'rizzik', { client: { locale: 'esMX' } }), /Rizzik Bujíaveloz/, 'old addons: from the client locale');
  assert.match(fizzi, /client is in English/);
});
test('personas vary their flavor instead of repeating one catchphrase', () => {
  const fizzi = buildSystem('', 'fizzi');
  const rizzik = buildSystem('', 'rizzik');
  // Live #45: a single quoted example made Rizzik open almost every reply with "time is money".
  assert.ok(!/investment \("time is money, pal"\)/.test(rizzik), 'no single anchoring catchphrase');
  assert.match(rizzik, /[Tt]ime is money[^.]*at most once/, 'the trademark line is rationed');
  const idioms = (rizzik.match(/"[^"]+"/g) || []).filter((q) => !/pal|boss|partner|socio|jefe|colega|Partner|Chef|Kumpel|Goblin Deluxe Transmitter/.test(q));
  assert.ok(idioms.length >= 6, `a varied pool of goblin idioms, got ${idioms.length}`);
  for (const s of [fizzi, rizzik]) {
    assert.match(s, /[Nn]ever reuse a catchphrase, opener or sign-off you already used earlier in this chat/);
  }
});
test('the AI knows WoW Forever and searches only when it can', () => {
  const withSearch = buildSystem('', 'fizzi', { canSearch: true });
  const without = buildSystem('', 'fizzi', { canSearch: false });
  assert.match(withSearch, /November 4, 2026/, 'explains Forever is newer than the model');
  assert.match(withSearch, /The Drowned City/, 'built-in Forever guide is included');
  assert.match(withSearch, /## Searching the internet/);
  assert.match(without, /You cannot search the internet/);
  assert.match(withSearch, /Never include links/);

  // Which providers search, and with what.
  assert.equal(canSearch({ provider: 'claude-code' }), true);
  assert.equal(canSearch({ provider: 'anthropic', webSearch: false }), false);
  assert.equal(canSearch({ provider: 'openai' }), false);
  assert.deepEqual(anthropicWebTools('claude-opus-5-5').map((t) => t.type), ['web_search_20260209', 'web_fetch_20260209']);
  assert.deepEqual(anthropicWebTools('claude-haiku-5-5').map((t) => t.type), ['web_search_20250305']);

  // Subscription: only web tools, allowed without asking.
  const args = claudeCodeArgs({ model: 'sonnet' }, 'x', false, { webSearch: true });
  assert.equal(args[args.indexOf('--tools') + 1], 'WebSearch,WebFetch');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'WebSearch,WebFetch');
});

test('answers never carry links or source lists (the game cannot open them)', () => {
  const raw = 'La entrada está en Tuercespina (21, 28), según [Warcraft Tavern](https://www.warcrafttavern.com/forever/guides/x/).\n\nFuentes:\n- [Guía](https://example.com)';
  const out = cleanAnswer(raw);
  assert.equal(out, 'La entrada está en Tuercespina (21, 28), según Warcraft Tavern.');
  assert.equal(cleanAnswer('Mira https://wowhead.com/quest=70 para más.'), 'Mira  para más.'.replace('  ', ' '));
});
test('Failed desktop API calls are logged in English (#45)', async (t) => {
  const { createServer } = await import('../src/app/server.js');
  const lines = [];
  const server = createServer({ testAI: async () => { throw new Error('Claude Code returned no answer.'); } }, { log: (s) => lines.push(s) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/test-ai`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forever-ai-companion': '1' },
    body: '{}',
  });
  assert.equal(res.status, 400);
  assert.deepEqual(lines, ['Error in /api/test-ai: Claude Code returned no answer.']);
});

test('The AI test uses a sample character in the app language, not always the Spanish one (#45)', async () => {
  const { sampleContext } = await import('../src/assets.js');
  const en = sampleContext('en');
  assert.equal(en.client.locale, 'enUS');
  assert.equal(en.character.class, 'Paladin');
  assert.doesNotMatch(JSON.stringify(en), /[áéíóúñ]|Montañas|Minas|Herrería/);
  assert.equal(sampleContext('de').client.locale, 'enUS');
  assert.equal(sampleContext('es').client.locale, 'esES');
  // The prompt's language rules follow that locale.
  assert.match(buildSystem('', 'fizzi', { client: en.client }), /game client is in English/);
});
