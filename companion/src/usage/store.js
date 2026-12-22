// Append-only monthly JSONL store and local-timezone cached aggregator for the
// Token Usage Ledger. See docs/adr/0019-local-token-usage-ledger.md.
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config.js';
import { buildInvocationRecord } from './invocation.js';
import { VALID_KINDS, normalizeUsageRecord, sanitizeRecord } from './schema.js';

const MONTH_FILE_RE = /^\d{4}-\d{2}\.jsonl$/;
const VALID_RANGES = new Set(['today', '7d', '30d', 'all']);
const VALID_KIND_FILTERS = new Set(['all', ...VALID_KINDS]);
const DAY_MS = 86_400_000;

const pad2 = (n) => String(n).padStart(2, '0');

export function utcMonthFile(dateOrIso) {
  const d = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}.jsonl`;
}

export function listMonthlyFiles(dir) {
  try {
    return fs.readdirSync(dir)
      .filter((name) => MONTH_FILE_RE.test(name))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function startOfLocalDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function addLocalDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 0, 0, 0, 0);
}

function localDayKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function localDayLabel(d) {
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function localHourKey(d) {
  return `${localDayKey(d)}T${pad2(d.getHours())}`;
}

function localHourLabel(d) {
  return `${pad2(d.getHours())}:00`;
}

function localMonthKey(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

function utcMonthsCovering(startMs, endMs) {
  const files = new Set();
  const start = new Date(startMs - DAY_MS);
  const end = new Date(endMs + DAY_MS);
  let y = start.getUTCFullYear();
  let m = start.getUTCMonth();
  const endY = end.getUTCFullYear();
  const endM = end.getUTCMonth();
  while (y < endY || (y === endY && m <= endM)) {
    files.add(`${y}-${pad2(m + 1)}.jsonl`);
    m += 1;
    if (m > 11) {
      m = 0;
      y += 1;
    }
  }
  return [...files].sort();
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function round6(v) {
  return Math.round(v * 1_000_000) / 1_000_000;
}

function createAccumulator() {
  return {
    turns: 0,
    ok: 0,
    errors: 0,
    cancelled: 0,
    timeouts: 0,
    overflowRetries: 0,
    usageTurns: 0,
    input: 0,
    cached: 0,
    cacheWrite: 0,
    output: 0,
    thought: 0,
    total: 0,
    ctxSum: 0,
    ctxCount: 0,
    ctxPeak: null,
    durSum: 0,
    durCount: 0,
    costCount: 0,
    costByCurrency: Object.create(null),
  };
}

function addToAccumulator(acc, rec) {
  acc.turns += 1;
  if (rec.outcome === 'ok') acc.ok += 1;
  else if (rec.outcome === 'error') acc.errors += 1;
  else if (rec.outcome === 'cancelled') acc.cancelled += 1;
  else if (rec.outcome === 'timeout') acc.timeouts += 1;
  else if (rec.outcome === 'overflow_retry') acc.overflowRetries += 1;

  if (rec.usage) {
    acc.usageTurns += 1;
    acc.input += rec.usage.input || 0;
    acc.cached += rec.usage.cached || 0;
    acc.cacheWrite += rec.usage.cacheWrite || 0;
    acc.output += rec.usage.output || 0;
    acc.thought += rec.usage.thought || 0;
    acc.total += rec.usage.total || 0;
  }

  if (rec.contextUsage && rec.contextUsage.size > 0) {
    const pct = (rec.contextUsage.used / rec.contextUsage.size) * 100;
    acc.ctxSum += pct;
    acc.ctxCount += 1;
    if (acc.ctxPeak === null || pct > acc.ctxPeak) acc.ctxPeak = pct;
  }

  const cost = rec.contextUsage?.cost;
  if (cost !== null && cost !== undefined) {
    if (typeof cost === 'number' && Number.isFinite(cost)) {
      acc.costCount += 1;
      acc.costByCurrency.unknown = round6((acc.costByCurrency.unknown || 0) + cost);
    } else if (typeof cost === 'object') {
      const rawCurrency = String(cost.currency || cost.unit || 'unknown');
      const currency = (rawCurrency === '__proto__' || rawCurrency === 'constructor' || rawCurrency === 'prototype') ? 'unknown' : rawCurrency;
      const amount = typeof cost.amount === 'number' ? cost.amount : (typeof cost.total === 'number' ? cost.total : null);
      if (amount !== null && Number.isFinite(amount)) {
        acc.costCount += 1;
        acc.costByCurrency[currency] = round6((acc.costByCurrency[currency] || 0) + amount);
      }
    }
  }

  if (rec.timing && typeof rec.timing.durationMs === 'number' && Number.isFinite(rec.timing.durationMs)) {
    acc.durSum += rec.timing.durationMs;
    acc.durCount += 1;
  }
}

function finalizeAccumulator(acc) {
  return {
    turns: acc.turns,
    ok: acc.ok,
    errors: acc.errors,
    cancelled: acc.cancelled,
    timeouts: acc.timeouts,
    overflowRetries: acc.overflowRetries,
    input: acc.input,
    cached: acc.cached,
    cacheWrite: acc.cacheWrite,
    cacheHitPct: acc.input > 0 ? round1((acc.cached / acc.input) * 100) : null,
    output: acc.output,
    thought: acc.thought,
    total: acc.total,
    avgTokensPerTurn: acc.usageTurns > 0 ? Math.round(acc.total / acc.usageTurns) : null,
    avgContextPct: acc.ctxCount > 0 ? round1(acc.ctxSum / acc.ctxCount) : null,
    peakContextPct: acc.ctxPeak !== null ? round1(acc.ctxPeak) : null,
    avgDurationMs: acc.durCount > 0 ? Math.round(acc.durSum / acc.durCount) : null,
    providerCost: acc.costCount > 0 ? { count: acc.costCount, byCurrency: { ...acc.costByCurrency } } : null,
  };
}

function buildTrend(entries, range, nowDate) {
  const buckets = new Map();
  const makeBucket = (key, label) => ({ key, label, turns: 0, input: 0, cached: 0, output: 0, total: 0 });
  const todayStart = startOfLocalDay(nowDate);
  let bucketKeyOf;

  if (range === 'today') {
    for (let h = 0; h < 24; h++) {
      const d = new Date(todayStart.getFullYear(), todayStart.getMonth(), todayStart.getDate(), h, 0, 0, 0);
      const key = localHourKey(d);
      buckets.set(key, makeBucket(key, localHourLabel(d)));
    }
    bucketKeyOf = (d) => localHourKey(d);
  } else if (range === '7d' || range === '30d') {
    const days = range === '7d' ? 7 : 30;
    for (let i = days - 1; i >= 0; i--) {
      const d = addLocalDays(todayStart, -i);
      const key = localDayKey(d);
      buckets.set(key, makeBucket(key, localDayLabel(d)));
    }
    bucketKeyOf = (d) => localDayKey(d);
  } else {
    if (!entries.length) return [];
    let minMs = Infinity;
    let maxMs = -Infinity;
    for (const item of entries) {
      if (item.tsMs < minMs) minMs = item.tsMs;
      if (item.tsMs > maxMs) maxMs = item.tsMs;
    }
    const minDay = startOfLocalDay(new Date(minMs));
    const maxDay = startOfLocalDay(new Date(maxMs));
    const spanDays = Math.round((maxDay.getTime() - minDay.getTime()) / DAY_MS);
    if (spanDays <= 60) {
      for (let d = new Date(minDay); d.getTime() <= maxDay.getTime(); d = addLocalDays(d, 1)) {
        const key = localDayKey(d);
        buckets.set(key, makeBucket(key, localDayLabel(d)));
      }
      bucketKeyOf = (d) => localDayKey(d);
    } else {
      let y = minDay.getFullYear();
      let m = minDay.getMonth();
      const endY = maxDay.getFullYear();
      const endM = maxDay.getMonth();
      while (y < endY || (y === endY && m <= endM)) {
        const d = new Date(y, m, 1, 0, 0, 0, 0);
        const key = localMonthKey(d);
        buckets.set(key, makeBucket(key, key));
        m += 1;
        if (m > 11) {
          m = 0;
          y += 1;
        }
      }
      bucketKeyOf = (d) => localMonthKey(d);
    }
  }

  for (const item of entries) {
    const key = bucketKeyOf(new Date(item.tsMs));
    const b = buckets.get(key);
    if (!b) continue;
    b.turns += 1;
    if (item.rec.usage) {
      b.input += item.rec.usage.input || 0;
      b.cached += item.rec.usage.cached || 0;
      b.output += item.rec.usage.output || 0;
      b.total += item.rec.usage.total || 0;
    }
  }
  return [...buckets.values()];
}

export function createUsageLedger({
  dir = undefined,
  now = () => new Date(),
  versions = null,
  onError = null,
} = {}) {
  const isDefaultDir = dir === undefined;
  const resolveDir = () => (typeof dir === 'function' ? dir() : (dir ?? path.join(env.dataDir, 'usage')));
  const blockedByTestGuard = () => Boolean(isDefaultDir && process.env.NODE_TEST_CONTEXT);

  let rev = 0;
  const monthCache = new Map(); // filePath -> { mtimeMs, size, entries, skippedLines }

  function readMonthFile(filePath) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      if (monthCache.has(filePath)) {
        monthCache.delete(filePath);
        rev += 1;
      }
      return { entries: [], skippedLines: 0 };
    }
    const cached = monthCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached;
    }
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      return { entries: [], skippedLines: 0 };
    }
    const entries = [];
    let skippedLines = 0;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        skippedLines += 1;
        continue;
      }
      const norm = normalizeUsageRecord(parsed);
      if (!norm) {
        skippedLines += 1;
        continue;
      }
      entries.push({ rec: norm, tsMs: Date.parse(norm.ts) });
    }
    if (cached || entries.length > 0 || skippedLines > 0) rev += 1;
    const entry = { mtimeMs: st.mtimeMs, size: st.size, entries, skippedLines };
    monthCache.set(filePath, entry);
    return entry;
  }

  function rangeBounds(range, nowDate) {
    if (range === 'all') return { startMs: null, endMs: null };
    const todayStart = startOfLocalDay(nowDate);
    const endMs = addLocalDays(todayStart, 1).getTime();
    if (range === 'today') return { startMs: todayStart.getTime(), endMs };
    if (range === '7d') return { startMs: addLocalDays(todayStart, -6).getTime(), endMs };
    return { startMs: addLocalDays(todayStart, -29).getTime(), endMs };
  }

  function loadForRange(range, nowDate) {
    const ledgerDir = resolveDir();
    const { startMs, endMs } = rangeBounds(range, nowDate);
    const files = startMs === null
      ? listMonthlyFiles(ledgerDir)
      : utcMonthsCovering(startMs, endMs).map((name) => path.join(ledgerDir, name));

    const matched = [];
    let skippedLines = 0;
    for (const file of files) {
      const data = readMonthFile(file);
      skippedLines += data.skippedLines;
      for (const item of data.entries) {
        if (startMs !== null && (item.tsMs < startMs || item.tsMs >= endMs)) continue;
        matched.push(item);
      }
    }
    return { matched, skippedLines };
  }

  function resolveNow(nowOverride) {
    if (nowOverride instanceof Date && !Number.isNaN(nowOverride.getTime())) return nowOverride;
    const cur = now();
    return cur instanceof Date && !Number.isNaN(cur.getTime()) ? cur : new Date();
  }

  function record(rawInput) {
    if (blockedByTestGuard()) return null;
    try {
      const defaultVersions = typeof versions === 'function' ? versions() : (versions || null);
      const rec = sanitizeRecord(rawInput, { now: () => resolveNow(null), defaultVersions });
      const filePath = path.join(resolveDir(), utcMonthFile(rec.ts));
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(rec)}\n`, 'utf8');
      monthCache.delete(filePath);
      rev += 1;
      return rec;
    } catch (e) {
      try { onError?.(e); } catch { /* fail-open */ }
      return null;
    }
  }

  // The recording seam: every AI invocation goes through here. Never throws.
  function recordInvocation(context, ended) {
    try {
      const rec = buildInvocationRecord(context, ended, { nowMs: resolveNow(null).getTime() });
      return rec && record(rec);
    } catch (e) {
      try { onError?.(e); } catch { /* fail-open */ }
      return null;
    }
  }

  function query({ range = '7d', kind = 'all', now: nowOverride = null } = {}) {
    const normRange = VALID_RANGES.has(range) ? range : '7d';
    const normKind = VALID_KIND_FILTERS.has(kind) ? kind : 'all';
    if (blockedByTestGuard()) {
      const nowDate = resolveNow(nowOverride);
      return {
        rev,
        range: normRange,
        kind: normKind,
        kpis: finalizeAccumulator(createAccumulator()),
        byProviderModel: [],
        trend: buildTrend([], normRange, nowDate),
        skippedLines: 0,
      };
    }
    const nowDate = resolveNow(nowOverride);
    const { matched, skippedLines } = loadForRange(normRange, nowDate);
    const filtered = normKind === 'all' ? matched : matched.filter((x) => x.rec.kind === normKind);

    const totalAcc = createAccumulator();
    const groups = new Map();

    for (const { rec } of filtered) {
      addToAccumulator(totalAcc, rec);
      const providerId = rec.provider.id || 'unknown';
      const modelId = rec.provider.resolvedModel || rec.provider.requestedModel || 'default';
      const gk = `${providerId}\0${modelId}`;
      let g = groups.get(gk);
      if (!g) {
        g = { provider: providerId, model: modelId, acc: createAccumulator() };
        groups.set(gk, g);
      }
      addToAccumulator(g.acc, rec);
    }

    const byProviderModel = [...groups.values()]
      .map((g) => ({ provider: g.provider, model: g.model, ...finalizeAccumulator(g.acc) }))
      .sort((a, b) => (
        (b.total - a.total)
        || (b.turns - a.turns)
        || a.provider.localeCompare(b.provider)
        || a.model.localeCompare(b.model)
      ));

    return {
      rev,
      range: normRange,
      kind: normKind,
      kpis: finalizeAccumulator(totalAcc),
      byProviderModel,
      trend: buildTrend(filtered, normRange, nowDate),
      skippedLines,
    };
  }

  function summary(nowOverride = null) {
    if (blockedByTestGuard()) {
      return { rev, todayTurns: 0, todayTokens: 0, todayCachePct: null, totalRecords: 0 };
    }
    const nowDate = resolveNow(nowOverride);
    const allFiles = listMonthlyFiles(resolveDir());
    const { startMs, endMs } = rangeBounds('today', nowDate);
    const todayAcc = createAccumulator();
    let totalRecords = 0;

    for (const file of allFiles) {
      const data = readMonthFile(file);
      totalRecords += data.entries.length;
      for (const item of data.entries) {
        if (item.tsMs >= startMs && item.tsMs < endMs) {
          addToAccumulator(todayAcc, item.rec);
        }
      }
    }

    const today = finalizeAccumulator(todayAcc);
    return {
      rev,
      todayTurns: today.turns,
      todayTokens: today.total,
      todayCachePct: today.cacheHitPct,
      totalRecords,
    };
  }

  function clear() {
    if (blockedByTestGuard()) return { cleared: 0, rev };
    const files = listMonthlyFiles(resolveDir());
    let cleared = 0;
    try {
      for (const file of files) {
        fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 100 });
        cleared += 1;
      }
    } finally {
      monthCache.clear();
      rev += 1;
    }
    return { cleared, rev };
  }

  return {
    record,
    recordInvocation,
    query,
    summary,
    clear,
    getDir: resolveDir,
    getRev: () => rev,
  };
}
