// ForeverAlmanac tests: dual-source freshest-wins (date + build tie-break),
// cfg.guideUrl overrides, ADR-0013 staleness suppression vs offline fallback,
// ~6 KB per-topic-deduped pre-match, 32 KB user knowledge/ inline cap + overflow
// search, and refreshed/deduplicated built-in guide files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { foreverGuide } from '../src/assets.js';
import {
  ACP_TOPICS_BUDGET, DEFAULT_GUIDE_URLS, FORK_GUIDE_URL, GUIDE_FILE, TOPICS_FILE,
  UPSTREAM_GUIDE_URL, USER_KNOWLEDGE_INLINE_MAX_BYTES, compareGuides, createForeverAlmanac,
  currentGuide, parseGuide, resolveGuideUrls, startGuideUpdates, topicSections,
} from '../src/context/almanac.js';

const makeGuide = (date, build, extra = '') => [
  '---',
  `date: ${date}`,
  'gameVersion: 1.60.1',
  `build: ${build}`,
  '---',
  '## World of Warcraft: Forever base guide',
  extra,
  'Forever content facts. '.repeat(70),
].join('\n');

const makeTopics = (date, build, body = '') => [
  '---',
  `date: ${date}`,
  'gameVersion: 1.60.1',
  `build: ${build}`,
  '---',
  '# World of Warcraft: Forever detailed topics',
  body || [
    '### Riding, mounts and trainers',
    'keywords: riding, mount, montura, apprentice riding',
    '- Level 40 Apprentice Riding costs 100g and includes your first mount.',
    '### The Drowned City',
    'keywords: drowned city, ciudad anegada, stranglethorn',
    '- Levels 35-40 off northwest Stranglethorn Vale.',
    '### Content status and roadmap',
    'keywords: always',
    '- Dec 9, 2026 raids are live.',
  ].join('\n'),
].join('\n');

test('resolveGuideUrls honors dual-source default, custom URL override, and null disable', () => {
  assert.deepEqual(resolveGuideUrls(undefined), DEFAULT_GUIDE_URLS);
  assert.deepEqual(resolveGuideUrls(UPSTREAM_GUIDE_URL), [FORK_GUIDE_URL, UPSTREAM_GUIDE_URL]);
  assert.deepEqual(resolveGuideUrls('https://custom.example/guide.md'), ['https://custom.example/guide.md']);
  assert.deepEqual(resolveGuideUrls(null), []);
  assert.deepEqual(resolveGuideUrls(''), []);
});

test('dual-source freshest-wins updater picks newer date, breaks ties by build, and tolerates single-source failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-almanac-dual-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const forkUrl = 'https://fork.example/wow-forever.md';
  const upstreamUrl = 'https://upstream.example/wow-forever.md';

  // 1. Fork is newer by date than upstream -> fork wins.
  let responses = {
    [forkUrl]: () => new Response(makeGuide('2026-12-20', 71400, 'FORK_WINS'), { status: 200, headers: { etag: '"f1"' } }),
    [upstreamUrl]: () => new Response(makeGuide('2026-11-15', 70938, 'UPSTREAM_OLD'), { status: 200, headers: { etag: '"u1"' } }),
  };
  const updater = startGuideUpdates({
    urls: [forkUrl, upstreamUrl],
    dir,
    intervalMs: 1e9,
    fetchImpl: async (url) => responses[url](),
  });
  t.after(() => updater.stop());

  assert.equal(await updater.check('manual'), true);
  let cur = currentGuide(dir, GUIDE_FILE);
  assert.equal(cur.meta.date, '2026-12-20');
  assert.equal(cur.meta.build, 71400);
  assert.match(cur.body, /FORK_WINS/);

  // 2. Equal date, upstream has higher build + fork returns HTTP 500 -> upstream still wins!
  responses = {
    [forkUrl]: () => new Response('Server Error', { status: 500 }),
    [upstreamUrl]: () => new Response(makeGuide('2026-12-20', 71500, 'HIGHER_BUILD_WINS'), { status: 200, headers: { etag: '"u2"' } }),
  };
  assert.equal(await updater.check('manual'), true);
  cur = currentGuide(dir, GUIDE_FILE);
  assert.equal(cur.meta.date, '2026-12-20');
  assert.equal(cur.meta.build, 71500);
  assert.match(cur.body, /HIGHER_BUILD_WINS/);

  // 3. Invalid HTML from both preserves last good guide.
  responses = {
    [forkUrl]: () => new Response('<html>403</html>', { status: 200 }),
    [upstreamUrl]: () => new Response('bad', { status: 404 }),
  };
  assert.equal(await updater.check('manual'), false);
  assert.equal(currentGuide(dir, GUIDE_FILE).meta.build, 71500);

  // compareGuides sanity.
  assert.ok(compareGuides({ meta: { date: '2026-12-21', build: 1 } }, { meta: { date: '2026-12-20', build: 99999 } }) > 0);
  assert.ok(compareGuides({ meta: { date: '2026-12-20', build: 71500 } }, { meta: { date: '2026-12-20', build: 71346 } }) > 0);
});

test('createForeverAlmanac honors explicit guideUrl override and null disable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-almanac-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fetched = [];
  const disabled = createForeverAlmanac({
    dir,
    guideUrl: null,
    fetchImpl: async (url) => { fetched.push(url); return new Response('', { status: 500 }); },
  });
  t.after(() => disabled.stop());
  const r0 = await disabled.checkUpdates('manual');
  assert.equal(r0.updated, false);
  assert.deepEqual(fetched, []);
  assert.equal(disabled.getStatus().autoUpdate, false);

  const customUrl = 'https://mirror.example/custom/wow-forever.md';
  const custom = createForeverAlmanac({
    dir,
    guideUrl: customUrl,
    intervalMs: 1e9,
    fetchImpl: async (url) => {
      fetched.push(url);
      if (url.endsWith(TOPICS_FILE)) return new Response(makeTopics('2099-01-01', 90000), { status: 200 });
      return new Response(makeGuide('2099-01-01', 90000, 'CUSTOM_MIRROR'), { status: 200 });
    },
  });
  t.after(() => custom.stop());
  const r1 = await custom.checkUpdates('manual');
  assert.equal(r1.updated, true);
  assert.deepEqual(fetched, [customUrl, 'https://mirror.example/custom/wow-forever-topics.md']);
  assert.match(custom.getBaseGuide().body, /CUSTOM_MIRROR/);
  assert.deepEqual(custom.getStatus().sources, [customUrl]);
});

test('selectPreMatch applies ~6 KB budget, per-topic dedup across turns, metadata tags, and ADR-0013 staleness suppression', () => {
  const bigSection = (title, kw) => `### ${title}\nkeywords: ${kw}\n${'Detailed Forever note. '.repeat(130)}`;
  const topics = parseGuide(makeTopics('2026-12-16', 71346, [
    '### Always brief',
    'keywords: always',
    '- Baseline rule.',
    bigSection('Riding, mounts and trainers', 'riding, mount, trainer'),
    bigSection('The Drowned City', 'drowned city, mount'),
    bigSection('City of Dalaran', 'dalaran, mount'),
  ].join('\n')));

  const almanac = createForeverAlmanac({
    autoStart: false,
    baseGuideOverride: parseGuide(makeGuide('2026-12-16', 71346)),
    topicsGuideOverride: topics,
  });

  // 1. Fresh + webSearch: true -> pre-injects within ~6 KB budget and tags [reviewedDate, build, stale].
  const freshNow = new Date(2026, 11, 18);
  const turn1 = almanac.selectPreMatch({
    question: 'Tell me about riding, mount, trainer, drowned city, and dalaran',
    webSearch: true,
    client: { build: 71346, version: '1.60.1' },
    now: freshNow,
  });
  assert.equal(turn1.suppressed, false);
  assert.ok(turn1.text.length <= ACP_TOPICS_BUDGET, `expected <= ${ACP_TOPICS_BUDGET}, got ${turn1.text.length}`);
  assert.ok(turn1.titles.includes('Always brief'));
  assert.ok(turn1.titles.includes('Riding, mounts and trainers'));
  assert.match(turn1.text, /\[reviewedDate: 2026-12-16, build: 71346, stale: false\]/);
  assert.equal(turn1.topics[0].stale, false);
  assert.equal(turn1.topics[0].build, 71346);

  // 2. Follow-up turn passes sentTopics -> previously sent titles are deduplicated!
  const turn2 = almanac.selectPreMatch({
    question: 'Tell me more about riding and city of dalaran',
    webSearch: true,
    client: { build: 71346, version: '1.60.1' },
    now: freshNow,
    sentTopics: new Set(turn1.titles),
  });
  assert.equal(turn2.suppressed, false);
  for (const already of turn1.titles) {
    assert.equal(turn2.titles.includes(already), false, `duplicate topic ${already} must not be re-injected`);
  }
  assert.ok(turn2.titles.includes('City of Dalaran'));

  // 3. Stale by age (> 21 days) + webSearch: true -> ADR-0013 suppresses automatic topic injection.
  const staleNow = new Date(2027, 1, 15);
  const suppressedAge = almanac.selectPreMatch({
    question: 'Tell me about mount',
    webSearch: true,
    client: { build: 71346 },
    now: staleNow,
  });
  assert.equal(suppressedAge.suppressed, true);
  assert.equal(suppressedAge.reason, 'stale');
  assert.equal(suppressedAge.text, '');
  assert.deepEqual(suppressedAge.titles, []);

  // 4. Stale by gameBuild > guide.build + webSearch: true -> suppresses too.
  const suppressedBuild = almanac.selectPreMatch({
    question: 'Tell me about mount',
    webSearch: true,
    client: { build: 72000 },
    now: freshNow,
  });
  assert.equal(suppressedBuild.suppressed, true);
  assert.equal(suppressedBuild.reason, 'game_newer');
  assert.equal(suppressedBuild.text, '');

  // 5. Stale + webSearch: false -> offline fallback still injects tagged with stale: true!
  const offlineFallback = almanac.selectPreMatch({
    question: 'Tell me about mount',
    webSearch: false,
    client: { build: 72000 },
    now: freshNow,
  });
  assert.equal(offlineFallback.suppressed, false);
  assert.ok(offlineFallback.titles.includes('Riding, mounts and trainers'));
  assert.match(offlineFallback.text, /\[reviewedDate: 2026-12-16, build: 71346, stale: true\]/);
});

test('user knowledge/ enforces 32 KB inline cap and indexes overflow into almanac.search()', (t) => {
  const kDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-uk-'));
  t.after(() => fs.rmSync(kDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(kDir, 'README.md'), 'Ignored readme');
  fs.writeFileSync(path.join(kDir, '_draft.md'), 'Ignored draft');
  fs.writeFileSync(path.join(kDir, '01-guild.md'), `Guild Raid Schedule: Wednesdays 20:00.\n${'A'.repeat(24000)}`);
  fs.writeFileSync(path.join(kDir, '02-loot-council.md'), `### Scarab Brooch Priority\nHealers get priority on Scarab Brooch in Qiraji runs.\n${'B'.repeat(16000)}`);

  const almanac = createForeverAlmanac({
    knowledgeDir: kDir,
    autoStart: false,
    baseGuideOverride: parseGuide(makeGuide('2026-12-16', 71346)),
    topicsGuideOverride: parseGuide(makeTopics('2026-12-16', 71346)),
  });

  const uk = almanac.getUserKnowledgeInline();
  assert.ok(uk.inlineBytes <= USER_KNOWLEDGE_INLINE_MAX_BYTES, `inline ${uk.inlineBytes} exceeds 32 KB`);
  assert.match(uk.inline, /Guild Raid Schedule/);
  assert.equal(uk.truncated, true);
  assert.deepEqual(uk.overflowFiles, ['02-loot-council.md']);
  assert.equal(uk.inline.includes('Scarab Brooch Priority'), false);

  const searchRes = almanac.search('Scarab Brooch priority healers');
  assert.ok(searchRes.results.length >= 1);
  assert.equal(searchRes.results[0].source, 'user_knowledge');
  assert.match(searchRes.results[0].text, /Scarab Brooch/);
});

test('built-in wow-forever.md and wow-forever-topics.md are refreshed and deduplicated', () => {
  const base = parseGuide(foreverGuide('wow-forever.md'));
  const topics = parseGuide(foreverGuide('wow-forever-topics.md'));
  assert.equal(base.meta.date, '2026-12-16');
  assert.equal(base.meta.build, 71346);
  assert.equal(topics.meta.date, '2026-12-16');
  assert.equal(topics.meta.build, 71346);

  // Source steering (#31) reflected in base guide.
  assert.match(base.body, /foreverdb\.net/);
  assert.match(base.body, /403 CloudFront/);
  assert.match(base.body, /warcraft\.wiki\.gg/);
  assert.match(base.body, /Live since December 9, 2026/i);

  // Deduplicated sections in topics guide.
  const titles = topicSections(topics.body).map((s) => s.title);
  assert.equal(titles.filter((t) => /riding/i.test(t)).length, 1, 'riding sections consolidated into 1');
  assert.equal(titles.filter((t) => /dual spec|respec|talent system/i.test(t)).length, 1, 'talent/dual-spec/respec consolidated into 1');
  assert.equal(titles.filter((t) => /ruleset/i.test(t)).length, 1, 'ruleset sections consolidated into 1');
  assert.equal(titles.filter((t) => /cozy sleeping bag/i.test(t)).length, 1, 'rested/sleeping-bag sections consolidated into 1');
});
