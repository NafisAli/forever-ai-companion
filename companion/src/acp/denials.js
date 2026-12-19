// Refused tool calls, one JSON line each, so a live refusal can be traced to
// the exact tool call the agent sent (#45) and to where the Turn Tool Policy
// refused it (#51): `session/request_permission`, or the WoW MCP server's
// `tools/call` over `mcp/message` (Claude) or `http` (Antigravity).
// Best-effort, capped at ~256 KB, and never written under `node --test`.
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config.js';

const DENIALS_FILE = 'acp-permission-denials.log';
const MAX_BYTES = 256_000;

const clip = (v) => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…` : v);

export function recordToolDenial({ via, sessionId = null, toolCall = null, options = null, outcome = null }) {
  if (process.env.NODE_TEST_CONTEXT) return; // keep `node --test` out of the real data dir
  try {
    const rawInput = toolCall?.rawInput && typeof toolCall.rawInput === 'object'
      ? Object.fromEntries(Object.entries(toolCall.rawInput).map(([k, v]) => [k, clip(typeof v === 'string' ? v : JSON.stringify(v))]))
      : toolCall?.rawInput ?? null;
    const file = path.join(env.dataDir, DENIALS_FILE);
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${JSON.stringify({
      at: new Date().toISOString(),
      via,
      sessionId,
      toolCall: { toolCallId: toolCall?.toolCallId, name: toolCall?.name, title: clip(toolCall?.title), kind: toolCall?.kind, rawInput },
      options,
      outcome,
    })}\n`);
  } catch { /* diagnostics only */ }
}
