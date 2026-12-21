// Legacy Anthropic direct API provider (untouched quarantine).
import { err } from '../../i18n.js';

function tokenUsage(input = 0, cached = 0, output = 0) {
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  return { input: n(input), cached: n(cached), output: n(output) };
}

function addUsage(total, u) {
  return total ? tokenUsage(total.input + u.input, total.cached + u.cached, total.output + u.output) : u;
}

function canSearch(cfg) {
  return cfg.webSearch !== false && ['claude-code', 'anthropic', 'codex', 'antigravity'].includes(cfg.provider);
}

// Models that accept server-side refusal fallbacks (`fallbacks: "default"`).
export const FALLBACK_MODELS = new Set(['claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

// Server-side web tools for the Claude API. The newest variants (dynamic
// filtering) need Opus/Sonnet 4.6 or later; Haiku uses the basic web search.
export function anthropicWebTools(model) {
  if (/haiku/.test(model)) return [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }];
  return [
    { type: 'web_search_20260209', name: 'web_search', max_uses: 3 },
    { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 2 },
  ];
}

export async function anthropic(cfg, system, messages) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const c = cfg.anthropic;
  const client = new Anthropic(c.apiKey ? { apiKey: c.apiKey } : {});
  const params = {
    model: c.model,
    max_tokens: c.maxTokens,
    // Stable prefix (rules + server knowledge) first so it can be cached.
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages,
    output_config: { effort: c.effort },
  };
  if (canSearch(cfg)) params.tools = anthropicWebTools(c.model);
  const send = (p) => (c.fallbacks && FALLBACK_MODELS.has(c.model)
    ? client.beta.messages.create({ ...p, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { timeout: cfg.timeoutMs })
    : client.messages.create(p, { timeout: cfg.timeoutMs }));
  let response;
  let usage = null;
  const rawUsages = [];
  const count = (r) => {
    const u = r?.usage;
    if (!u) return;
    rawUsages.push(u);
    const cached = u.cache_read_input_tokens || 0;
    usage = addUsage(usage, tokenUsage((u.input_tokens || 0) + cached + (u.cache_creation_input_tokens || 0), cached, u.output_tokens));
  };
  try {
    response = await send(params);
    count(response);
    // A long web search can pause the turn: send it back and the server resumes.
    for (let i = 0; i < 3 && response.stop_reason === 'pause_turn'; i++) {
      response = await send({ ...params, messages: [...messages, { role: 'assistant', content: response.content }] });
      count(response);
    }
  } catch (error) {
    let outErr = error;
    if (error instanceof Anthropic.AuthenticationError) {
      outErr = err('claudeBadKey');
    } else if (error instanceof Anthropic.PermissionDeniedError) {
      outErr = err('claudeNoPermission');
    } else if (error instanceof Anthropic.RateLimitError) {
      outErr = err('apiRateLimit');
    } else if (error instanceof Anthropic.BadRequestError) {
      outErr = err('apiRejected', { error: error.message });
    } else if (error instanceof Anthropic.APIError) {
      outErr = err('anthropicError', { status: error.status ?? 'network', error: error.message });
    }
    if ((usage || rawUsages.length > 0) && outErr && typeof outErr === 'object') {
      outErr.usageTelemetry = {
        usage,
        rawUsage: rawUsages.length === 0 ? null : rawUsages.length === 1 ? rawUsages[0] : rawUsages,
        resolvedModel: response?.model || null,
        effort: c.effort || null,
        webSearchEnabled: canSearch(cfg),
      };
    }
    throw outErr;
  }
  const rawUsage = rawUsages.length === 0 ? null : rawUsages.length === 1 ? rawUsages[0] : rawUsages;
  if (response.stop_reason === 'refusal') {
    const refErr = err('refused');
    refErr.usageTelemetry = {
      usage,
      rawUsage,
      resolvedModel: response.model || null,
      effort: c.effort || null,
      webSearchEnabled: canSearch(cfg),
    };
    throw refErr;
  }
  // With web search the answer comes in several text blocks (one per citation).
  let text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (response.stop_reason === 'max_tokens') text += ' [...]';
  return {
    text,
    model: response.model,
    resolvedModel: response.model,
    usage,
    rawUsage,
    telemetry: {
      effort: c.effort || null,
      webSearchEnabled: canSearch(cfg),
      ...(rawUsages.length > 1 ? { extras: { pauseTurnSteps: rawUsages.length } } : {}),
    },
  };
}
