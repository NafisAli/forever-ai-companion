// Low-level Agent Client Protocol (ACP) stdio JSON-RPC 2.0 transport,
// dual v1/v2 configOption helpers, and usage normalization.
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { spawnArgs } from '../claude-code.js';
import { shellQuote } from '../providers/legacy/codex.js';
import { err } from '../i18n.js';

const isWin = process.platform === 'win32';

function appendBounded(buf, chunk, max) {
  const next = buf + chunk;
  return next.length > max ? next.slice(-max) : next;
}

function killProcessTree(pid) {
  if (!isWin || !pid) return Promise.resolve();
  return new Promise((resolve) => {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, () => resolve());
  });
}

// Terminates a spawned CLI child process (and its process tree on Windows).
export function killChild(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  if (isWin) return killProcessTree(child.pid);
  return new Promise((resolve) => {
    let done = false;
    let killTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };
    child.once('close', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      finish();
    }, 1500);
    killTimer.unref?.();
  });
}

// Closes stdin so an ACP stdio server can exit cleanly, escalating to killChild after graceMs.
export function closeChild(child, graceMs = 1000) {
  if (!child) return Promise.resolve();
  try { child.stdin?.end(); } catch { /* ignore */ }
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('close', onClose);
      killChild(child).then(resolve, resolve);
    }, graceMs);
    timer.unref?.();
    child.once('close', onClose);
  });
}

export function extractChunkText(content) {
  if (!content) return '';
  if (Array.isArray(content)) return content.map(extractChunkText).join('');
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  return '';
}

const RAW_USAGE_KEYS = [
  'inputTokens', 'outputTokens', 'totalTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens',
  'input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens', 'cache_write_tokens', 'thinking_tokens',
  'cacheReadInputTokens', 'cacheCreationInputTokens',
];

// Normalizes ACP PromptResponse usage (camelCase) or legacy CLI usage (snake_case)
// into { input, cached, output }. Context-window `usage_update` payloads
// (`{ used, size }`) intentionally return null so they never clobber turn token counts.
export function acpUsage(u, { inputMode = 'auto' } = {}) {
  if (!u || typeof u !== 'object') return null;
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  const hasRaw = RAW_USAGE_KEYS.some((k) => u[k] !== undefined && u[k] !== null);
  if (!hasRaw) {
    if (u.input !== undefined || u.output !== undefined || u.cached !== undefined) {
      return { input: n(u.input), cached: n(u.cached), output: n(u.output) };
    }
    return null;
  }
  const rawInput = n(u.inputTokens ?? u.input_tokens);
  const cached = n(u.cachedReadTokens ?? u.cache_read_tokens ?? u.cacheReadInputTokens);
  const cachedWrite = n(u.cachedWriteTokens ?? u.cache_write_tokens ?? u.cacheCreationInputTokens);
  const rawOutput = n(u.outputTokens ?? u.output_tokens);
  const thought = n(u.thoughtTokens ?? u.thinking_tokens);
  const output = Math.max(rawOutput, thought);
  const total = n(u.totalTokens ?? u.total_tokens);

  const exclusiveInput = rawInput + cached + cachedWrite;
  let input = rawInput;
  if (cached > 0 || cachedWrite > 0) {
    if (total > 0) {
      const distExcl = Math.min(
        Math.abs(total - (exclusiveInput + rawOutput)),
        Math.abs(total - (exclusiveInput + output)),
        Math.abs(total - (exclusiveInput + rawOutput + thought)),
      );
      const distIncl = Math.min(
        Math.abs(total - (rawInput + rawOutput)),
        Math.abs(total - (rawInput + output)),
        Math.abs(total - (rawInput + rawOutput + thought)),
      );
      if (distExcl < distIncl) {
        input = exclusiveInput;
      } else if (distIncl < distExcl) {
        input = rawInput;
      } else if (inputMode === 'exclusive' || cached > rawInput || cachedWrite > 0) {
        input = exclusiveInput;
      }
    } else if (inputMode === 'exclusive' || cached > rawInput || cachedWrite > 0) {
      input = exclusiveInput;
    }
  }
  return { input, cached, output };
}

// Normalizes ACP `usage_update` context occupancy (`{ used, size, cost }`).
export function acpContextUsage(u) {
  if (!u || typeof u !== 'object') return null;
  if (typeof u.used !== 'number' || !Number.isFinite(u.used) || u.used < 0) return null;
  if (typeof u.size !== 'number' || !Number.isFinite(u.size) || u.size <= 0) return null;
  return {
    used: Math.round(u.used),
    size: Math.round(u.size),
    ...(u.cost !== undefined ? { cost: u.cost } : {}),
  };
}

// ACP v2 uses `configId`; v1 uses `id`.
export function configOptionId(opt) {
  if (!opt || typeof opt !== 'object') return null;
  if (typeof opt.configId === 'string' && opt.configId) return opt.configId;
  if (typeof opt.id === 'string' && opt.id) return opt.id;
  return null;
}

// Flattens flat or grouped ACP SessionConfigSelectOptions into [{ value, name, ... }].
export function flattenConfigOptions(options) {
  if (!Array.isArray(options)) return [];
  const out = [];
  for (const item of options) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.options)) {
      out.push(...flattenConfigOptions(item.options));
    } else if (typeof item.value === 'string' && item.value.trim()) {
      out.push(item);
    }
  }
  return out;
}

// Finds a SessionConfigOption by semantic category, falling back to conventional v1/v2 IDs.
export function findConfigOption(configOptions, category) {
  if (!Array.isArray(configOptions)) return null;
  const byCategory = configOptions.find((o) => o && o.category === category);
  if (byCategory) return byCategory;
  if (category === 'model') {
    return configOptions.find((o) => configOptionId(o) === 'model') || null;
  }
  if (category === 'thought_level') {
    return configOptions.find((o) => {
      const oid = configOptionId(o);
      return Boolean(oid && /^(?:thought_level|thinking_level|reasoning_effort|effort)$/i.test(oid));
    }) || null;
  }
  return configOptions.find((o) => configOptionId(o) === category) || null;
}

// Builds `session/set_config_option` params for ACP v1 (`{ sessionId, configId, value }`)
// or ACP v2 (`{ sessionId, configId, type: 'id', value }`).
export function setConfigOptionParams(protocolGen, sessionId, optOrId, value) {
  const configId = typeof optOrId === 'string' ? optOrId : configOptionId(optOrId);
  return protocolGen === 'v2'
    ? { sessionId, configId, type: 'id', value }
    : { sessionId, configId, value };
}

export function pickFallbackEffort(available, currentEffort) {
  const list = (Array.isArray(available) ? available : [])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) return null;
  if (String(currentEffort || '').toLowerCase() === 'low' && list.includes('medium')) return 'medium';
  if (list.includes('low')) return 'low';
  if (list.includes('medium')) return 'medium';
  return list[0];
}

// Spawns an ACP stdio subprocess and speaks line-delimited JSON-RPC 2.0 over stdin/stdout.
export function createAcpClient({
  bin,
  args = [],
  cwd = os.tmpdir(),
  env = process.env,
  shell: explicitShell,
  timeoutMs = 180000,
  onNotification = () => {},
  onRequest = null,
  onTimeout = null,
  onClose = null,
  onActivity = null,
  onStderr = null,
} = {}) {
  const resolved = explicitShell !== undefined
    ? { file: bin, shell: Boolean(explicitShell) }
    : spawnArgs(bin);
  const finalArgs = resolved.shell ? shellQuote(args) : args;
  const child = spawn(resolved.file, finalArgs, {
    cwd,
    shell: resolved.shell,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });

  child.stdin.on('error', () => {});

  let nextId = 1;
  let closed = false;
  let closeNotified = false;
  let stdoutTail = '';
  let stdoutNonJson = '';
  let stderrBuf = '';
  const pending = new Map();

  const notifyClosed = () => {
    if (closeNotified) return;
    closeNotified = true;
    try { onClose?.(); } catch { /* ignore */ }
  };

  const clearTimer = () => {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  };

  const clearPendingTimer = (entry) => {
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const rejectAllPending = (error) => {
    for (const entry of pending.values()) {
      clearPendingTimer(entry);
      entry.reject(error);
    }
    pending.clear();
  };

  const writeJson = (payload) => {
    if (closed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const getDiagnostics = () => [stderrBuf.trim(), stdoutNonJson.trim()].filter(Boolean).join('\n');

  let deadlineTimer = null;
  if (timeoutMs > 0) {
    deadlineTimer = setTimeout(() => {
      if (closed) return;
      try { onTimeout?.(); } catch { /* ignore */ }
      closed = true;
      const e = err('tooSlow', { bin });
      e.code = 'ACP_TIMEOUT';
      rejectAllPending(e);
      notifyClosed();
      killChild(child).catch(() => {});
    }, timeoutMs);
    deadlineTimer.unref?.();
  }

  const handleServerRequest = (msg) => {
    const id = msg.id;
    if (typeof onRequest !== 'function') {
      writeJson({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    Promise.resolve()
      .then(() => onRequest(msg.method, msg.params))
      .then((result) => {
        writeJson({ jsonrpc: '2.0', id, result: result === undefined ? {} : result });
      })
      .catch((e) => {
        writeJson({
          jsonrpc: '2.0',
          id,
          error: {
            code: typeof e?.rpcCode === 'number' ? e.rpcCode : -32601,
            message: e?.message || 'Method not found',
          },
        });
      });
  };

  const handleStdoutLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('{')) {
      let msg;
      try { msg = JSON.parse(trimmed); } catch { msg = null; }
      if (msg && typeof msg === 'object') {
        try { onActivity?.(msg); } catch { /* ignore */ }
        if (msg.id !== undefined && typeof msg.method === 'string') {
          handleServerRequest(msg);
          return;
        }
        if (msg.id !== undefined && (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))) {
          const waiter = pending.get(msg.id);
          if (!waiter) return;
          pending.delete(msg.id);
          clearPendingTimer(waiter);
          if (msg.error) {
            const e = new Error(String(msg.error.message || 'ACP error'));
            e.code = msg.error.code;
            e.data = msg.error.data;
            e.rpcError = true;
            waiter.reject(e);
          } else {
            waiter.resolve(msg.result);
          }
          return;
        }
        if (typeof msg.method === 'string') {
          try { onNotification(msg.method, msg.params); } catch { /* ignore */ }
          return;
        }
      }
    }
    stdoutNonJson = appendBounded(stdoutNonJson, `${trimmed}\n`, 4096);
  };

  child.stdout.on('data', (chunk) => {
    const combined = stdoutTail + String(chunk);
    const lines = combined.split(/\r?\n/);
    stdoutTail = lines.pop() ?? '';
    for (const line of lines) handleStdoutLine(line);
  });

  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    stderrBuf = appendBounded(stderrBuf, text, 8192);
    try { onStderr?.(text); } catch { /* ignore */ }
  });

  child.once('error', (spawnErr) => {
    closed = true;
    clearTimer();
    const e = err('cannotRun', { bin, error: spawnErr.message });
    e.code = 'ACP_SPAWN_ERROR';
    rejectAllPending(e);
    notifyClosed();
  });

  child.once('close', (code) => {
    if (stdoutTail) {
      handleStdoutLine(stdoutTail);
      stdoutTail = '';
    }
    closed = true;
    clearTimer();
    if (pending.size > 0) {
      const diag = getDiagnostics();
      const e = new Error(diag || `${path.basename(bin)} exited with code ${code ?? 1}`);
      e.code = 'ACP_CLOSED';
      e.exitCode = code;
      rejectAllPending(e);
    }
    notifyClosed();
  });

  return {
    child,
    getDiagnostics,
    isClosed: () => closed,
    notify(method, params) {
      return writeJson({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    },
    request(method, params, { timeoutMs: reqTimeoutMs = 0, onTimeout: onReqTimeout = null } = {}) {
      if (closed) {
        return Promise.reject(new Error(getDiagnostics() || 'ACP connection closed'));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, timer: null };
        if (reqTimeoutMs > 0) {
          entry.timer = setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            try { onReqTimeout?.(); } catch { /* ignore */ }
            const e = err('tooSlow', { bin });
            e.code = 'ACP_TIMEOUT';
            reject(e);
          }, reqTimeoutMs);
          entry.timer.unref?.();
        }
        pending.set(id, entry);
        if (!writeJson({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })) {
          pending.delete(id);
          clearPendingTimer(entry);
          reject(new Error(getDiagnostics() || 'Failed to write ACP request'));
        }
      });
    },
    close(graceMs = 1000) {
      closed = true;
      clearTimer();
      rejectAllPending(new Error('ACP connection closed'));
      notifyClosed();
      return closeChild(child, graceMs);
    },
    kill() {
      closed = true;
      clearTimer();
      rejectAllPending(new Error('ACP connection closed'));
      notifyClosed();
      return killChild(child);
    },
  };
}
