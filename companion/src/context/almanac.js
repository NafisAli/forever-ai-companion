// ForeverAlmanac: local WoW Forever base guide, detailed topics, player
// server notes (`knowledge/`), dual-source freshest-wins updater, ADR-0013
// staleness suppression, per-topic-deduped ~6 KB pre-match, and search.
import fs from 'node:fs';
import path from 'node:path';
import { foreverGuide } from '../assets.js';
import { GUIDE_URL, env } from '../config.js';

export const GUIDE_FILE = 'wow-forever.md';
export const TOPICS_FILE = 'wow-forever-topics.md';
const MAX_BYTES = 200 * 1024;
export const TOPICS_MAX_BYTES = 600 * 1024;
const MIN_BODY = 1000;
// Older than this, the AI must double-check facts that may have changed.
export const STALE_DAYS = 21;
// Legacy whole-prompt topic budget (~6k tokens).
export const TOPICS_BUDGET = 24000;
// ACP per-turn topic pre-match budget (~1.5k tokens, per-topic deduplicated).
export const ACP_TOPICS_BUDGET = 6000;
// Player `knowledge/` inline byte budget; overflow stays searchable via MCP.
export const USER_KNOWLEDGE_INLINE_MAX_BYTES = 32768;

export const FORK_GUIDE_URL = 'https://raw.githubusercontent.com/NafisAli/forever-ai-companion/next/companion/knowledge-builtin/wow-forever.md';
export const UPSTREAM_GUIDE_URL = GUIDE_URL;
export const DEFAULT_GUIDE_URLS = [FORK_GUIDE_URL, UPSTREAM_GUIDE_URL];

// The topics file is published next to the base guide.
export const topicsUrl = (guideUrl) => (guideUrl ? guideUrl.replace(/[^/]+$/, TOPICS_FILE) : null);

export function resolveGuideUrls(guideUrl) {
  if (guideUrl === null || guideUrl === false || guideUrl === '') return [];
  if (Array.isArray(guideUrl)) return guideUrl.map((u) => String(u || '').trim()).filter(Boolean);
  if (guideUrl === undefined || guideUrl === UPSTREAM_GUIDE_URL) return [...DEFAULT_GUIDE_URLS];
  return [String(guideUrl).trim()].filter(Boolean);
}

// { meta: { date, gameVersion, build }, body } or null if it isn't a guide.
export function parseGuide(text) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(String(text || ''));
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^\s*([A-Za-z]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (kv) meta[kv[1]] = kv[2];
  }
  meta.date = meta.date || meta.fecha;
  meta.gameVersion = meta.gameVersion || meta.versionJuego;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(meta.date || '')) return null;
  meta.build = meta.build ? Number(meta.build) || null : null;
  return { meta, body: m[2].trim() };
}

// Rejects anything that isn't clearly an updated Forever guide: the text goes
// straight to the AI, so a wrong page or an error page must never replace it.
export function validGuide(text, { maxBytes = MAX_BYTES } = {}) {
  if (Buffer.byteLength(String(text || '')) > maxBytes) return null;
  const g = parseGuide(text);
  if (!g || g.body.length < MIN_BODY || !/World of Warcraft: Forever/.test(g.body)) return null;
  return g;
}

// Positive if `a` is strictly fresher than `b` (newer date, breaking equal-date ties by higher build).
export function compareGuides(a, b) {
  if (!a && !b) return 0;
  if (!b) return 1;
  if (!a) return -1;
  const da = String(a?.meta?.date || '');
  const db = String(b?.meta?.date || '');
  if (da !== db) return da > db ? 1 : -1;
  const ba = Number(a?.meta?.build) || 0;
  const bb = Number(b?.meta?.build) || 0;
  return ba - bb;
}

const maxBytesOf = (file) => (file === TOPICS_FILE ? TOPICS_MAX_BYTES : MAX_BYTES);

// The newest of: the downloaded guide, the one inside this app.
export function currentGuide(dir, file = GUIDE_FILE) {
  const builtin = parseGuide(foreverGuide(file));
  let downloaded = null;
  if (dir) {
    try {
      downloaded = validGuide(fs.readFileSync(path.join(dir, file), 'utf8'), { maxBytes: maxBytesOf(file) });
    } catch { /* none yet */ }
  }
  if (downloaded) downloaded.source = 'descargada';
  if (builtin) builtin.source = 'incluida';
  if (!downloaded) return builtin;
  return compareGuides(downloaded, builtin) > 0 ? downloaded : builtin;
}

const daysBetween = (a, b) => Math.floor((Date.parse(b) - Date.parse(a)) / 86400000);

// "November 13, 2026"
export function longDate(iso) {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const [y, mo, d] = iso.split('-').map(Number);
  return `${months[mo - 1]} ${d}, ${y}`;
}

const localIso = (now) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

// How fresh the guide is compared with today and with the player's game.
export function guideFreshness(guide, { now = new Date(), client = null } = {}) {
  const today = localIso(now);
  const age = guide ? daysBetween(guide.meta.date, today) : null;
  const gameBuild = Number(client?.build) || null;
  const gameNewer = Boolean(guide?.meta.build && gameBuild && gameBuild > guide.meta.build);
  return { today, age, gameBuild, gameVersion: client?.version || null, gameNewer, stale: age !== null && age > STALE_DAYS };
}

// Prompt section: today's date, the guide's date and whether the game changed since.
export function freshnessSection(guide, opts = {}) {
  const f = guideFreshness(guide, opts);
  const lines = [`## Date and version\nToday is ${longDate(f.today)}. Use this date for everything that depends on the calendar (raids, events, patches): what the guide announces for a date that has passed has already happened.`];
  if (guide) {
    const ver = guide.meta.gameVersion ? ` for game version ${guide.meta.gameVersion}${guide.meta.build ? ` (build ${guide.meta.build})` : ''}` : '';
    lines.push(`The WoW Forever base guide was last reviewed on ${longDate(guide.meta.date)}${ver}.`);
  }
  if (f.gameVersion) lines.push(`The player has version ${f.gameVersion}${f.gameBuild ? ` (build ${f.gameBuild})` : ''}.`);
  if (f.gameNewer || f.stale) {
    const why = f.gameNewer ? 'Blizzard updated the game after the guide' : `the guide is ${f.age} days old`;
    lines.push(`Warning: ${why}, so there may be changes it doesn't include. For facts that change with patches (levels, loot, rewards, class tuning, dates, events), the most recent information wins: if you can search the internet, check before stating them; if not, say they may have changed.`);
  } else {
    lines.push('If the internet shows something more recent that contradicts the guide, the most recent information wins.');
  }
  return lines.join('\n');
}

function readEtags(etagFile, multiFile, isMulti) {
  if (!isMulti) {
    try {
      const val = fs.readFileSync(etagFile, 'utf8');
      return val ? { single: val } : {};
    } catch {
      return {};
    }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(multiFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeEtag(etagFile, multiFile, isMulti, sourceUrl, etag, existing) {
  if (!etag) return;
  if (!isMulti) {
    fs.writeFileSync(etagFile, etag);
    return;
  }
  const next = { ...existing, [sourceUrl]: etag };
  fs.writeFileSync(multiFile, JSON.stringify(next));
}

// Downloads the published guide now and then across one or more sources
// (freshest-wins by date, breaking ties by higher build). Keeps it only if it
// is valid and strictly newer than what the app already has.
export function startGuideUpdates({
  url,
  urls = null,
  dir,
  file = GUIDE_FILE,
  log = () => {},
  intervalMs = 6 * 3600000,
  fetchImpl = fetch,
  onUpdate = () => {},
}) {
  const sourceUrls = Array.isArray(urls)
    ? urls.map((u) => String(u || '').trim()).filter(Boolean)
    : (url ? [String(url).trim()] : []);
  if (!sourceUrls.length) return { check: async () => false, stop() {} };

  const isMulti = sourceUrls.length > 1;
  const etagFile = path.join(dir, `${file}.etag`);
  const multiEtagFile = path.join(dir, `${file}.etags.json`);
  let busy = null;
  let lastAt = 0;

  async function fetchOne(sourceUrl, etags) {
    const headers = {};
    const cachedEtag = isMulti ? etags[sourceUrl] : etags.single;
    if (cachedEtag) headers['if-none-match'] = cachedEtag;
    const res = await fetchImpl(sourceUrl, { headers, signal: AbortSignal.timeout(20000) });
    if (res.status === 304) return { status: 'unchanged', url: sourceUrl };
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const guide = validGuide(text, { maxBytes: maxBytesOf(file) });
    if (!guide) throw new Error('the downloaded file is not a valid guide');
    return { status: 'ok', url: sourceUrl, text, guide, etag: res.headers.get('etag') };
  }

  async function download() {
    const etags = readEtags(etagFile, multiEtagFile, isMulti);
    const settled = await Promise.allSettled(sourceUrls.map((u) => fetchOne(u, etags)));
    const candidates = [];
    const errors = [];
    let hadUnchanged = false;

    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        if (outcome.value.status === 'ok') candidates.push(outcome.value);
        else if (outcome.value.status === 'unchanged') hadUnchanged = true;
      } else {
        errors.push(outcome.reason);
      }
    }

    if (!candidates.length) {
      if (errors.length && !hadUnchanged) throw errors[0];
      return false;
    }

    candidates.sort((a, b) => compareGuides(b.guide, a.guide));
    const winner = candidates[0];
    const have = currentGuide(dir, file);
    if (have && compareGuides(winner.guide, have) <= 0) return false;

    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${file}.tmp`);
    fs.writeFileSync(tmp, winner.text);
    fs.renameSync(tmp, path.join(dir, file));
    writeEtag(etagFile, multiEtagFile, isMulti, winner.url, winner.etag, etags);
    log(`WoW Forever ${file === TOPICS_FILE ? 'topics' : 'guide'} updated (${winner.guide.meta.date}).`);
    onUpdate(winner.guide);
    return true;
  }

  // reason "patch": the game is newer than the guide; at most every 30 minutes.
  function check(reason = 'timer') {
    if (busy) return busy;
    if (reason === 'patch' && Date.now() - lastAt < 30 * 60000) return Promise.resolve(false);
    lastAt = Date.now();
    busy = download()
      .catch((e) => { log(`Could not update the WoW Forever ${file === TOPICS_FILE ? 'topics' : 'guide'}: ${e.message}`); return false; })
      .finally(() => { busy = null; });
    return busy;
  }

  const first = setTimeout(() => check('start'), file === GUIDE_FILE ? 5000 : 15000);
  const timer = setInterval(() => check('timer'), intervalMs);
  timer.unref?.();
  first.unref?.();
  return { check, stop() { clearTimeout(first); clearInterval(timer); } };
}

// --- Picking the topic sections for a question --------------------------------

// "¿Dónde está La Ciudad Anegada?" -> " donde esta la ciudad anegada "
export function normalizeText(s) {
  return ` ${String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim()} `;
}

// Sections of a topics guide: "### Title" + optional "keywords: a, b, c" line.
export function topicSections(body) {
  const sections = [];
  for (const chunk of String(body || '').split(/^(?=### )/m)) {
    const m = /^### (.+)\r?\n(?:keywords:\s*(.*)\r?\n)?/i.exec(chunk);
    if (!m) continue;
    const keywords = (m[2] || '').split(',').map((k) => normalizeText(k)).filter((k) => k.trim().length >= 2); // "xp", "bg"
    sections.push({
      title: m[1].trim(),
      keywords,
      always: /(^|,)\s*always\s*(,|$)/i.test(m[2] || ''),
      text: chunk.trim(),
      plain: normalizeText(chunk),
    });
  }
  return sections;
}

const STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'what', 'where', 'when', 'which', 'how', 'does', 'this', 'that', 'about',
  'que', 'como', 'donde', 'para', 'por', 'los', 'las', 'del', 'una', 'uno', 'con', 'wow', 'forever',
]);

function scoreSections(sections, { question = '', context = null } = {}) {
  const q = normalizeText(question);
  const ch = context?.character || {};
  const pos = context?.position || {};
  const around = normalizeText([pos.zone, pos.subzone, ch.race, ch.raceToken, ch.class, context?.pet?.family]
    .filter(Boolean).join(' | '));
  const words = q.trim().split(' ').filter(Boolean);
  const qWords = new Set(words.filter((w) => w.length > 3 && !STOP.has(w)));
  // Names in the question (an item, an NPC, a quest: "felbough arm", "hemet
  // nesingwary") found anywhere in a section's text, not just its keywords.
  const names = new Set();
  for (let n = 2; n <= 4; n++) {
    for (let i = 0; i + n <= words.length; i++) {
      const gram = words.slice(i, i + n);
      if (STOP.has(gram[0]) || STOP.has(gram[n - 1]) || gram.some((w) => w.length < 3)) continue;
      if (gram.join(' ').length >= 8) names.add(` ${gram.join(' ')} `);
    }
  }
  return sections.map((s, i) => {
    let questionScore = 0;
    let contextScore = 0;
    for (const k of s.keywords) {
      if (q.includes(k)) questionScore += k.trim().includes(' ') ? 4 : 3;
      else if (around.includes(k)) contextScore += 1;
    }
    let titleScore = 0;
    for (const w of normalizeText(s.title).trim().split(' ')) if (qWords.has(w)) titleScore += 1;
    let named = 0;
    for (const name of names) if (s.plain.includes(name)) named++;
    questionScore += Math.min(named, 3) * 3;
    return {
      s,
      i,
      questionScore,
      contextScore,
      titleScore,
      score: questionScore + contextScore + titleScore,
    };
  });
}

// The sections that match the question best (and the player's zone, race and
// class a little), within `budget` characters.
export function selectTopics(guide, { question = '', context = null, budget = TOPICS_BUDGET, excludeTitles = null } = {}) {
  const sections = topicSections(guide?.body);
  if (!sections.length) return '';
  const skip = new Set(
    (excludeTitles instanceof Set ? [...excludeTitles] : Array.isArray(excludeTitles) ? excludeTitles : [])
      .map((t) => String(t || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const scored = scoreSections(sections, { question, context });
  const picked = [];
  let used = 0;
  const take = (s) => {
    if (skip.has(s.title.toLowerCase())) return;
    const sep = picked.length > 0 ? 2 : 0;
    if (used + sep + s.text.length > budget) return;
    picked.push(s);
    used += sep + s.text.length;
  };
  scored.filter((x) => x.s.always).forEach((x) => take(x.s));
  scored.filter((x) => !x.s.always && x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .forEach((x) => take(x.s));
  // Keep the guide's order so related sections read together.
  return picked.sort((a, b) => sections.indexOf(a) - sections.indexOf(b)).map((s) => s.text).join('\n\n');
}

// Slices text to at most `maxBytes` UTF-8 bytes on a clean line/character boundary.
function sliceUtf8ToBytes(text, maxBytes) {
  const str = String(text || '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = Math.min(maxBytes, buf.length);
  // Step back over UTF-8 continuation bytes (10xxxxxx) so we never split a codepoint.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  let sliced = buf.subarray(0, end).toString('utf8');
  const lastNl = sliced.lastIndexOf('\n');
  if (lastNl > Math.floor(sliced.length * 0.6)) {
    sliced = sliced.slice(0, lastNl);
  }
  return sliced;
}

function scoreFreeText(entry, q, qWords, phrases) {
  let score = 0;
  const titlePlain = normalizeText(entry.title);
  const textPlain = entry.plain;
  const trimmedQ = q.trim();
  if (trimmedQ.length >= 4 && textPlain.includes(q)) score += 6;
  if (trimmedQ.length >= 4 && titlePlain.includes(q)) score += 5;
  for (const k of entry.keywords || []) {
    if (q.includes(k)) score += k.trim().includes(' ') ? 5 : 3;
  }
  for (const w of qWords) {
    if (titlePlain.includes(` ${w} `)) score += 2;
    else if (textPlain.includes(` ${w} `)) score += 1;
  }
  let phraseHits = 0;
  for (const p of phrases) {
    if (textPlain.includes(p)) phraseHits++;
  }
  score += Math.min(phraseHits, 3) * 3;
  return score;
}

function formatMetaTag(reviewedDate, build, stale) {
  return `[reviewedDate: ${reviewedDate || 'unknown'}, build: ${build ?? 'unknown'}, stale: ${Boolean(stale)}]`;
}

// Deep ForeverAlmanac module seam used by AcpEngine, WowMcpServer, controller, and watcher.
export function createForeverAlmanac({
  dir = path.join(env.dataDir, 'guide'),
  knowledgeDir = null,
  guideUrl = undefined,
  guideUrls = undefined,
  log = () => {},
  intervalMs = 6 * 3600000,
  fetchImpl = fetch,
  autoStart = true,
  baseGuideOverride = null,
  topicsGuideOverride = null,
} = {}) {
  const resolvedKnowledgeDir = () => knowledgeDir || path.join(env.dataDir, 'knowledge');
  const resolvedBaseUrls = guideUrls !== undefined ? resolveGuideUrls(guideUrls) : resolveGuideUrls(guideUrl);
  const resolvedTopicsUrls = resolvedBaseUrls.map(topicsUrl).filter(Boolean);

  let baseGuide = baseGuideOverride || currentGuide(dir, GUIDE_FILE);
  let topicsGuide = topicsGuideOverride || currentGuide(dir, TOPICS_FILE);
  let cachedTopicsBody = null;
  let cachedTopicSections = [];
  let cachedBaseBody = null;
  let cachedBaseSections = [];

  const reloadBase = () => {
    baseGuide = baseGuideOverride || currentGuide(dir, GUIDE_FILE);
    return baseGuide;
  };
  const reloadTopics = () => {
    topicsGuide = topicsGuideOverride || currentGuide(dir, TOPICS_FILE);
    return topicsGuide;
  };

  const getTopicSections = () => {
    const body = topicsGuide?.body || '';
    if (body !== cachedTopicsBody) {
      cachedTopicsBody = body;
      cachedTopicSections = topicSections(body);
    }
    return cachedTopicSections;
  };

  const getBaseSections = () => {
    const body = baseGuide?.body || '';
    if (body !== cachedBaseBody) {
      cachedBaseBody = body;
      cachedBaseSections = topicSections(body);
    }
    return cachedBaseSections;
  };

  const baseUpdater = autoStart && resolvedBaseUrls.length > 0
    ? startGuideUpdates({ urls: resolvedBaseUrls, dir, file: GUIDE_FILE, log, intervalMs, fetchImpl, onUpdate: () => reloadBase() })
    : { check: async () => false, stop() {} };

  const topicsUpdater = autoStart && resolvedTopicsUrls.length > 0
    ? startGuideUpdates({ urls: resolvedTopicsUrls, dir, file: TOPICS_FILE, log, intervalMs, fetchImpl, onUpdate: () => reloadTopics() })
    : { check: async () => false, stop() {} };

  function getBaseGuide() {
    return baseGuide;
  }

  function getTopicsGuide() {
    return topicsGuide;
  }

  function getFreshness(client = null, now = new Date()) {
    const activeBase = baseGuide || topicsGuide;
    const f = guideFreshness(activeBase, { now, client });
    return {
      ...f,
      ageStale: f.stale,
      stale: Boolean(f.stale || f.gameNewer),
      reviewedDate: activeBase?.meta?.date || null,
      build: activeBase?.meta?.build ?? null,
      gameVersionGuide: activeBase?.meta?.gameVersion || null,
      topicsDate: topicsGuide?.meta?.date || null,
      topicsBuild: topicsGuide?.meta?.build ?? null,
    };
  }

  function formatFreshnessTurn1(client = null, now = new Date()) {
    return freshnessSection(baseGuide || topicsGuide, { client, now });
  }

  function formatFreshnessDelta(prevKey = null, client = null, now = new Date()) {
    const f = getFreshness(client, now);
    const key = JSON.stringify([
      f.today,
      f.gameBuild || null,
      f.gameVersion || null,
      f.reviewedDate || null,
      f.build || null,
      f.stale,
    ]);
    if (prevKey && prevKey === key) {
      return { changed: false, key, text: '' };
    }
    const gamePart = f.gameVersion ? ` | Game: ${f.gameVersion}${f.gameBuild ? ` (build ${f.gameBuild})` : ''}` : '';
    const guidePart = f.reviewedDate ? ` | Almanac: ${f.reviewedDate}${f.build ? ` (build ${f.build})` : ''}` : '';
    const warnPart = f.stale ? ' | Warning: Almanac may be outdated for patch-sensitive facts.' : '';
    return {
      changed: true,
      key,
      text: `[Date/Build update: Today is ${longDate(f.today)}${gamePart}${guidePart}${warnPart}]`,
    };
  }

  // Returns up to ~6 KB of per-topic-deduped Forever topics with [reviewedDate, build, stale]
  // metadata, or suppresses automatic pre-injection when stale and webSearch is active (ADR-0013).
  function selectPreMatch({
    question = '',
    context = null,
    webSearch = true,
    client = null,
    now = new Date(),
    sentTopics = null,
    budget = ACP_TOPICS_BUDGET,
  } = {}) {
    const refGuide = topicsGuide || baseGuide;
    const f = guideFreshness(refGuide, { now, client });
    const isStale = Boolean(f.stale || f.gameNewer);
    const reviewedDate = refGuide?.meta?.date || null;
    const build = refGuide?.meta?.build ?? null;
    const freshness = { reviewedDate, build, stale: isStale, age: f.age, gameNewer: f.gameNewer };

    if (isStale && webSearch) {
      return {
        suppressed: true,
        reason: f.gameNewer ? 'game_newer' : 'stale',
        topics: [],
        titles: [],
        text: '',
        freshness,
      };
    }

    const sections = getTopicSections();
    if (!sections.length) {
      return { suppressed: false, reason: null, topics: [], titles: [], text: '', freshness };
    }

    const skip = new Set(
      (sentTopics instanceof Set ? [...sentTopics] : Array.isArray(sentTopics) ? sentTopics : [])
        .map((t) => String(t || '').trim().toLowerCase())
        .filter(Boolean),
    );

    const scored = scoreSections(sections, { question, context });
    const chosen = [];
    let used = 0;
    const metaTag = formatMetaTag(reviewedDate, build, isStale);

    const formatEntry = (s) => {
      const firstNl = s.text.indexOf('\n');
      if (firstNl === -1) return `${s.text} ${metaTag}`;
      return `${s.text.slice(0, firstNl)} ${metaTag}${s.text.slice(firstNl)}`;
    };

    const take = (entry) => {
      if (skip.has(entry.s.title.toLowerCase())) return;
      const formatted = formatEntry(entry.s);
      const sep = chosen.length > 0 ? 2 : 0;
      if (used + sep + formatted.length > budget) return;
      chosen.push({ ...entry, formatted });
      used += sep + formatted.length;
    };

    scored.filter((x) => x.s.always).forEach(take);
    // ACP sessions already carry the base guide and `search_forever_guide` MCP.
    // Require a direct keyword or entity-name hit from the question (`questionScore >= 3`)
    // so static character `context` (`around`) and stray generic title words ("level", "zone")
    // do not drain unrelated topics into every follow-up turn (#50).
    // `contextScore` and `titleScore` still boost and break ties among matching sections.
    scored.filter((x) => !x.s.always && x.questionScore >= 3)
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .forEach(take);

    chosen.sort((a, b) => a.i - b.i);

    return {
      suppressed: false,
      reason: null,
      topics: chosen.map((x) => ({
        title: x.s.title,
        text: x.formatted,
        score: x.score,
        reviewedDate,
        build,
        stale: isStale,
      })),
      titles: chosen.map((x) => x.s.title),
      text: chosen.map((x) => x.formatted).join('\n\n'),
      freshness,
    };
  }

  function getUserKnowledgeInline({ maxBytes = USER_KNOWLEDGE_INLINE_MAX_BYTES } = {}) {
    const kDir = resolvedKnowledgeDir();
    if (!kDir || !fs.existsSync(kDir)) {
      return { inline: '', overflow: [], inlineBytes: 0, totalBytes: 0, truncated: false, overflowFiles: [] };
    }
    const skip = new Set(['readme.md', 'leeme.md']);
    const files = fs.readdirSync(kDir)
      .filter((f) => /\.(md|txt|json)$/i.test(f) && !f.startsWith('_') && !skip.has(f.toLowerCase()))
      .sort();

    const inlineParts = [];
    const overflow = [];
    let inlineBytes = 0;
    let totalBytes = 0;
    let overflowing = false;

    for (const f of files) {
      const fullPath = path.join(kDir, f);
      let raw;
      let mtimeDate = null;
      try {
        raw = fs.readFileSync(fullPath, 'utf8').trim();
        const st = fs.statSync(fullPath);
        mtimeDate = localIso(st.mtime);
      } catch {
        continue;
      }
      if (!raw) continue;
      const entryText = `### ${f}\n${raw}`;
      const entryBytes = Buffer.byteLength(entryText, 'utf8');
      totalBytes += entryBytes + (totalBytes > 0 ? 2 : 0);

      if (!overflowing) {
        const sep = inlineParts.length > 0 ? '\n\n' : '';
        const sepBytes = sep ? 2 : 0;
        if (inlineBytes + sepBytes + entryBytes <= maxBytes) {
          inlineParts.push(entryText);
          inlineBytes += sepBytes + entryBytes;
          continue;
        }
        overflowing = true;
        if (inlineParts.length === 0 && maxBytes > 0) {
          const prefix = sliceUtf8ToBytes(entryText, maxBytes);
          if (prefix) {
            inlineParts.push(prefix);
            inlineBytes = Buffer.byteLength(prefix, 'utf8');
          }
          const remainder = entryText.slice(prefix.length).trim();
          overflow.push({
            file: f,
            title: f,
            text: remainder ? `### ${f} (continued)\n${remainder}` : entryText,
            bytes: Buffer.byteLength(remainder || entryText, 'utf8'),
            mtimeDate,
          });
          continue;
        }
      }

      overflow.push({
        file: f,
        title: f,
        text: entryText,
        bytes: entryBytes,
        mtimeDate,
      });
    }

    const inline = inlineParts.join('\n\n');
    return {
      inline,
      overflow,
      inlineBytes: Buffer.byteLength(inline, 'utf8'),
      totalBytes,
      truncated: overflow.length > 0,
      overflowFiles: overflow.map((o) => o.file),
    };
  }

  function search(query, { maxResults = 5, maxChars = 4000, client = null, now = new Date() } = {}) {
    const qStr = String(query || '').trim();
    const fTopics = guideFreshness(topicsGuide || baseGuide, { now, client });
    const topicsStale = Boolean(fTopics.stale || fTopics.gameNewer);
    const topicsDate = (topicsGuide || baseGuide)?.meta?.date || null;
    const topicsBuild = (topicsGuide || baseGuide)?.meta?.build ?? null;

    const fBase = guideFreshness(baseGuide || topicsGuide, { now, client });
    const baseStale = Boolean(fBase.stale || fBase.gameNewer);
    const baseDate = (baseGuide || topicsGuide)?.meta?.date || null;
    const baseBuild = (baseGuide || topicsGuide)?.meta?.build ?? null;

    const freshness = { reviewedDate: topicsDate, build: topicsBuild, stale: topicsStale };
    if (!qStr) {
      return { query: qStr, results: [], totalMatches: 0, freshness };
    }

    const q = normalizeText(qStr);
    const words = q.trim().split(' ').filter(Boolean);
    const qWords = new Set(words.filter((w) => w.length >= 2 && !STOP.has(w)));
    const phrases = new Set();
    for (let n = 2; n <= 4; n++) {
      for (let i = 0; i + n <= words.length; i++) {
        const gram = words.slice(i, i + n);
        if (gram.some((w) => w.length < 2)) continue;
        phrases.add(` ${gram.join(' ')} `);
      }
    }

    const corpus = [];
    const seenTitles = new Set();
    for (const s of getTopicSections()) {
      seenTitles.add(s.title.toLowerCase());
      corpus.push({
        ...s,
        source: 'almanac',
        reviewedDate: topicsDate,
        build: topicsBuild,
        stale: topicsStale,
      });
    }
    for (const s of getBaseSections()) {
      if (seenTitles.has(s.title.toLowerCase())) continue;
      corpus.push({
        ...s,
        source: 'almanac',
        reviewedDate: baseDate,
        build: baseBuild,
        stale: baseStale,
      });
    }

    const uk = getUserKnowledgeInline();
    for (const ov of uk.overflow) {
      // Split large user knowledge overflow into ### subsections if present, else treat file as one chunk.
      const subChunks = String(ov.text || '').split(/^(?=### )/m).map((c) => c.trim()).filter(Boolean);
      for (const chunk of subChunks.length ? subChunks : [ov.text]) {
        const heading = /^### (.+)/.exec(chunk);
        const title = heading ? `${ov.file}: ${heading[1].trim()}` : ov.file;
        corpus.push({
          title,
          keywords: [],
          text: chunk,
          plain: normalizeText(chunk),
          source: 'user_knowledge',
          reviewedDate: ov.mtimeDate || null,
          build: null,
          stale: false,
        });
      }
    }

    const scored = corpus
      .map((entry, idx) => ({ entry, idx, score: scoreFreeText(entry, q, qWords, phrases) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx);

    const results = [];
    let usedChars = 0;
    const capResults = Math.max(1, Number(maxResults) || 5);
    const capChars = Math.max(200, Number(maxChars) || 4000);

    for (const item of scored) {
      if (results.length >= capResults) break;
      const e = item.entry;
      let text = e.text;
      const remaining = capChars - usedChars;
      if (remaining < 120) break;
      if (text.length > remaining) {
        if (results.length === 0) {
          text = `${text.slice(0, Math.max(80, remaining - 3))}...`;
        } else {
          continue;
        }
      }
      usedChars += text.length;
      results.push({
        title: e.title,
        source: e.source,
        text,
        score: item.score,
        reviewedDate: e.reviewedDate,
        build: e.build,
        stale: e.stale,
      });
    }

    return {
      query: qStr,
      results,
      totalMatches: scored.length,
      freshness,
    };
  }

  async function checkUpdates(reason = 'manual') {
    const [baseUpdated, topicsUpdated] = await Promise.all([
      baseUpdater.check(reason),
      topicsUpdater.check(reason),
    ]);
    if (baseUpdated) reloadBase();
    if (topicsUpdated) reloadTopics();
    return {
      updated: Boolean(baseUpdated || topicsUpdated),
      baseUpdated: Boolean(baseUpdated),
      topicsUpdated: Boolean(topicsUpdated),
      date: baseGuide?.meta?.date || null,
      build: baseGuide?.meta?.build ?? null,
    };
  }

  function getStatus(client = null, now = new Date()) {
    const g = baseGuide;
    if (!g) return null;
    const f = getFreshness(client, now);
    return {
      date: g.meta.date,
      build: g.meta.build ?? null,
      gameVersion: g.meta.gameVersion || null,
      source: g.source,
      age: f.age,
      stale: f.stale,
      gameNewer: f.gameNewer,
      topicsDate: topicsGuide?.meta?.date || null,
      topicsBuild: topicsGuide?.meta?.build ?? null,
      autoUpdate: resolvedBaseUrls.length > 0,
      sources: [...resolvedBaseUrls],
    };
  }

  function stop() {
    baseUpdater.stop();
    topicsUpdater.stop();
  }

  return {
    getBaseGuide,
    getTopicsGuide,
    getFreshness,
    formatFreshnessTurn1,
    formatFreshnessDelta,
    selectPreMatch,
    getUserKnowledgeInline,
    search,
    checkUpdates,
    getStatus,
    stop,
  };
}
