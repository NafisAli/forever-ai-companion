// The pinned claude-agent-acp runs the player's own Claude Code when it is newer than the copy
// that came with the adapter, so new models show up without a release (ADR-0018).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { askClaudeCode, claudeAcpEntrypoint, claudeAcpEnv, claudeDiscoveryContext } from '../src/acp/claude.js';
import { claudeCodeVersion } from '../src/claude-code.js';

const OWN = path.resolve('claude.exe');

function adapter(t, bundled) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faic-own-claude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = process.env.CLAUDE_CODE_EXECUTABLE;
  delete process.env.CLAUDE_CODE_EXECUTABLE;
  t.after(() => {
    if (saved === undefined) delete process.env.CLAUDE_CODE_EXECUTABLE;
    else process.env.CLAUDE_CODE_EXECUTABLE = saved;
  });
  if (bundled) {
    const sdk = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
    fs.mkdirSync(sdk, { recursive: true });
    fs.writeFileSync(path.join(sdk, 'package.json'), JSON.stringify({ claudeCodeVersion: bundled }));
  }
  return { kind: 'script', nodePath: process.execPath, scriptPath: claudeAcpEntrypoint(dir) };
}
const own = (version, file = OWN) => ({ findClaudeCodeImpl: () => ({ path: file }), versionImpl: () => version });

test('the player\'s Claude Code is used only when it is newer than the bundled one', (t) => {
  const found = adapter(t, '2.1.341');
  const exe = (opts) => claudeAcpEnv(found, {}, opts).CLAUDE_CODE_EXECUTABLE;
  assert.equal(exe(own('2.1.357')), OWN);
  assert.equal(exe(own('2.2.0')), OWN);
  assert.equal(exe(own('2.1.341')), undefined, 'same version');
  assert.equal(exe(own('2.1.99')), undefined, 'older, though it sorts later as text');
  assert.equal(exe(own(null)), undefined, 'unknown version');
  assert.equal(exe({ findClaudeCodeImpl: () => null }), undefined, 'not installed');
  assert.equal(claudeAcpEnv(found, {}, own('2.1.357')).CLAUDE_AGENT_ACP_EXPERIMENTAL_V2, '1');
});

test('a Claude Code that needs a shell is not handed to the adapter', { skip: process.platform !== 'win32' }, (t) => {
  const env = claudeAcpEnv(adapter(t, '2.1.341'), {}, own('2.1.357', 'C:\\npm\\claude.cmd'));
  assert.equal(env.CLAUDE_CODE_EXECUTABLE, undefined);
});

test('the bundled copy stays when its version is unknown, and an explicit choice wins', (t) => {
  assert.equal(claudeAcpEnv(adapter(t, null), {}, own('2.1.357')).CLAUDE_CODE_EXECUTABLE, undefined);
  const found = adapter(t, '2.1.341');
  process.env.CLAUDE_CODE_EXECUTABLE = path.resolve('chosen.exe');
  assert.equal(claudeAcpEnv(found, {}, own('2.1.357')).CLAUDE_CODE_EXECUTABLE, path.resolve('chosen.exe'));
});

test('the model list and the turns run the same Claude Code', async (t) => {
  const found = adapter(t, '2.1.341');
  const ctx = claudeDiscoveryContext({}, { findClaudeAcpImpl: () => found, cwd: os.tmpdir(), ...own('2.1.357') });
  assert.equal(ctx.env.CLAUDE_CODE_EXECUTABLE, OWN);

  const seen = [];
  const engine = {
    prompt: async (o) => {
      seen.push(o.env);
      return { text: 'Hi.', stopReason: 'end_turn', model: 'sonnet' };
    },
  };
  const cfg = { provider: 'claude-code', preset: 'claude-code', claudeCode: { model: 'sonnet' }, timeoutMs: 5000 };
  await askClaudeCode(engine, cfg, 'system', [{ role: 'user', content: 'Hello' }], { id: 'q1', question: 'Hello' }, {
    findClaudeAcp: () => found, cwd: os.tmpdir(), ...own('2.1.357'),
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].CLAUDE_CODE_EXECUTABLE, OWN);
  assert.equal(seen[0].CLAUDE_CODE_THINKING_DISPLAY, 'summarized');
});

test('claudeCodeVersion is null for a program that is missing or is not Claude Code', () => {
  assert.equal(claudeCodeVersion(path.join(os.tmpdir(), 'no-such-claude.exe')), null);
  // Node answers `--version` with a leading "v".
  assert.equal(claudeCodeVersion(process.execPath), null);
});
