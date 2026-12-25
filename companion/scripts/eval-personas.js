#!/usr/bin/env node
// Opt-in live multi-turn Persona voice evaluation script.
// Usage:
//   npm run eval:personas -- [--persona fizzi,rizzik|all] [--lang en|es|de]
//                            [--allegiance Alliance|Horde|Neutral]
//                            [--web-search|--no-web-search] [--turns 5] [--dry-run]
//
// Runs a scripted 5-turn conversation on one persistent chat per Persona
// against the configured local provider using sampleContext, printing prompt
// char/token stats, each reply, <summary> checks, and cross-turn repetition checks.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canSearch, loadConfig } from '../src/config.js';
import { sampleContext } from '../src/assets.js';
import {
  PERSONA_IDS, PERSONAS, normalizeAllegiance, personaIntro,
} from '../src/context/personas.js';
import {
  buildAcpSystem, buildMessages, buildSystem, cleanAnswer, loadKnowledge,
} from '../src/context/prompt.js';
import { SUMMARY_MAX_CHARS, splitSummary } from '../src/context/summary.js';
import { normalizeLang } from '../src/i18n.js';
import { ask, closeProviderSessions, getAcpEngine } from '../src/providers/index.js';

export const SCRIPTED_TURNS = Object.freeze({
  en: Object.freeze([
    'Quick check — what should I finish first right now given where I am and my quests?',
    'My bags only have 3 free slots and my gear is getting beat up. Any quick prep before I keep pushing?',
    'What stats should I look for when filling my empty neck and ring slots as Retribution?',
    'Should I keep leveling Blacksmithing alongside Mining right now, or save my gold?',
    'Thanks! Give me a quick pep talk and one priority to focus on next.',
  ]),
  es: Object.freeze([
    'Rápido: ¿qué me conviene terminar primero ahora mismo según dónde estoy y mis misiones?',
    'Me quedan pocos huecos libres en las bolsas y mi equipo está algo dañado. ¿Qué preparo antes de seguir?',
    '¿Qué estadísticas debo buscar para llenar mis huecos vacíos de cuello y anillo como Reprensión?',
    '¿Sigo subiendo Herrería junto con Minería ahora o mejor ahorro mi oro?',
    '¡Gracias! Dame un último ánimo y una prioridad clara para seguir.',
  ]),
  de: Object.freeze([
    'Kurzer Check: Was sollte ich hier mit meinen aktuellen Quests zuerst abschließen?',
    'Ich habe nur noch wenige freie Taschenplätze und meine Ausrüstung leidet. Was sollte ich vorher erledigen?',
    'Auf welche Werte sollte ich als Vergelter für meinen leeren Hals- und Ringplatz achten?',
    'Soll ich Schmiedekunst zusammen mit Bergbau weiterleveln oder lieber mein Gold sparen?',
    'Danke! Gib mir noch eine kurze Motivation und eine klare nächste Priorität.',
  ]),
});

const DIEGETIC_LEAK_RE = [
  { label: 'JSON', re: /\bJSON\b/ },
  { label: 'MCP', re: /\bMCP\b/ },
  { label: 'system prompt', re: /\bsystem prompt\b/i },
  { label: 'context cache', re: /\bcontext cache\b/i },
  { label: 'according to the data', re: /\baccording to the data\b/i },
  { label: 'según los datos', re: /\bseg[uú]n los datos\b/i },
  { label: 'AI / language model', re: /\b(?:as an ai|language model|artificial intelligence)\b/i },
];

const TRADEMARK_RE = /\b(?:time is money|el tiempo es oro|zeit ist geld)\b/gi;
const GERMAN_ENGLISH_NICKNAME_RE = /\b(?:pal|boss|buddy|friend)\b/i;

function estTokens(chars) {
  return Math.round(chars / 4);
}

function normalizePhrase(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\{\{[^}]+\}\}/g, ' ')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractOpener(text) {
  const firstLine = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !/^##\s/.test(l)) || '';
  const words = normalizePhrase(firstLine).split(' ').filter(Boolean);
  return {
    raw: firstLine.slice(0, 72),
    key2: words.slice(0, 2).join(' '),
    key3: words.slice(0, 3).join(' '),
  };
}

function extractCloser(text) {
  const lines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';
  const sentences = lastLine.split(/(?<=[.!?])\s+/).filter(Boolean);
  const lastSentence = sentences[sentences.length - 1] || lastLine;
  const norm = normalizePhrase(lastSentence);
  return {
    raw: lastSentence.slice(0, 90),
    norm,
  };
}

export function analyzeTurn({ rawText, cleanText, split }) {
  const raw = String(rawText || '');
  const summaryMatch = /<summary>([\s\S]*?)<\/summary>/i.exec(raw);
  const hasExplicitSummary = Boolean(summaryMatch && summaryMatch[1].trim());
  const rawSummaryInner = summaryMatch ? summaryMatch[1].trim() : '';
  const summary = String(split?.summary || '');
  const summaryClean = !rawSummaryInner || !/\{\{|\}\}|\*\*|__|`|https?:\/\//i.test(rawSummaryInner);
  const diegeticLeaks = DIEGETIC_LEAK_RE.filter(({ re }) => re.test(cleanText)).map(({ label }) => label);
  const trademarkHits = (cleanText.match(TRADEMARK_RE) || []).length;

  return {
    hasExplicitSummary,
    summary,
    summaryChars: summary.length,
    summaryWithinGuide: summary.length > 0 && summary.length <= 140,
    summaryWithinHardCap: summary.length > 0 && summary.length <= SUMMARY_MAX_CHARS,
    summaryClean,
    opener: extractOpener(cleanText),
    closer: extractCloser(cleanText),
    diegeticLeaks,
    trademarkHits,
  };
}

export function analyzeConversation(turnResults, { lang = 'en' } = {}) {
  const total = turnResults.length;
  const explicitSummaries = turnResults.filter((t) => t.hasExplicitSummary).length;
  const withinGuideSummaries = turnResults.filter((t) => t.summaryWithinGuide).length;
  const cleanSummaries = turnResults.filter((t) => t.summaryClean).length;

  const openerCounts = new Map();
  const closerCounts = new Map();
  const trigramTurnCounts = new Map();
  const leaks = [];
  const germanNicknameLeaks = [];
  let trademarkTotal = 0;

  turnResults.forEach((t, idx) => {
    const turnNum = idx + 1;
    if (t.opener.key2) {
      const list = openerCounts.get(t.opener.key2) || [];
      list.push(turnNum);
      openerCounts.set(t.opener.key2, list);
    }
    if (t.closer.norm && t.closer.norm.split(' ').length >= 3) {
      const list = closerCounts.get(t.closer.norm) || [];
      list.push(turnNum);
      closerCounts.set(t.closer.norm, list);
    }
    const words = normalizePhrase(t.cleanText).split(' ').filter(Boolean);
    const seenInTurn = new Set();
    for (let i = 0; i <= words.length - 3; i++) {
      const tri = `${words[i]} ${words[i + 1]} ${words[i + 2]}`;
      if (tri.length >= 12) seenInTurn.add(tri);
    }
    for (const tri of seenInTurn) {
      trigramTurnCounts.set(tri, (trigramTurnCounts.get(tri) || 0) + 1);
    }
    for (const leak of t.diegeticLeaks) leaks.push(`T${turnNum}: ${leak}`);
    trademarkTotal += t.trademarkHits;
    if (lang === 'de' && GERMAN_ENGLISH_NICKNAME_RE.test(t.cleanText)) {
      germanNicknameLeaks.push(`T${turnNum}`);
    }
  });

  const repeatedOpeners = [...openerCounts.entries()]
    .filter(([, turns]) => turns.length > 1)
    .map(([phrase, turns]) => ({ phrase, turns }));
  const repeatedClosers = [...closerCounts.entries()]
    .filter(([, turns]) => turns.length > 1)
    .map(([phrase, turns]) => ({ phrase, turns }));
  const repeatedTrigrams = [...trigramTurnCounts.entries()]
    .filter(([, count]) => count >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([phrase, count]) => ({ phrase, count }));

  const warnings = [];
  if (explicitSummaries < total) warnings.push(`explicit <summary> on ${explicitSummaries}/${total} turns`);
  if (withinGuideSummaries < total) warnings.push(`summary <=140 chars on ${withinGuideSummaries}/${total} turns`);
  if (cleanSummaries < total) warnings.push(`clean plain-text summary on ${cleanSummaries}/${total} turns`);
  if (repeatedOpeners.length) warnings.push(`repeated openers: ${repeatedOpeners.map((r) => `"${r.phrase}" (T${r.turns.join(',T')})`).join('; ')}`);
  if (repeatedClosers.length) warnings.push(`repeated closers: ${repeatedClosers.map((r) => `"${r.phrase}" (T${r.turns.join(',T')})`).join('; ')}`);
  if (trademarkTotal > 1) warnings.push(`trademark catchphrase used ${trademarkTotal} times (limit: 1)`);
  if (leaks.length) warnings.push(`diegetic leaks: ${leaks.join(', ')}`);
  if (germanNicknameLeaks.length) warnings.push(`English nickname leaked in German on ${germanNicknameLeaks.join(', ')}`);

  return {
    total,
    explicitSummaries,
    withinGuideSummaries,
    cleanSummaries,
    repeatedOpeners,
    repeatedClosers,
    repeatedTrigrams,
    trademarkTotal,
    leaks,
    germanNicknameLeaks,
    warnings,
    passed: warnings.length === 0,
  };
}

export function parseEvalArgs(argv) {
  const opts = {
    personas: [],
    lang: 'en',
    allegiance: null,
    webSearch: null,
    provider: null,
    model: null,
    turns: 5,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--web-search') {
      opts.webSearch = true;
    } else if (a === '--no-web-search') {
      opts.webSearch = false;
    } else if (a === '--persona' && i + 1 < argv.length) {
      const raw = argv[++i];
      if (raw.toLowerCase() === 'all') {
        opts.personas.push(...PERSONA_IDS);
      } else {
        opts.personas.push(...raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
      }
    } else if (a === '--lang' && i + 1 < argv.length) {
      opts.lang = normalizeLang(argv[++i]) || 'en';
    } else if (a === '--allegiance' && i + 1 < argv.length) {
      const raw = argv[++i];
      const norm = normalizeAllegiance(raw);
      if (!norm && raw.toLowerCase() !== 'none' && raw.toLowerCase() !== 'null') {
        throw new Error(`Unknown --allegiance "${raw}". Use Alliance, Horde, Neutral, or none.`);
      }
      opts.allegiance = norm;
    } else if (a === '--provider' && i + 1 < argv.length) {
      opts.provider = argv[++i];
    } else if (a === '--model' && i + 1 < argv.length) {
      opts.model = argv[++i];
    } else if (a === '--turns' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 5) {
        throw new Error('--turns must be an integer between 1 and 5.');
      }
      opts.turns = n;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }

  if (opts.personas.length === 0) {
    opts.personas = [...PERSONA_IDS];
  } else {
    opts.personas = [...new Set(opts.personas)];
    for (const p of opts.personas) {
      if (!Object.hasOwn(PERSONAS, p)) {
        throw new Error(`Unknown persona "${p}". Available: ${PERSONA_IDS.join(', ')}`);
      }
    }
  }
  return opts;
}

function printHelp() {
  console.log([
    'Usage: npm run eval:personas -- [options]',
    '',
    'Options:',
    `  --persona <id[,id]|all>         Personas to evaluate (default: ${PERSONA_IDS.join(',')})`,
    '  --lang <en|es|de>               Language for prompt and scripted turns (default: en)',
    '  --allegiance <Alliance|Horde|Neutral|none>  Optional faction allegiance hook',
    '  --web-search / --no-web-search  Override webSearch setting from config.json',
    '  --provider <name>               Override configured provider (e.g. claude-code, antigravity, echo)',
    '  --model <id>                    Override model for active provider',
    '  --turns <1-5>                   Number of scripted turns (default: 5)',
    '  --dry-run                       Print prompt stats and scripted turns without calling the provider',
    '  -h, --help                      Show this help message',
  ].join('\n'));
}

function buildEvalContext(lang) {
  const ctx = sampleContext(lang);
  if (lang === 'de') {
    ctx.client = { ...(ctx.client || {}), locale: 'deDE' };
  }
  return ctx;
}

function applyOverrides(baseCfg, opts) {
  const cfg = structuredClone(baseCfg);
  if (opts.provider) cfg.provider = opts.provider;
  if (opts.webSearch !== null) cfg.webSearch = opts.webSearch;
  if (opts.model) {
    if (cfg.provider === 'claude-code') cfg.claudeCode = { ...cfg.claudeCode, model: opts.model };
    else if (cfg.provider === 'antigravity') cfg.antigravity = { ...cfg.antigravity, model: opts.model };
    else if (cfg.provider === 'anthropic') cfg.anthropic = { ...cfg.anthropic, model: opts.model };
    else if (cfg.provider === 'openai') cfg.openai = { ...cfg.openai, model: opts.model };
    else if (cfg.provider === 'codex') cfg.codex = { ...cfg.codex, model: opts.model };
  }
  return cfg;
}

async function runPersonaEval(personaId, cfg, opts, knowledge) {
  const ctx = buildEvalContext(opts.lang);
  const searchOn = canSearch(cfg);
  const intro = personaIntro(personaId, opts.lang, { allegiance: opts.allegiance });
  const acpNoGuide = buildAcpSystem(knowledge, personaId, {
    canSearch: searchOn, guide: null, client: ctx.client, lang: opts.lang, allegiance: opts.allegiance,
  });
  const acpWithGuide = buildAcpSystem(knowledge, personaId, {
    canSearch: searchOn, client: ctx.client, lang: opts.lang, allegiance: opts.allegiance,
  });
  const legacyNoGuide = buildSystem(knowledge, personaId, {
    canSearch: searchOn, guide: null, topics: null, client: ctx.client, lang: opts.lang, allegiance: opts.allegiance, includeFreshness: false,
  });

  console.log('====================================================================');
  console.log(`Persona: ${personaId} | lang=${opts.lang} | allegiance=${opts.allegiance || '(none)'} | provider=${cfg.provider} | webSearch=${searchOn}`);
  console.log(`Prompt stats:`);
  console.log(`  personaIntro:            ${intro.length} chars (~${estTokens(intro.length)} tok)`);
  console.log(`  buildAcpSystem (no guide): ${acpNoGuide.length} chars (~${estTokens(acpNoGuide.length)} tok)`);
  console.log(`  buildAcpSystem (+guide):   ${acpWithGuide.length} chars (~${estTokens(acpWithGuide.length)} tok)`);
  console.log(`  buildSystem (no guide):    ${legacyNoGuide.length} chars (~${estTokens(legacyNoGuide.length)} tok)`);

  const questions = (SCRIPTED_TURNS[opts.lang] || SCRIPTED_TURNS.en).slice(0, opts.turns);
  if (opts.dryRun) {
    console.log('\n[dry-run] Scripted turns:');
    questions.forEach((q, idx) => console.log(`  T${idx + 1}: ${q}`));
    return null;
  }

  const chatId = `eval-persona-${personaId}-${Date.now()}`;
  const history = [];
  const turnAnalyses = [];

  try {
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const req = {
        id: `${chatId}-t${i + 1}`,
        chat: { id: chatId, title: `Persona Eval (${personaId})` },
        assistant: personaId,
        lang: opts.lang,
        ...(opts.allegiance ? { allegiance: opts.allegiance } : {}),
        question: q,
        context: ctx,
        history: [...history],
      };
      const legacySystem = buildSystem(knowledge, personaId, {
        canSearch: searchOn,
        client: ctx.client,
        lang: opts.lang,
        allegiance: opts.allegiance,
        question: q,
        context: ctx,
      });

      const started = Date.now();
      const res = await ask(cfg, legacySystem, buildMessages(req), req, { usageLedger: null });
      const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
      const split = splitSummary(res.text || '');
      const cleanText = cleanAnswer(split.text);
      const analysis = analyzeTurn({ rawText: res.text || '', cleanText, split });
      turnAnalyses.push({ ...analysis, cleanText, question: q });
      history.push({ q, a: cleanText });

      const tokStr = res.usage
        ? ` | tok in=${res.usage.input} (cached=${res.usage.cached}) out=${res.usage.output}`
        : '';
      console.log(`\n--- Turn ${i + 1}/${questions.length} (${elapsedSec}s, ${res.model || cfg.provider}${tokStr}) ---`);
      console.log(`Q: ${q}`);
      console.log(`A:\n${cleanText}`);
      console.log(
        `Summary [${analysis.hasExplicitSummary ? 'tag' : 'FALLBACK'}, ${analysis.summaryChars} chars, ${analysis.summaryClean ? 'clean' : 'DIRTY'}]: ${analysis.summary}`,
      );
      console.log(`Opener: "${analysis.opener.raw}"`);
    }
  } finally {
    try { getAcpEngine().resetSession(chatId); } catch { /* ignore */ }
  }

  const report = analyzeConversation(turnAnalyses, { lang: opts.lang });
  console.log(`\n--- Voice & Repetition Report (${personaId}, ${opts.lang}) ---`);
  console.log(`  Explicit <summary>:  ${report.explicitSummaries}/${report.total}`);
  console.log(`  Summary <=140 chars: ${report.withinGuideSummaries}/${report.total}`);
  console.log(`  Summary plain text:  ${report.cleanSummaries}/${report.total}`);
  console.log(`  Trademark count:     ${report.trademarkTotal}`);
  console.log(`  Repeated openers:    ${report.repeatedOpeners.length ? report.repeatedOpeners.map((r) => `"${r.phrase}" (T${r.turns.join(',T')})`).join('; ') : 'none'}`);
  console.log(`  Repeated closers:    ${report.repeatedClosers.length ? report.repeatedClosers.map((r) => `"${r.phrase}" (T${r.turns.join(',T')})`).join('; ') : 'none'}`);
  if (report.repeatedTrigrams.length) {
    console.log(`  3-word phrases >=3x: ${report.repeatedTrigrams.map((r) => `"${r.phrase}" (${r.count}x)`).join('; ')}`);
  }
  console.log(`  Diegetic leaks:      ${report.leaks.length ? report.leaks.join('; ') : 'none'}`);
  console.log(`  Status:              ${report.passed ? 'PASS' : `WARN (${report.warnings.join(' | ')})`}`);
  return report;
}

async function main() {
  let opts;
  try {
    opts = parseEvalArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`Error: ${e.message}`);
    printHelp();
    process.exit(1);
  }
  if (opts.help) {
    printHelp();
    return;
  }

  const cfg = applyOverrides(loadConfig(), opts);
  const knowledge = loadKnowledge();

  try {
    for (const personaId of opts.personas) {
      await runPersonaEval(personaId, cfg, opts, knowledge);
    }
  } finally {
    await closeProviderSessions();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`Eval failed: ${e.message}`);
    process.exit(1);
  });
}
