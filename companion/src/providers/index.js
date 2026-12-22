// AI provider dispatcher. ACP providers (`antigravity`, `claude-code`) share
// one deep `AcpEngine`; legacy non-ACP providers (`anthropic`, `openai`,
// `codex`, and fallback `claude -p`) remain untouched behind the same seam.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flattenPrompt, splitSystemDetails } from '../context/prompt.js';
import { spawnArgs } from '../claude-code.js';
import { err, t } from '../i18n.js';
import {
  CODEX_DISABLE, CODEX_MODELS, CODEX_MUST_DISABLE, codexArgs, codexAuthStatus, findCodex, friendlyCodexError, parseCodexEvents,
  rejectedCodexFeatures, shellQuote,
} from './legacy/codex.js';
import { anthropic, anthropicWebTools } from './legacy/anthropic.js';
import { BUSY_RETRY_MS, openaiCompatible, openaiUsage } from './legacy/openai.js';
import catalog from '../models/catalog.js';
import { withModelRepair } from '../models/repair.js';
import { createAcpEngine } from '../acp/engine.js';
import { askAntigravity } from '../acp/antigravity.js';
import { askClaudeCode, claudeCodeArgs, claudeCodeUsage } from '../acp/claude.js';
import { createCompactionCoordinator } from '../context/compactor.js';
import { createCompanionMemory } from '../context/memory.js';
import { createWowMcpServer } from '../context/wow-mcp.js';
import { getUsageLedger } from '../usage/index.js';

export {
  BUSY_RETRY_MS,
  anthropicWebTools,
  claudeCodeArgs,
  claudeCodeUsage,
  openaiUsage,
  splitSystemDetails,
};

// Tokens an answer used, the same shape for every provider (shown in the game):
// input = everything the AI read (including what came from the cache),
// cached = the part of input read from the cache, output = what it wrote.
export function tokenUsage(input = 0, cached = 0, output = 0) {
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  return { input: n(input), cached: n(cached), output: n(output) };
}

// Providers that can search the web (WoW Forever is newer than the models).
export function canSearch(cfg) {
  return cfg.webSearch !== false && ['claude-code', 'anthropic', 'codex', 'antigravity'].includes(cfg.provider);
}

function run(bin, args, input, timeoutMs, cwd, shell = process.platform === 'win32', env = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, shell, windowsHide: true, ...(env ? { env } : {}) });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(err('tooSlow', { bin }));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(err('cannotRun', { bin, error: e.message }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else {
        const e = err('exitCode', { bin, code, output: (stderr || stdout).slice(0, 300) });
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
      }
    });
    child.stdin.end(input);
  });
}

// An empty working folder so CLI agents have nothing local to read or edit.
export function sandboxDir() {
  const dir = path.join(os.tmpdir(), 'forever-ai-companion-cli');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// A newer Codex may no longer know a feature we turn off, and rejects the
// whole call. Only the feature it names is dropped and the call retried; one
// of CODEX_MUST_DISABLE, or an error that names nothing we sent, fails closed.
export async function callWithoutFeatures(call, disable = CODEX_DISABLE) {
  let list = [...disable];
  for (;;) {
    try {
      return await call(list);
    } catch (e) {
      const named = rejectedCodexFeatures(`${e.stderr || ''} ${e.message}`);
      if (!named) throw e;
      const unsafe = named.find((f) => CODEX_MUST_DISABLE.includes(f)) || (named.some((f) => list.includes(f)) ? null : named[0] || '?');
      if (unsafe) {
        const failure = err('codexUnsafe', { feature: unsafe });
        failure.stdout = '';
        throw failure;
      }
      list = list.filter((f) => !named.includes(f));
    }
  }
}

// Codex only: it still offers its agent tools, so say they are not for this.
const CODEX_NOTE = `## Tools
Do not run commands or read or write files: nothing on this PC helps answer. Answer directly from the character data, the guide and, if allowed above, a web search.`;

let codexLogin = { ok: false, at: 0 };

// Codex CLI: uses the ChatGPT Plus / Pro plan you are signed into.
async function codex(cfg, system, messages) {
  const c = cfg.codex;
  const found = findCodex(c.bin);
  if (!found) {
    throw err('codexMissing');
  }
  // Signed out, Codex retries for ~30 s before failing: check first (cheap, local).
  if (!codexLogin.ok || Date.now() - codexLogin.at > 10 * 60000) {
    const s = await codexAuthStatus(found.path);
    if (!s.loggedIn) throw new Error(friendlyCodexError('not logged in'));
    codexLogin = { ok: true, at: Date.now() };
  }
  const { file, shell } = spawnArgs(found.path);
  const work = sandboxDir();
  const stamp = `${process.pid}-${Date.now()}`;
  const instructionsFile = path.join(work, `codex-system-${stamp}.txt`);
  const outFile = path.join(work, `codex-answer-${stamp}.txt`);
  fs.writeFileSync(instructionsFile, `${system}\n\n${CODEX_NOTE}`);
  const call = (disable) => {
    const args = codexArgs(c, { instructionsFile, outFile, workDir: work, webSearch: canSearch(cfg), disable });
    return run(file, shell ? shellQuote(args) : args, flattenPrompt(null, messages), cfg.timeoutMs, work, shell);
  };
  let out;
  try {
    out = await callWithoutFeatures(call);
  } catch (e) {
    out = e.stdout;
    const parsed = parseCodexEvents(out);
    if (parsed.error) {
      if (/401|unauthori[sz]ed/i.test(parsed.error)) codexLogin = { ok: false, at: 0 };
      const wrapped = new Error(friendlyCodexError(parsed.error));
      if (parsed.usage) {
        wrapped.usageTelemetry = {
          usage: tokenUsage(parsed.usage.input_tokens, parsed.usage.cached_input_tokens, parsed.usage.output_tokens),
          rawUsage: parsed.usage,
          resolvedModel: c.model && c.model !== 'default' ? c.model : null,
          effort: c.effort || null,
          webSearchEnabled: canSearch(cfg),
        };
      }
      throw wrapped;
    }
    if (parsed.usage && e && typeof e === 'object') {
      e.usageTelemetry = {
        usage: tokenUsage(parsed.usage.input_tokens, parsed.usage.cached_input_tokens, parsed.usage.output_tokens),
        rawUsage: parsed.usage,
        resolvedModel: c.model && c.model !== 'default' ? c.model : null,
        effort: c.effort || null,
        webSearchEnabled: canSearch(cfg),
      };
    }
    throw e;
  } finally {
    fs.rmSync(instructionsFile, { force: true });
  }
  const parsed = parseCodexEvents(out);
  let text = parsed.text;
  try { text = fs.readFileSync(outFile, 'utf8') || text; } catch { /* use the event stream */ }
  fs.rmSync(outFile, { force: true });
  const u = parsed.usage;
  const resolvedModel = c.model && c.model !== 'default' ? c.model : null;
  if (!text.trim()) {
    const emptyErr = new Error(parsed.error ? friendlyCodexError(parsed.error) : t('codexNoAnswer'));
    if (u) {
      emptyErr.usageTelemetry = {
        usage: tokenUsage(u.input_tokens, u.cached_input_tokens, u.output_tokens),
        rawUsage: u,
        resolvedModel,
        effort: c.effort || null,
        webSearchEnabled: canSearch(cfg),
      };
    }
    throw emptyErr;
  }
  const name = CODEX_MODELS[c.model];
  return {
    text,
    model: `${name || 'ChatGPT'} · ${t('yourSubscription')}`,
    resolvedModel,
    usage: u ? tokenUsage(u.input_tokens, u.cached_input_tokens, u.output_tokens) : null,
    rawUsage: u || null,
    telemetry: {
      effort: c.effort || null,
      webSearchEnabled: canSearch(cfg),
    },
  };
}

const acpEngine = createAcpEngine();
const companionMemory = createCompanionMemory();
const wowMcpServer = createWowMcpServer({ memory: companionMemory });
let compactionSummaryHook = null;
const acpCompactor = createCompactionCoordinator({
  engine: acpEngine,
  memory: companionMemory,
  usageLedger: getUsageLedger(),
  onCompactionSummary: (payload) => {
    if (payload?.memoryDeltas && !payload.memoryApplied) {
      try {
        companionMemory.applyCompactionDeltas(payload.memoryDeltas, { charKey: payload.charKey || null });
      } catch { /* ignore */ }
    }
    return compactionSummaryHook?.(payload);
  },
});

export const getAcpEngine = () => acpEngine;
export const getCompanionMemory = () => companionMemory;
export const getWowMcpServer = () => wowMcpServer;
export const getAcpCompactor = () => acpCompactor;
export function setCompactionSummaryHook(fn) {
  compactionSummaryHook = typeof fn === 'function' ? fn : null;
}

export async function closeProviderSessions() {
  acpCompactor.cancelAll();
  await Promise.allSettled([
    acpEngine.close(),
    wowMcpServer.close(),
  ]);
}

export function cancelActiveTurn(filter) {
  return acpEngine.cancelActiveTurn(filter);
}

// No AI: echoes what arrived. Use it to test the in-game round trip for free.
async function echo(cfg, system, messages, req) {
  const ctx = req.context || {};
  const ch = ctx.character || {};
  const pos = ctx.position || {};
  const coords = pos.x != null ? ` (${pos.x}, ${pos.y})` : '';
  return {
    model: 'echo',
    text: [
      t('echoIntro'),
      t('echoQuestion', { q: req.question }),
      t('echoCharacter', { name: ch.name ?? '?', race: ch.race ?? '?', cls: ch.class ?? '?', level: ch.level ?? '?' }),
      t('echoPosition', { where: `${pos.zone ?? '?'}${pos.subzone ? ' - ' + pos.subzone : ''}${coords}` }),
      t('echoCounts', { gear: (ctx.gear || []).length, quests: (ctx.quests || []).length }),
      t('echoPick'),
    ].join('\n'),
  };
}

const isGeminiModelRejected = (e) => e?.code === 'modelGone'
  || (e?.status === 404 && /model/i.test(String(e?.message || '')));

async function askOpenAI(cfg, system, messages, _req = {}, opts = {}) {
  if (cfg.preset !== 'gemini') return openaiCompatible(cfg, system, messages);
  const activeCatalog = opts.modelCatalog || catalog;
  const res = await withModelRepair({
    preset: 'gemini',
    chosen: cfg.openai?.model,
    catalog: activeCatalog,
    isRejected: isGeminiModelRejected,
    run: (model) => openaiCompatible({ ...cfg, openai: { ...cfg.openai, model } }, system, messages),
  });
  const rawModel = String(res.model || '').replace(/^models\//i, '').trim();
  const pretty = activeCatalog.label('gemini', rawModel);
  return { ...res, model: pretty || res.model };
}

const PROVIDERS = {
  anthropic,
  openai: askOpenAI,
  'claude-code': (cfg, system, messages, req, opts) => askClaudeCode(acpEngine, cfg, system, messages, req, {
    wowMcp: wowMcpServer,
    compactor: acpCompactor,
    memory: companionMemory,
    usageLedger: getUsageLedger(),
    ...opts,
  }),
  codex,
  antigravity: (cfg, system, messages, req, opts) => askAntigravity(acpEngine, cfg, system, messages, req, {
    wowMcp: wowMcpServer,
    compactor: acpCompactor,
    memory: companionMemory,
    usageLedger: getUsageLedger(),
    ...opts,
  }),
  echo,
};

export async function ask(cfg, system, messages, req = {}, opts = {}) {
  const fn = PROVIDERS[cfg.provider];
  if (!fn) throw new Error(`Unknown provider "${cfg.provider}". Use: ${Object.keys(PROVIDERS).join(', ')}`);
  return fn(cfg, system, messages, req, opts);
}
