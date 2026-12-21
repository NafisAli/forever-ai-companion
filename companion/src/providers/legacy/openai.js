// Legacy OpenAI-compatible API provider (OpenAI, Gemini, Grok, Ollama; untouched quarantine).
import { err } from '../../i18n.js';

function tokenUsage(input = 0, cached = 0, output = 0) {
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  return { input: n(input), cached: n(cached), output: n(output) };
}

// Waits between tries when the provider is overloaded (503) or hiccups (500).
export const BUSY_RETRY_MS = [2000, 5000];

export async function openaiCompatible(cfg, system, messages) {
  const c = cfg.openai;
  const key = c.apiKey || (c.apiKeyEnv && process.env[c.apiKeyEnv]);
  const signal = AbortSignal.timeout(cfg.timeoutMs);
  const send = () => fetch(`${c.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ ...(c.params || {}), model: c.model, messages: [{ role: 'system', content: system }, ...messages] }),
    signal,
  });
  let res = await send();
  for (const wait of cfg.busyRetryMs ?? BUSY_RETRY_MS) {
    if (res.status !== 503 && res.status !== 500) break;
    await res.body?.cancel();
    await new Promise((r) => setTimeout(r, wait));
    res = await send();
  }
  if (res.status === 503) throw err('apiBusy');
  const failure = res.ok ? '' : await res.text();
  // No credit left (xAI answers 403, OpenAI 429 "insufficient_quota"): not a wrong key.
  if ([402, 403, 429].includes(res.status) && /credit|insufficient_quota|spending limit|billing/i.test(failure)) throw err('apiNoCredit');
  if (res.status === 401 || res.status === 403 || (res.status === 400 && /api[_ ]?key/i.test(failure))) {
    throw err('badKey');
  }
  if (res.status === 429) throw err('apiRateLimit');
  // The provider retired the model (Gemini: "models/x is no longer available").
  if (res.status === 404 && /model/i.test(failure)) {
    const e = err('modelGone', { model: c.model });
    e.code = 'modelGone';
    e.status = res.status;
    throw e;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${failure.slice(0, 300)}`);
  const json = await res.json();
  const text = json.choices?.[0]?.message?.content;
  const resolvedModel = json.model || c.model;
  if (!text) {
    const emptyErr = err('noText');
    if (json.usage) {
      emptyErr.usageTelemetry = {
        usage: openaiUsage(json.usage),
        rawUsage: json.usage,
        resolvedModel,
        effort: c.params?.reasoning_effort || null,
        webSearchEnabled: false,
      };
    }
    throw emptyErr;
  }
  return {
    text,
    model: resolvedModel,
    resolvedModel,
    usage: openaiUsage(json.usage),
    rawUsage: json.usage || null,
    telemetry: {
      effort: c.params?.reasoning_effort || null,
      webSearchEnabled: false,
    },
  };
}

// OpenAI counts reasoning inside completion_tokens; xAI (Grok) doesn't, but
// bills it, and its total_tokens includes it: output = total - prompt.
export function openaiUsage(u) {
  if (!u) return null;
  const output = Math.max(u.completion_tokens || 0, (u.total_tokens || 0) - (u.prompt_tokens || 0));
  return tokenUsage(u.prompt_tokens, u.prompt_tokens_details?.cached_tokens, output);
}
