// Active discovery over ACP, shared by the subscription adapters. It is the auth-probe client
// path (`initialize` -> `session/new` in the isolated profile and sandbox cwd), nothing more:
// no prompt is ever sent. The session it creates is closed (best effort) and the agent
// process is stopped; `afterExit(sessionId)` runs last, for adapters that must delete files
// the agent left behind.
//
// ctx: { createClient, bin, args, cwd, env, initParams, sessionParams, timeoutMs }
export async function discoverViaSession(ctx, { normalize, afterExit } = {}) {
  const timeoutMs = ctx.timeoutMs ?? 30000;
  const client = ctx.createClient({
    bin: ctx.bin, args: ctx.args, cwd: ctx.cwd, env: ctx.env, timeoutMs,
  });
  let sessionId = null;
  try {
    await client.request('initialize', ctx.initParams, { timeoutMs });
    const res = await client.request('session/new', ctx.sessionParams, { timeoutMs });
    sessionId = typeof res?.sessionId === 'string' ? res.sessionId : null;
    const models = normalize(res?.configOptions, res?.models);
    if (sessionId) {
      try { await client.request('session/close', { sessionId }, { timeoutMs }); } catch { /* not supported */ }
    }
    return models;
  } finally {
    try { await client.close(); } catch { /* already gone */ }
    if (sessionId && afterExit) {
      try { await afterExit(sessionId); } catch { /* never fail a refresh over cleanup */ }
    }
  }
}
