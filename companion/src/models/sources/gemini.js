// ModelSource for the Gemini API key preset (Google Generative Language API).
//
// Active discovery calls the native `/models` endpoint (derived by stripping the
// OpenAI-compatibility `/openai` suffix from `PRESETS.gemini.baseUrl`) with the
// `x-goog-api-key` header (never in the URL query string). `normalize()` accepts
// both native `{ models: [...] }` responses and OpenAI-compatible `{ data: [...] }`.
import { DEFAULT_CHOICE } from './defaults.js';

const MAX_PAGES = 5;
const DEFAULT_TIMEOUT_MS = 15000;

const NON_CHAT_RE = /(?:^|[-_/])(?:embeddings?|embed|imagen|imagegen|veo|aqa|tts|audio|robotics|computer[-_ ]?use|image(?:[-_](?:gen(?:eration)?|preview))?|live|dialog|realtime|deep[-_]research|lyria|chirp|palm|bison|gecko)(?:[-_/.\d]|$)/i;
const DATED_OR_PREVIEW_RE = /(?:^|-)(?:preview|exp|experimental|latest|\d{3,}|\d{2}-\d{2})(?:-|$)/i;
const LEGACY_UNVERSIONED_RE = /^gemini-(?:pro|ultra)(?:-|$)/i;
const VERSION_RE = /^gemini-(\d+(?:\.\d+)?)-/i;

const cap = (w) => `${w[0].toUpperCase()}${w.slice(1).toLowerCase()}`;
const stripModelsPrefix = (value) => String(value || '').trim().replace(/^models\//i, '').trim();

function tierOf(id, label) {
  const s = `${id} ${label}`.toLowerCase();
  if (s.includes('flash')) return 'fastest';
  if (s.includes('hydrogen')) return 'balanced';
  return undefined;
}

// Human-readable name for Gemini model ids (e.g. `gemini-4-hydrogen` -> `Gemini 4 Hydrogen`).
export function fallbackLabel(id) {
  const s = stripModelsPrefix(id);
  const m = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)(?:-(lite))?$/i.exec(s);
  if (!m) return null;
  return `Gemini ${m[1]} ${cap(m[2])}${m[3] ? ` ${cap(m[3])}` : ''}`;
}

export function isSecondary(entry, list = []) {
  const id = stripModelsPrefix(entry?.id);
  if (!/^gemini-/i.test(id)) return true;
  if (DATED_OR_PREVIEW_RE.test(id)) return true;
  if (LEGACY_UNVERSIONED_RE.test(id)) return true;
  const hit = VERSION_RE.exec(id);
  if (!hit) return false;
  const ver = Number.parseFloat(hit[1]);
  if (!Number.isFinite(ver) || ver < 2) return true;
  let maxVer = 0;
  for (const m of Array.isArray(list) ? list : []) {
    const mid = stripModelsPrefix(m?.id);
    if (!/^gemini-/i.test(mid) || NON_CHAT_RE.test(mid) || DATED_OR_PREVIEW_RE.test(mid) || LEGACY_UNVERSIONED_RE.test(mid)) continue;
    const mh = VERSION_RE.exec(mid);
    const mv = mh ? Number.parseFloat(mh[1]) : 0;
    if (Number.isFinite(mv) && mv > maxVer) maxVer = mv;
  }
  return maxVer > 0 && Math.round((maxVer - ver) * 100) >= 50;
}

function buildEntry(id, label, description) {
  const entry = { id, label };
  if (description) entry.description = description;
  const tier = tierOf(id, label);
  if (tier) entry.tier = tier;
  if (id === DEFAULT_CHOICE.gemini) entry.isDefault = true;
  return entry;
}

export function normalize(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const entries = [];
  const seen = new Set();

  if (Array.isArray(raw.models) && raw.models.length > 0) {
    for (const m of raw.models) {
      if (!m || typeof m !== 'object') continue;
      if (!Array.isArray(m.supportedGenerationMethods) || !m.supportedGenerationMethods.includes('generateContent')) continue;
      const id = stripModelsPrefix(m.name);
      if (!id || seen.has(id) || NON_CHAT_RE.test(id)) continue;
      seen.add(id);
      const label = String(m.displayName || '').trim() || fallbackLabel(id) || id;
      const description = typeof m.description === 'string' && m.description.trim() ? m.description.trim() : undefined;
      entries.push(buildEntry(id, label, description));
    }
  } else if (Array.isArray(raw.data)) {
    for (const m of raw.data) {
      if (!m || typeof m !== 'object') continue;
      const id = stripModelsPrefix(m.id);
      if (!id || seen.has(id) || NON_CHAT_RE.test(id)) continue;
      seen.add(id);
      const label = String(m.display_name || m.displayName || m.name || '').trim() || fallbackLabel(id) || id;
      const description = typeof m.description === 'string' && m.description.trim() ? m.description.trim() : undefined;
      entries.push(buildEntry(id, label, description));
    }
  } else {
    return [];
  }

  if (!entries.length) return [];
  const primary = [];
  const secondary = [];
  for (const entry of entries) {
    if (isSecondary(entry, entries)) secondary.push(entry);
    else primary.push(entry);
  }
  return [...primary, ...secondary];
}

export async function discover(ctx = {}) {
  const apiKey = typeof ctx?.apiKey === 'string' ? ctx.apiKey.trim() : '';
  const baseUrl = typeof ctx?.baseUrl === 'string' ? ctx.baseUrl.trim() : '';
  if (!apiKey || !baseUrl) throw new Error('missing-context');

  const root = baseUrl.replace(/\/openai\/?$/i, '').replace(/\/$/, '');
  const fetchImpl = ctx.fetchImpl || fetch;
  const timeoutMs = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0 ? ctx.timeoutMs : DEFAULT_TIMEOUT_MS;
  const allModels = [];
  const seenTokens = new Set();
  const deadline = Date.now() + timeoutMs;
  let pageToken = '';

  for (let page = 0; page < MAX_PAGES; page++) {
    const remainingMs = Math.max(1, deadline - Date.now());
    const url = pageToken
      ? `${root}/models?pageSize=1000&pageToken=${encodeURIComponent(pageToken)}`
      : `${root}/models?pageSize=1000`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'x-goog-api-key': apiKey,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(remainingMs),
    });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      throw new Error(`HTTP ${res.status}`);
    }
    const json = await res.json();
    if (Array.isArray(json?.models)) {
      allModels.push(...json.models);
    } else if (page === 0 && Array.isArray(json?.data)) {
      return normalize(json);
    }
    const nextToken = typeof json?.nextPageToken === 'string' ? json.nextPageToken.trim() : '';
    if (!nextToken || seenTokens.has(nextToken)) break;
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  return normalize({ models: allModels });
}

export default {
  preset: 'gemini',
  defaultChoice: DEFAULT_CHOICE.gemini,
  fallbackLabel,
  normalize,
  isSecondary,
  discover,
  seed: [
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', tier: 'balanced', isDefault: true, hintKey: 'p.gemini.hydrogen' },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', tier: 'fastest', hintKey: 'p.gemini.flash' },
  ],
};
