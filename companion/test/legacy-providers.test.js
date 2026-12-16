// Offline smoke tests for quarantined legacy API providers (`providers/legacy/anthropic.js`
// and `providers/legacy/openai.js`) using mocked `globalThis.fetch`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPreset, loadConfig } from '../src/config.js';
import { runInLang, t } from '../src/i18n.js';
import { BUSY_RETRY_MS, openaiCompatible, openaiUsage } from '../src/providers/legacy/openai.js';
import { FALLBACK_MODELS, anthropic, anthropicWebTools } from '../src/providers/legacy/anthropic.js';
import { ask } from '../src/providers/index.js';

test('legacy openaiCompatible provider handles completions, usage, 503 retries, and HTTP errors', async (ctx) => {
  const realFetch = globalThis.fetch;
  ctx.after(() => { globalThis.fetch = realFetch; });

  const cfg = applyPreset({ ...loadConfig('nonexistent-config.json'), preset: 'chatgpt', keys: { chatgpt: 'sk-test' }, timeoutMs: 5000 });
  assert.deepEqual(BUSY_RETRY_MS, [2000, 5000]);

  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    if (attempts === 1) return new Response('overloaded', { status: 503 });
    return new Response(JSON.stringify({
      model: 'gpt-5-mini',
      choices: [{ message: { content: 'Go to Westfall.' } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 } },
    }), { status: 200 });
  };

  const res = await openaiCompatible({ ...cfg, busyRetryMs: [1, 1] }, 'System', [{ role: 'user', content: 'Where?' }]);
  assert.equal(attempts, 2);
  assert.equal(res.text, 'Go to Westfall.');
  assert.deepEqual(res.usage, { input: 100, cached: 40, output: 20 });
  assert.deepEqual(openaiUsage({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 25 }), { input: 10, cached: 0, output: 15 });

  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid api key' }), { status: 401 });
  await assert.rejects(runInLang('en', () => ask(cfg, 's', [])), { message: t('badKey') });

  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'rate limit' }), { status: 429 });
  await assert.rejects(runInLang('en', () => ask(cfg, 's', [])), { message: t('apiRateLimit') });
});

test('legacy anthropic provider handles messages, pause_turn continuation, usage, and refusal', async (ctx) => {
  const realFetch = globalThis.fetch;
  ctx.after(() => { globalThis.fetch = realFetch; });

  assert.equal(FALLBACK_MODELS.has('claude-opus-5-5'), true);
  assert.equal(anthropicWebTools('claude-haiku-5-5').length, 1);
  assert.equal(anthropicWebTools('claude-sonnet-5-5').length, 2);

  const cfg = {
    ...loadConfig('nonexistent-config.json'),
    provider: 'anthropic',
    webSearch: true,
    timeoutMs: 5000,
    anthropic: { model: 'claude-sonnet-5-5', effort: 'low', maxTokens: 1000, apiKey: 'sk-ant-test', fallbacks: false },
  };

  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    const body = calls === 1
      ? {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        stop_reason: 'pause_turn',
        content: [{ type: 'text', text: 'Checking ' }],
        usage: { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 10 },
      }
      : {
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Wailing Caverns.' }],
        usage: { input_tokens: 3, cache_read_input_tokens: 120, cache_creation_input_tokens: 0, output_tokens: 15 },
      };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const ok = await anthropic(cfg, 'You are Fizzi.', [{ role: 'user', content: 'Where?' }]);
  assert.equal(calls, 2);
  assert.equal(ok.text, 'Wailing Caverns.');
  assert.deepEqual(ok.usage, { input: 248, cached: 220, output: 25 });

  globalThis.fetch = async () => new Response(JSON.stringify({
    id: 'msg_3',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    stop_reason: 'refusal',
    content: [],
    usage: { input_tokens: 10, output_tokens: 0 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  await assert.rejects(runInLang('en', () => ask(cfg, 'You are Fizzi.', [{ role: 'user', content: 'Nope' }])), { message: t('refused') });
});
