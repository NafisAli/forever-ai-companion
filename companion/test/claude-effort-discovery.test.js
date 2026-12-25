// Claude subscription effort discovery (#110):
//  - resolves @anthropic-ai/claude-agent-sdk inside the installed claude-agent-acp adapter
//  - strips inherited CLAUDE_CODE_EFFORT_LEVEL while preserving CLAUDE_CODE_EXECUTABLE
//  - normalizes all 16 research models (levels, adapter names, true defaults, Haiku 4.5 = none)
//  - keeps missing defaults unknown (never guessed), preserves saved catalog when SDK/adapter fails
//  - runs through external node.exe so packaged Windows SEA .exe works identically
//  - proves against a local HTTP server that zero model requests are sent
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import {
  DEFAULT_CLAUDE_ACP_VERSION,
  claudeAcpEntrypoint,
  claudeDiscoveryContext,
  findClaudeAcp,
  findClaudeAgentSdk,
  findNode,
} from '../src/acp/claude.js';
import { APP_ID, roamingDir } from '../src/config.js';
import { createCatalog } from '../src/models/catalog.js';
import claudeCode, { effortLevelName, normalizeSdkModels } from '../src/models/sources/claude-code.js';

const FIVE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const FOUR_LEVELS = ['low', 'medium', 'high', 'max'];

// The 16 Claude subscription models measured in docs/research/effort-levels.md.
const RESEARCH_16_SDK_MODELS = [
  { value: 'default', displayName: 'Default (recommended)', description: 'Use the default model (currently Sonnet 5.6)', resolvedModel: 'claude-sonnet-5-6', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'opus', displayName: 'Opus', description: 'For complex work and everyday tasks', resolvedModel: 'claude-opus-5-6', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'fable', displayName: 'Fable', description: 'For your toughest challenges', resolvedModel: 'claude-fable-5-2', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'sonnet', displayName: 'Sonnet', description: 'Most efficient for simpler tasks', resolvedModel: 'claude-sonnet-5-6', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'haiku', displayName: 'Haiku', description: 'Fastest for quick answers', resolvedModel: 'claude-haiku-5-5', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks', resolvedModel: 'claude-sonnet-5-5', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'Most capable for your hardest and longest-running tasks', resolvedModel: 'claude-fable-5-1', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest for quick answers', resolvedModel: 'claude-haiku-4-5-20251001' },
  { value: 'claude-sonnet-5', displayName: 'Sonnet 5', description: 'Efficient for routine tasks', resolvedModel: 'claude-sonnet-5', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-opus-5', displayName: 'Opus 5', description: 'Best for everyday, complex tasks', resolvedModel: 'claude-opus-5', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-fable-5', displayName: 'Fable 5', description: 'Most capable for your hardest and longest-running tasks', resolvedModel: 'claude-fable-5', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-opus-4-8', displayName: 'Opus 4.8', description: 'Best for everyday, complex tasks', resolvedModel: 'claude-opus-4-8', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-opus-4-7', displayName: 'Opus 4.7', description: 'Best for everyday, complex tasks', resolvedModel: 'claude-opus-4-7', supportsEffort: true, supportedEffortLevels: FIVE_LEVELS },
  { value: 'claude-opus-4-6', displayName: 'Opus 4.6', description: 'Best for everyday, complex tasks', resolvedModel: 'claude-opus-4-6', supportsEffort: true, supportedEffortLevels: FOUR_LEVELS },
  { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: 'Efficient for routine tasks', resolvedModel: 'claude-sonnet-4-6', supportsEffort: true, supportedEffortLevels: FOUR_LEVELS },
];

const RESEARCH_16_DEFAULTS = {
  default: 'medium',
  opus: 'medium',
  fable: 'medium',
  sonnet: 'medium',
  haiku: 'medium',
  'claude-opus-5-5': 'medium',
  'claude-sonnet-5-5': 'medium',
  'claude-fable-5-1': 'high',
  'claude-haiku-4-5-20251001': null,
  'claude-sonnet-5': 'high',
  'claude-opus-5': 'high',
  'claude-fable-5': 'high',
  'claude-opus-4-8': 'high',
  'claude-opus-4-7': 'xhigh',
  'claude-opus-4-6': 'high',
  'claude-sonnet-4-6': 'high',
};

function makeTempAdapter(t, { bundledVersion = '2.1.341', sdkEntry = 'sdk.mjs', sdkSource = 'export function query() {}' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-claude-sdk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptPath = claudeAcpEntrypoint(dir);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, '// fake claude-agent-acp\n');
  if (sdkEntry !== null) {
    const sdkDir = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-agent-sdk',
      main: sdkEntry,
      ...(bundledVersion ? { claudeCodeVersion: bundledVersion } : {}),
    }));
    if (sdkSource !== null) {
      fs.writeFileSync(path.join(sdkDir, sdkEntry), sdkSource);
    }
  }
  return { dir, found: { kind: 'script', nodePath: process.execPath, scriptPath, version: '0.117.1', source: 'managed' } };
}

test('findClaudeAgentSdk resolves sdk.mjs inside the installed adapter and returns null when missing', (t) => {
  const { dir, found } = makeTempAdapter(t);
  const expected = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
  assert.equal(findClaudeAgentSdk(found.scriptPath), expected);

  const missingPkg = makeTempAdapter(t, { sdkEntry: null });
  assert.equal(findClaudeAgentSdk(missingPkg.found.scriptPath), null);

  const missingEntry = makeTempAdapter(t, { sdkSource: null });
  assert.equal(findClaudeAgentSdk(missingEntry.found.scriptPath), null);
  assert.equal(findClaudeAgentSdk(null), null);
});

test('claudeDiscoveryContext includes nodePath and sdkPath, strips inherited CLAUDE_CODE_EFFORT_LEVEL, and keeps newer player Claude Code', (t) => {
  const { dir, found } = makeTempAdapter(t, { bundledVersion: '2.1.341' });
  const savedEffort = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  const savedExe = process.env.CLAUDE_CODE_EXECUTABLE;
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'low';
  delete process.env.CLAUDE_CODE_EXECUTABLE;
  t.after(() => {
    if (savedEffort === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = savedEffort;
    if (savedExe === undefined) delete process.env.CLAUDE_CODE_EXECUTABLE;
    else process.env.CLAUDE_CODE_EXECUTABLE = savedExe;
  });

  const ownClaude = path.resolve('claude-own.exe');
  const ctx = claudeDiscoveryContext({}, {
    findClaudeAcpImpl: () => found,
    cwd: dir,
    findClaudeCodeImpl: () => ({ path: ownClaude }),
    versionImpl: () => '2.1.357',
  });

  assert.equal(ctx.nodePath, process.execPath);
  assert.equal(ctx.sdkPath, path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs'));
  assert.equal(ctx.cwd, dir);
  assert.equal(ctx.env.CLAUDE_CODE_EXECUTABLE, ownClaude);
  assert.equal(
    Object.keys(ctx.env).some((k) => k.toUpperCase() === 'CLAUDE_CODE_EFFORT_LEVEL'),
    false,
    'inherited CLAUDE_CODE_EFFORT_LEVEL must be stripped from discovery env',
  );
  assert.equal(
    Object.keys(ctx.env).some((k) => k.toUpperCase() === 'CLAUDE_AGENT_SDK_VERSION'),
    false,
    'inherited CLAUDE_AGENT_SDK_VERSION must be stripped so the installed SDK reports its own version',
  );
  // Parent process.env is not mutated.
  assert.equal(process.env.CLAUDE_CODE_EFFORT_LEVEL, 'low');
});

test('normalizeSdkModels produces all 16 research models with adapter level names, true defaults, and Haiku 4.5 as none', () => {
  assert.deepEqual(
    ['low', 'medium', 'high', 'xhigh', 'max'].map(effortLevelName),
    ['Low', 'Medium', 'High', 'Xhigh', 'Max'],
  );

  const entries = normalizeSdkModels(RESEARCH_16_SDK_MODELS, RESEARCH_16_DEFAULTS);
  assert.equal(entries.length, 16);
  assert.deepEqual(entries.slice(0, 5).map((m) => m.id), ['default', 'opus', 'fable', 'sonnet', 'haiku']);

  const byId = Object.fromEntries(entries.map((m) => [m.id, m]));
  assert.equal(byId.default.label, 'Default (recommended)');
  assert.equal(byId.default.description, 'Sonnet 5.6');
  assert.equal(byId.default.isDefault, true);
  assert.equal(byId.opus.label, 'Opus 5.6');
  assert.equal(byId.fable.label, 'Fable 5.2');
  assert.equal(byId.sonnet.label, 'Sonnet 5.6');
  assert.equal(byId.haiku.label, 'Haiku 5.5');

  const expectedFive = [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'Xhigh' },
    { id: 'max', name: 'Max' },
  ];
  const expectedFour = [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ];

  for (const id of ['default', 'opus', 'fable', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5']) {
    assert.deepEqual(byId[id].effortLevels, expectedFive, `${id} levels`);
    assert.deepEqual(byId[id].efforts, FIVE_LEVELS, `${id} efforts`);
    assert.equal(byId[id].defaultEffort, 'medium', `${id} default`);
  }
  for (const id of ['claude-fable-5-1', 'claude-sonnet-5', 'claude-opus-5', 'claude-fable-5', 'claude-opus-4-8']) {
    assert.deepEqual(byId[id].effortLevels, expectedFive, `${id} levels`);
    assert.equal(byId[id].defaultEffort, 'high', `${id} default`);
  }
  assert.deepEqual(byId['claude-opus-4-7'].effortLevels, expectedFive);
  assert.equal(byId['claude-opus-4-7'].defaultEffort, 'xhigh');
  for (const id of ['claude-opus-4-6', 'claude-sonnet-4-6']) {
    assert.deepEqual(byId[id].effortLevels, expectedFour, `${id} levels`);
    assert.deepEqual(byId[id].efforts, FOUR_LEVELS, `${id} efforts`);
    assert.equal(byId[id].defaultEffort, 'high', `${id} default`);
  }

  // Haiku 4.5 has none (empty array, distinct from unknown).
  assert.deepEqual(byId['claude-haiku-4-5-20251001'].effortLevels, []);
  assert.equal(byId['claude-haiku-4-5-20251001'].defaultEffort, undefined);
  assert.equal(byId['claude-haiku-4-5-20251001'].efforts, undefined);
});

test('normalizeSdkModels leaves missing or unrecognized defaults as unknown (never guesses) and rejects SDK schema without effort metadata', () => {
  const entries = normalizeSdkModels([
    { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'], recommended: 'medium' },
    { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-6', supportsEffort: true, supportedEffortLevels: ['low', 'high'], recommended: 'low' },
  ], {
    opus: null,
    sonnet: 'extreme', // not in supportedEffortLevels
  });
  const byId = Object.fromEntries(entries.map((m) => [m.id, m]));
  assert.equal(byId.opus.defaultEffort, undefined);
  assert.equal(byId.sonnet.defaultEffort, undefined);
  assert.deepEqual(byId.opus.effortLevels, [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }]);

  // If the SDK stops reporting supportsEffort/supportedEffortLevels altogether, throw so saved catalog stays intact.
  assert.throws(() => normalizeSdkModels([
    { value: 'opus', displayName: 'Opus 5.6' },
    { value: 'sonnet', displayName: 'Sonnet 5.6' },
  ], {}), /effort/i);

  // If the SDK omits supportsEffort but still sends supportedEffortLevels, read levels rather than collapsing to [].
  const levelsOnly = normalizeSdkModels([
    { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-6', supportedEffortLevels: ['low', 'medium', 'high'] },
    { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', supportsEffort: false, supportedEffortLevels: ['low'] },
  ], { opus: 'medium' });
  assert.deepEqual(levelsOnly[0].effortLevels.map((l) => l.id), ['low', 'medium', 'high']);
  assert.equal(levelsOnly[0].defaultEffort, 'medium');
  assert.deepEqual(levelsOnly[1].effortLevels, []);
});

test('claudeCode.discover runs one SDK session via external node, returns all 16 models, never calls setModel, strips CLAUDE_CODE_EFFORT_LEVEL, and forwards newer Claude Code', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-claude-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const traceFile = path.join(dir, 'trace.json');
  const fakeSdkSource = `
import fs from 'node:fs';
const MODELS = ${JSON.stringify(RESEARCH_16_SDK_MODELS)};
const DEFAULTS = ${JSON.stringify(RESEARCH_16_DEFAULTS)};
const TRACE_FILE = ${JSON.stringify(traceFile)};

export function query({ prompt, options }) {
  // Also prove stdout noise from the SDK cannot corrupt the JSON result.
  console.log('noisy sdk log on stdout');
  const trace = {
    cwd: options.cwd,
    settingSources: options.settingSources,
    tools: options.tools,
    strictMcpConfig: options.strictMcpConfig,
    persistSession: options.persistSession,
    pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable ?? null,
    hasEffortEnvInOptions: Object.keys(options.env || {}).some((k) => k.toUpperCase() === 'CLAUDE_CODE_EFFORT_LEVEL'),
    hasEffortEnvInProcess: Object.keys(process.env).some((k) => k.toUpperCase() === 'CLAUDE_CODE_EFFORT_LEVEL'),
    promptYielded: false,
    setModelCalled: false,
    appliedModels: [],
    closed: false,
  };
  let currentModel = 'default';
  // Check whether prompt yields anything before close.
  const iter = prompt[Symbol.asyncIterator]();
  const nextPromise = iter.next().then((r) => {
    if (!r.done) trace.promptYielded = true;
  }, () => {});
  return {
    async initializationResult() {
      return { models: MODELS };
    },
    async setModel() {
      trace.setModelCalled = true;
      throw new Error('setModel must never be called during discovery');
    },
    async applyFlagSettings(settings) {
      currentModel = settings.model;
      trace.appliedModels.push(currentModel);
    },
    async getSettings() {
      const envEffort = Object.entries(options.env || {}).find(([k]) => k.toUpperCase() === 'CLAUDE_CODE_EFFORT_LEVEL')?.[1];
      return { applied: { effort: envEffort ?? DEFAULTS[currentModel] ?? null, model: currentModel } };
    },
    close() {
      trace.closed = true;
      fs.writeFileSync(TRACE_FILE, JSON.stringify(trace));
      void nextPromise;
    },
  };
}
`;
  const { found } = makeTempAdapter(t, { bundledVersion: '2.1.341', sdkSource: fakeSdkSource });
  const ownClaude = path.join(dir, 'claude-2.1.357.exe');
  const ctx = claudeDiscoveryContext({}, {
    findClaudeAcpImpl: () => found,
    cwd: dir,
    findClaudeCodeImpl: () => ({ path: ownClaude }),
    versionImpl: () => '2.1.357',
  });
  // Even if a caller passes mixed-case CLAUDE_CODE_EFFORT_LEVEL in ctx.env directly, discover() strips it.
  ctx.env = { ...ctx.env, claude_code_effort_level: 'low' };

  const models = await claudeCode.discover(ctx);
  assert.equal(models.length, 16);
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  assert.equal(byId.default.defaultEffort, 'medium');
  assert.equal(byId['claude-opus-4-7'].defaultEffort, 'xhigh');
  assert.equal(byId['claude-opus-4-6'].defaultEffort, 'high');
  assert.deepEqual(byId['claude-haiku-4-5-20251001'].effortLevels, []);
  assert.equal(byId['claude-haiku-4-5-20251001'].defaultEffort, undefined);

  const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'));
  assert.deepEqual(trace.settingSources, []);
  assert.deepEqual(trace.tools, []);
  assert.equal(trace.strictMcpConfig, true);
  assert.equal(trace.persistSession, false);
  assert.equal(trace.pathToClaudeCodeExecutable, ownClaude);
  assert.equal(trace.hasEffortEnvInOptions, false);
  assert.equal(trace.hasEffortEnvInProcess, false);
  assert.equal(trace.promptYielded, false);
  assert.equal(trace.setModelCalled, false);
  assert.equal(trace.closed, true);
  assert.equal(trace.appliedModels.includes('claude-haiku-4-5-20251001'), false, 'no-effort model needs no default probe');
});

test('claudeCode.discover stores missing defaults as unknown when getSettings is absent or applyFlagSettings fails for a model', async (t) => {
  // Case A: getSettings removed in a newer SDK -> levels still work, defaults are unknown.
  const noGetSettings = makeTempAdapter(t, {
    sdkSource: `
export function query() {
  return {
    async initializationResult() {
      return {
        models: [
          { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
        ],
      };
    },
    async applyFlagSettings() {},
    close() {},
  };
}
`,
  });
  const ctxA = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => noGetSettings.found, cwd: noGetSettings.dir });
  const modelsA = await claudeCode.discover(ctxA);
  assert.equal(modelsA.length, 1);
  assert.deepEqual(modelsA[0].effortLevels, [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }]);
  assert.equal(modelsA[0].defaultEffort, undefined);

  // Case B: applyFlagSettings throws on one model -> that model stays unknown (no carry-over from previous model).
  const partialFail = makeTempAdapter(t, {
    sdkSource: `
export function query() {
  let current = 'opus';
  return {
    async initializationResult() {
      return {
        models: [
          { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
          { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
        ],
      };
    },
    async applyFlagSettings({ model }) {
      if (model === 'sonnet') throw new Error('rejected');
      current = model;
    },
    async getSettings() {
      return { applied: { effort: current === 'opus' ? 'high' : 'low' } };
    },
    close() {},
  };
}
`,
  });
  const ctxB = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => partialFail.found, cwd: partialFail.dir });
  const modelsB = await claudeCode.discover(ctxB);
  const byIdB = Object.fromEntries(modelsB.map((m) => [m.id, m]));
  assert.equal(byIdB.opus.defaultEffort, 'high');
  assert.equal(byIdB.sonnet.defaultEffort, undefined);
});

test('without the adapter or when the SDK has changed, the saved catalog stays intact', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-claude-fallback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const catalogFile = path.join(dir, 'model-catalog.json');
  const savedEntry = {
    id: 'opus',
    label: 'Opus 5.6',
    alias: true,
    tier: 'smartest',
    effortLevels: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }],
    efforts: ['low', 'medium'],
    defaultEffort: 'medium',
  };
  fs.writeFileSync(catalogFile, JSON.stringify({
    version: 1,
    presets: { 'claude-code': { models: [savedEntry], fetchedAt: 1000 } },
  }));

  // 1. Adapter not installed -> context is null.
  let nextCtx = null;
  const cat = createCatalog([claudeCode], { file: catalogFile, context: () => nextCtx });
  let res = await cat.refresh('claude-code');
  assert.equal(res.refreshed, false);
  assert.equal(res.error, 'unavailable');
  assert.deepEqual(cat.list('claude-code').models[0].effortLevels, savedEntry.effortLevels);
  assert.equal(cat.list('claude-code').models[0].defaultEffort, 'medium');

  // 2. Adapter installed without SDK on disk.
  const noSdk = makeTempAdapter(t, { sdkEntry: null });
  nextCtx = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => noSdk.found, cwd: noSdk.dir });
  res = await cat.refresh('claude-code');
  assert.equal(res.refreshed, false);
  assert.equal(cat.list('claude-code').models[0].defaultEffort, 'medium');

  // 3. SDK changed: query export removed.
  const brokenQuery = makeTempAdapter(t, { sdkSource: 'export const notQuery = 1;' });
  nextCtx = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => brokenQuery.found, cwd: brokenQuery.dir });
  res = await cat.refresh('claude-code');
  assert.equal(res.refreshed, false);
  assert.equal(cat.list('claude-code').models[0].defaultEffort, 'medium');

  // 4. SDK changed: models omit effort fields completely.
  const noEffortSchema = makeTempAdapter(t, {
    sdkSource: `
export function query() {
  return {
    async initializationResult() {
      return { models: [{ value: 'opus', displayName: 'Opus 5.6' }] };
    },
    close() {},
  };
}
`,
  });
  nextCtx = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => noEffortSchema.found, cwd: noEffortSchema.dir });
  res = await cat.refresh('claude-code');
  assert.equal(res.refreshed, false);
  assert.equal(cat.list('claude-code').models[0].defaultEffort, 'medium');
});

test('esbuild CJS bundle (packaged .exe format) runs claudeCode.discover cleanly via external node', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-claude-cjs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outfile = path.join(dir, 'claude-code.cjs');
  await esbuild({
    entryPoints: [fileURLToPath(new URL('../src/models/sources/claude-code.js', import.meta.url))],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    define: { 'import.meta.url': '__faic_import_meta_url' },
    banner: { js: 'const __faic_import_meta_url = require("url").pathToFileURL(__filename).href;' },
    logLevel: 'silent',
  });

  const { found } = makeTempAdapter(t, {
    sdkSource: `
export function query() {
  return {
    async initializationResult() {
      return {
        models: [
          { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
          { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', resolvedModel: 'claude-haiku-4-5-20251001' },
        ],
      };
    },
    async applyFlagSettings() {},
    async getSettings() { return { applied: { effort: 'medium' } }; },
    close() {},
  };
}
`,
  });

  const requireFromBundle = createRequire(import.meta.url);
  const bundled = requireFromBundle(outfile).default;
  const ctx = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => found, cwd: dir });
  const models = await bundled.discover(ctx);
  assert.equal(models.length, 2);
  assert.equal(models[0].id, 'opus');
  assert.equal(models[0].defaultEffort, 'medium');
  assert.deepEqual(models[1].effortLevels, []);
});

function findInstalledClaudeAdapterForLocalServerTest() {
  const direct = findClaudeAcp();
  if (direct?.kind === 'script' && findClaudeAgentSdk(direct.scriptPath)) return direct;
  const nodePath = findNode();
  if (!nodePath) return null;
  const packagedEntry = claudeAcpEntrypoint(
    path.join(roamingDir(), APP_ID, 'tools', 'claude-acp', DEFAULT_CLAUDE_ACP_VERSION),
  );
  if (fs.existsSync(packagedEntry) && findClaudeAgentSdk(packagedEntry)) {
    return { kind: 'script', nodePath, scriptPath: packagedEntry, version: DEFAULT_CLAUDE_ACP_VERSION, source: 'managed' };
  }
  return null;
}

test('local server: real Claude SDK lookup sends no model request and ignores inherited CLAUDE_CODE_EFFORT_LEVEL', async (t) => {
  const installed = findInstalledClaudeAdapterForLocalServerTest();
  if (!installed) {
    t.skip('claude-agent-acp is not installed on this machine');
    return;
  }

  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock server' } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());

  const savedEffort = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'low';
  t.after(() => {
    if (savedEffort === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = savedEffort;
  });

  const runWithInheritedEffort = async (inheritedLevel) => {
    process.env.CLAUDE_CODE_EFFORT_LEVEL = inheritedLevel;
    const ctx = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => installed, cwd: os.tmpdir() });
    ctx.env = {
      ...ctx.env,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${srv.address().port}`,
      ANTHROPIC_API_KEY: 'sk-ant-test-local-dummy',
      CLAUDE_CODE_EFFORT_LEVEL: inheritedLevel,
    };
    return claudeCode.discover(ctx);
  };

  const modelsFromLow = await runWithInheritedEffort('low');
  const modelsFromMax = await runWithInheritedEffort('max');
  assert.ok(modelsFromLow.length > 0, 'real SDK lookup should return models');

  // Verify zero model requests (no POST /v1/messages or any messages/completions request).
  const modelRequests = requests.filter((r) => r.method === 'POST' || /\/messages|\/complete/i.test(r.url || ''));
  assert.deepEqual(modelRequests, [], `expected zero model requests, saw: ${JSON.stringify(modelRequests)}`);

  // Verify effort levels use adapter names and inherited CLAUDE_CODE_EFFORT_LEVEL (low vs max) produces the exact same true defaults.
  const opusLow = modelsFromLow.find((m) => m.id === 'opus') || modelsFromLow.find((m) => m.effortLevels?.length);
  const opusMax = modelsFromMax.find((m) => m.id === opusLow.id);
  assert.ok(opusLow && opusMax, 'expected at least one model with effort levels');
  assert.ok(opusLow.effortLevels.length >= 3);
  assert.equal(opusLow.effortLevels[0].name, 'Low');
  assert.equal(opusLow.defaultEffort, opusMax.defaultEffort, 'inherited CLAUDE_CODE_EFFORT_LEVEL must not alter the model default');
  assert.notEqual(opusLow.defaultEffort, 'low');
  assert.notEqual(opusLow.defaultEffort, 'max');
  assert.ok(opusLow.effortLevels.some((l) => l.id === opusLow.defaultEffort), 'defaultEffort should be one of the model levels');
});
