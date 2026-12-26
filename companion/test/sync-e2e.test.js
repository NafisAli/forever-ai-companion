// Track 9 (#44), end-to-end (handoff 9.3): the REAL addon (every file the .toc loads, so the real
// Core, Proactive and AmbientSync) and the REAL companion watcher together, over the Rune Halo.
//
//   Core:Ask / Core:Sync (manual, tip, Ambient Sync) -> Collect -> context sync token + gone
//     -> Uplink Beats -> RuneHalo -> composited pixels -> screen reader -> watcher
//     (resolveSync, ack / resync / resync_retry, REPLY) -> Downlink slots
//     -> Live -> Core:ApplyControl / ApplyReply -> Proactive / AmbientSync results
//
// The Rune Halo path (rather than the Voice) because it is the transport the other end of the
// contract is built around (a background cast for tips and syncs) and the harness of halo-e2e
// already carries it; the voice has no companion-side reader to run here. Only the AI is fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { proactiveQuestion } from '../src/context/proactive.js';
import { contextSyncToken } from '../src/context/cache.js';
import { rig } from './halo-rig.js';
import { addon } from './halo-addon.js';

// ---------------------------------------------------------------- addon side extras

const DRIVER = `
  REQS, RESULTS = {}, {}
  -- Records every request the addon builds and every result its tips and syncs hear about.
  function SPY()
    local build = ns.Core.BuildFrame
    ns.Core.BuildFrame = function(self, req, ...)
      local frame, why = build(self, req, ...)
      local keys = {}
      for k in pairs(req.hashes or {}) do keys[#keys + 1] = k end
      table.sort(keys)
      REQS[#REQS + 1] = table.concat({
        tostring(req.id), tostring(req.sync), table.concat(req.gone or {}, ","), table.concat(keys, ","),
        tostring(req.resyncRetry), tostring(req.op), tostring(req.same), tostring(req.question),
        tostring(req.proactive and req.proactive.kind),
      }, "|")
      return frame, why
    end
    local tipResult = ns.Proactive.OnTipResult
    ns.Proactive.OnTipResult = function(self, id, key, result)
      RESULTS[#RESULTS + 1] = "tip:" .. tostring(id) .. ":" .. tostring(key) .. ":" .. tostring(result)
      return tipResult(self, id, key, result)
    end
    local syncResult = ns.AmbientSync.OnSyncResult
    ns.AmbientSync.OnSyncResult = function(self, id, result)
      RESULTS[#RESULTS + 1] = "sync:" .. tostring(id) .. ":" .. tostring(result)
      return syncResult(self, id, result)
    end
    -- The Rune Halo, whatever Fizzi's own Uplink Style is: with its small Beats a sync needs several.
    ns.Personas.list.fizzi.uplinkStyle = "titan_halo"
    ns.Personas:Set("fizzi")
    ns.Proactive:SetSettings({ enabled = true, level = true, zone = true, dungeon = true, talents = true, profession = true, cooldownMin = 0 })
    ns.Proactive.readyAt = 0
  end
  -- A level tip goes through the real Proactive queue and Tick; returns once its cast is on screen.
  function SEND_TIP(key, level)
    ns.Proactive:Enqueue("level", key, { level = level }, "milestone")
    for i = 1, 1200 do
      if i % 60 == 1 then ns.Proactive:Tick() end
      if ns.RuneHalo.playing and next(ns.Proactive.inflight) then return next(ns.Proactive.inflight) end
      STEP()
    end
    error("the tip never went out")
  end
  -- "/ai ambient now" through the real scheduler: returns the id of the sync it sent.
  function SEND_SYNC()
    ns.AmbientSync:Command("now")
    for i = 1, 1800 do
      if i % 60 == 1 then ns.AmbientSync:Tick() end
      if ns.RuneHalo.playing and ns.AmbientSync.inflight then return ns.AmbientSync.inflight.id end
      STEP()
    end
    error("the sync never went out")
  end
  -- Queues one Downlink frame and runs frames until the addon starts drawing (a resend) or maxSec passes:
  -- a cast must be captured from its first Beat, so nothing may be stepped past that point.
  function DELIVER_UNTIL_PLAY(frameType, json, maxSec)
    QUEUE_FRAME(frameType, json)
    for _ = 1, math.ceil(maxSec * 60) do
      STEP()
      if #SLOT_QUEUE == 0 and ns.RuneHalo.playing then return true end
    end
    return false
  end
  function FIELD_NOTES()
    local list = {}
    ns.Chats:EachEntry(function(e, c) if c.fieldNotes then list[#list + 1] = e.id end end)
    return table.concat(list, ",")
  end
`;

function setup(t, askFn) {
  const asks = [];
  const c = rig(t, {
    askFn: async (cfg, sys, msgs, req, opts) => {
      asks.push(structuredClone({ ...req }));
      if (askFn) return askFn(req, opts);
      return { text: `answer ${req.id}`, model: 'test' };
    },
  });
  const a = addon(DRIVER);
  a.run('SPY(); RESULT = "ok"');
  // Hands the addon every Downlink frame it has not seen yet, in slot order.
  let delivered = 0;
  // `untilPlay`: stop stepping the game as soon as a frame makes the addon start drawing something
  // (a resent ask), so the cast can be captured from its first Beat.
  const deliver = (settleSec = 1, { untilPlay = false } = {}) => {
    const all = c.downlinkFrames();
    const fresh = all.slice(delivered);
    delivered = all.length;
    for (const f of fresh) {
      if (untilPlay) {
        a.s.setString('CTL', JSON.stringify(f.payload));
        a.run(`RESULT = tostring(DELIVER_UNTIL_PLAY(${f.type}, CTL, 3))`);
      } else {
        a.deliverFrame(f.type, f.payload, settleSec);
      }
    }
    return fresh.map((f) => f.payload);
  };
  // Plays the cast on screen to the companion, then hands back what the companion answered.
  const send = async (opts) => {
    for (const h of a.capture()) c.feed(h.img);
    await c.settle();
    return deliver(1, opts);
  };
  const reqs = () => {
    const raw = a.run('RESULT = table.concat(REQS, "\\n")');
    return raw === '' ? [] : raw.split('\n').map((line) => {
      const [id, sync, gone, sent, resyncRetry, op, same, question, kind] = line.split('|');
      return { id, sync, gone: gone ? gone.split(',') : [], sent: sent ? sent.split(',') : [], resyncRetry: resyncRetry === 'true', op, sameSent: same !== 'nil', question, kind };
    });
  };
  const results = () => {
    const raw = a.run('RESULT = table.concat(RESULTS, "\\n")');
    return raw === '' ? [] : raw.split('\n');
  };
  const lua = (code) => a.run(code);
  return { a, c, asks, deliver, send, reqs, results, lua };
}

const entryOf = (x, id) => x.lua(`local e = ns.Chats:FindEntry(${JSON.stringify(id)}); RESULT = e and (e.status .. "/" .. tostring(e.errCode) .. "/" .. tostring(e.answer)) or "gone"`);
const manual = async (x, question) => {
  const id = x.a.ask(question);
  const frames = await x.send();
  return { id, frames };
};

// -------------------------------------------------------------------- 1. cold, then warm

test('a cold ask then a warm one: the second carries sync and fewer sections, the companion matches it, and the AI sees the full context', async (t) => {
  const x = setup(t);
  const first = await manual(x, 'Where do I find Defias Pirates?');
  assert.deepEqual(x.c.controls('resync_retry'), []);
  assert.equal(x.asks.length, 1);
  assert.equal(entryOf(x, first.id).split('/')[0], 'done');
  const beats1 = Number(x.a.last().beats);

  const second = await manual(x, 'And where is the Stockade?');
  const [r1, r2] = x.reqs();
  assert.equal(r1.sync, '00000001', 'cold: nothing skipped, the empty token');
  assert.deepEqual(r1.gone, []);
  assert.equal(r1.sameSent, false, 'same is no longer on the wire');
  assert.ok(r1.sent.length >= 3, `a cold turn sends sections with hashes (${r1.sent})`);

  assert.notEqual(r2.sync, '00000001', 'warm: the token covers what was skipped');
  assert.match(r2.sync, /^[0-9a-f]{8}$/);
  assert.ok(r2.sent.length < r1.sent.length, `fewer sections sent: ${r2.sent.length} < ${r1.sent.length}`);
  assert.ok(Number(x.a.last().beats) < beats1, 'and fewer Beats');
  assert.deepEqual(x.c.controls('resync_retry'), [], 'the companion\'s token matched');
  assert.deepEqual(x.c.controls('resync'), []);
  assert.equal(x.asks.length, 2);

  // The AI got the same full picture both times: the skipped sections came from the cache.
  const [q1, q2] = x.asks;
  for (const name of r1.sent) assert.deepEqual(q2.context[name], q1.context[name], `${name} filled from the cache`);
  assert.ok(r2.sent.every((n) => n in q2.context));
  const skipped = r1.sent.filter((n) => !r2.sent.includes(n));
  assert.ok(skipped.length > 0);
  assert.equal(contextSyncToken(Object.fromEntries(skipped.map((n) => [n, q2.same[n]]))), r2.sync, 'the token is over exactly the skipped hashes');
  assert.equal(entryOf(x, second.id).split('/')[0], 'done');
});

// -------------------------------------------------------------------- 2. the companion lost its cache

test('a wiped companion cache: resync_retry, one resend with the same id, full context and resyncRetry, and the ask is answered quietly', async (t) => {
  const x = setup(t);
  await manual(x, 'Where do I find Defias Pirates?');
  x.c.restart({ wipeCache: true });

  const id = x.a.ask('And where is the Stockade?');
  const askedBefore = x.asks.length;
  const toAddon = await x.send({ untilPlay: true }); // the companion cannot match the token: no ack, no turn
  assert.deepEqual(toAddon.filter((p) => p.kind === 'ack'), [], 'a mismatched ask is not acked');
  assert.equal(x.asks.length, askedBefore, 'and no AI call is made for it');
  const retry = x.c.controls('resync_retry');
  assert.equal(retry.length, 1);
  assert.equal(retry[0].id, id);

  // The addon already resent it, transparently: same entry, same id.
  assert.equal(x.a.waitPlay(5), true, 'the resend is being drawn');
  assert.equal(entryOf(x, id).split('/')[0], 'pending', 'no error in the chat while it is resent');
  await x.send();

  const sent = x.reqs().filter((r) => r.id === id);
  assert.equal(sent.length, 2, 'sent once, resent once');
  assert.equal(sent[0].resyncRetry, false);
  assert.equal(sent[1].resyncRetry, true);
  assert.equal(sent[1].sync, '00000001');
  assert.deepEqual(sent[1].gone, []);
  assert.ok(sent[1].sent.length > sent[0].sent.length, 'the resend carries every section');
  assert.equal(x.c.controls('resync_retry').length, 1, 'only one resync_retry for the id');
  assert.equal(x.asks.length, askedBefore + 1);
  const turn = x.asks.at(-1);
  assert.equal(turn.id, id);
  for (const name of sent[1].sent) assert.ok(name in turn.context, `${name} reached the AI`);
  const entry = entryOf(x, id).split('/');
  assert.deepEqual([entry[0], entry[1]], ['done', 'nil'], 'answered, with no error code');
  assert.equal(x.a.state().busy, 'false');
});

// -------------------------------------------------------------------- 3. a tip

test('a tip: empty question and structured proactive on the wire, the AI gets the synthesized English question, and the REPLY commits seen', async (t) => {
  const x = setup(t);
  await manual(x, 'Where do I find Defias Pirates?'); // warm, so the tip rides a sync token
  x.lua('FIRST_TIP = SEND_TIP("level:12", 12); RESULT = FIRST_TIP');
  const tipId = x.lua('RESULT = FIRST_TIP');
  assert.equal(x.lua('RESULT = tostring(ns.Uplink:ActiveBurst().background)'), 'true', 'a tip goes as a background cast');
  assert.equal(x.lua('RESULT = tostring(ns.Proactive:Store().seen["level:12"])'), 'nil');
  await x.send();

  const wire = x.reqs().find((r) => r.id === tipId);
  assert.equal(wire.question, '', 'no prose on the wire');
  assert.equal(wire.kind, 'level');
  assert.notEqual(wire.sync, '00000001');

  const turn = x.asks.at(-1);
  assert.equal(turn.id, tipId);
  assert.equal(turn.proactive.kind, 'level');
  assert.equal(turn.proactive.key, 'level:12');
  assert.equal(turn.proactive.level, 12);
  assert.equal(turn.question, proactiveQuestion(turn.proactive));
  assert.match(turn.question, /level 12/);
  assert.ok(turn.context.character, 'with the full context');

  assert.equal(x.lua('RESULT = tostring(ns.Proactive:Store().seen["level:12"])'), 'true', 'the ack/REPLY committed it');
  assert.ok(x.results().includes(`tip:${tipId}:level:12:acked`));
  assert.equal(x.results().filter((r) => r.startsWith(`tip:${tipId}:`)).length, 1, 'once');
  assert.equal(x.lua('RESULT = tostring(next(ns.Proactive.inflight))'), 'nil');
  assert.equal(x.lua('RESULT = #ns.Proactive.queue'), '0');
  assert.equal(x.lua('RESULT = FIELD_NOTES()'), tipId, 'the answer is in Field Notes');
  assert.equal(entryOf(x, tipId).split('/')[0], 'done');
});

// -------------------------------------------------------------------- 4. a tip, the cache wiped

test('a tip against a wiped cache is skipped silently, requeued without burning its retry, and the next attempt succeeds', async (t) => {
  const x = setup(t);
  await manual(x, 'Where do I find Defias Pirates?');
  x.c.restart({ wipeCache: true });
  const asked = x.asks.length;

  const first = x.lua('RESULT = SEND_TIP("level:12", 12)');
  await x.send();
  const skip = x.c.controls('resync').filter((p) => p.id === first);
  assert.equal(skip.length, 1);
  assert.equal(skip[0].skipped, true);
  assert.equal(x.asks.length, asked, 'no AI call: a tip must never answer from an empty context');
  assert.ok(x.results().includes(`tip:${first}:level:12:skipped`));
  assert.equal(x.lua('RESULT = FIELD_NOTES()'), '', 'the entry left Field Notes silently');
  assert.equal(x.lua('RESULT = tostring(ns.Proactive:Store().seen["level:12"])'), 'nil');
  assert.equal(x.lua('RESULT = tostring(ns.Proactive.queue[1] and ns.Proactive.queue[1].failures)'), 'nil', 'the retry was not burnt');
  assert.equal(x.lua('RESULT = #ns.Proactive.queue'), '1', 'requeued');
  assert.equal(x.lua('RESULT = tostring(ns.Core:CharData().acked)'), 'nil', 'and the resync cleared acked');

  x.a.run_for(6); // the 5 s skip delay
  const second = x.lua('RESULT = ""; for i = 1, 1200 do if i % 60 == 1 then ns.Proactive:Tick() end if ns.RuneHalo.playing and next(ns.Proactive.inflight) then RESULT = next(ns.Proactive.inflight) break end STEP() end');
  assert.ok(second && second !== first, 'a new attempt, with a new id');
  await x.send();
  const retry = x.reqs().find((r) => r.id === second);
  assert.equal(retry.sync, '00000001', 'full context this time');
  assert.equal(x.asks.length, asked + 1);
  assert.equal(x.asks.at(-1).proactive.key, 'level:12');
  assert.equal(x.lua('RESULT = tostring(ns.Proactive:Store().seen["level:12"])'), 'true');
  assert.equal(x.lua('RESULT = FIELD_NOTES()'), second);
  assert.ok(x.results().includes(`tip:${second}:level:12:acked`));
});

// -------------------------------------------------------------------- 5. Ambient Sync

test('op:"sync": no AI call, one Downlink Slot, the ack advances acked and AmbientSync hears "acked"', async (t) => {
  const x = setup(t);
  assert.equal(x.lua('RESULT = tostring(next(ns.Core:CharData().acked or {}))'), 'nil', 'a cold character: nothing acked');
  const slotsBefore = x.c.downlinkFrames().length;
  const id = x.lua('RESULT = SEND_SYNC()');
  assert.equal(x.lua('RESULT = tostring(ns.Uplink:ActiveBurst().background)'), 'true');
  assert.equal(x.lua('RESULT = FIELD_NOTES() .. "|" .. #ns.Chats:Current().messages'), '|0', 'a sync leaves no chat entry');
  const toAddon = await x.send();

  const wire = x.reqs().find((r) => r.id === id);
  assert.equal(wire.op, 'sync');
  assert.equal(wire.question, 'nil', 'a sync has no question');
  assert.equal(x.asks.length, 0, 'zero AI calls');
  const frames = x.c.downlinkFrames().slice(slotsBefore);
  assert.equal(frames.length, 1, 'exactly one Downlink Slot');
  assert.deepEqual(toAddon.map((p) => ({ kind: p.kind, id: p.id, op: p.op })), [{ kind: 'ack', id, op: 'sync' }]);
  assert.deepEqual(x.c.controls('ack').filter((p) => p.id === id).map((p) => p.op), ['sync']);

  assert.deepEqual(x.results(), [`sync:${id}:acked`]);
  const acked = x.lua('local k = {}; for name in pairs(ns.Core:CharData().acked or {}) do k[#k + 1] = name end table.sort(k); RESULT = table.concat(k, ",")');
  assert.deepEqual(acked.split(',').sort(), wire.sent.slice().sort(), 'acked is what the sync sent');
  assert.equal(x.lua('RESULT = tostring(ns.AmbientSync.inflight) .. "/" .. tostring(ns.Core:HasPending())'), 'nil/false');
  assert.equal(x.a.state().busy, 'false');
  assert.equal(x.lua('RESULT = FIELD_NOTES() .. "|" .. #ns.Chats:Current().messages'), '|0', 'still no chat entry, no bubble');

  // The companion kept it: an ask now skips those sections and the token matches.
  const next = await manual(x, 'Where is the Stockade?');
  const warm = x.reqs().find((r) => r.id === next.id);
  assert.ok(warm.sent.length < wire.sent.length);
  assert.deepEqual(x.c.controls('resync_retry'), []);
  assert.equal(x.asks.length, 1);
  for (const name of wire.sent) assert.ok(name in x.asks[0].context, `${name} came from what the sync stored`);
});

// -------------------------------------------------------------------- 6. a manual ask preempts a tip

test('a manual ask while a tip turn is in flight: the tip is answered skipped and vanishes silently, the manual ask is answered', async (t) => {
  let release;
  const held = new Promise((r) => { release = r; });
  const x = setup(t, async (req, opts) => {
    if (req.proactive) {
      // The provider holds the tip until it is aborted (as the real ones do).
      await new Promise((resolve, reject) => {
        const stop = () => reject(Object.assign(new Error('Cancelled'), { code: 'ACP_CANCELLED' }));
        if (opts?.signal?.aborted) stop();
        opts?.signal?.addEventListener('abort', stop, { once: true });
        held.then(resolve);
      });
      return { text: 'late tip answer', model: 'test' };
    }
    return { text: `answer ${req.id}`, model: 'test' };
  });
  t.after(() => release());

  const tip = x.lua('RESULT = SEND_TIP("level:12", 12)');
  await x.send(); // the companion acked the tip and its turn is running (held)
  assert.deepEqual(x.asks.map((q) => q.id), [tip]);
  assert.equal(x.lua('RESULT = tostring(ns.Proactive:Store().seen["level:12"])'), 'true', 'the ack committed it');
  assert.equal(x.lua('RESULT = FIELD_NOTES()'), tip, 'its entry waits for the answer');
  assert.equal(x.lua('RESULT = tostring(ns.Core:HasPending())'), 'true');

  const m = x.a.ask('Where do I buy arrows?'); // a manual ask is never blocked by the pending tip
  const toAddon = await x.send();
  await x.c.settle();
  toAddon.push(...x.deliver());
  const replies = x.c.downlinkFrames().filter((f) => f.type === 1).map((f) => f.payload);
  const forTip = replies.filter((p) => p.id === tip);
  assert.deepEqual(forTip.map(({ ok, text, skipped }) => ({ ok, text, skipped })), [{ ok: false, text: '', skipped: true }], 'the tip is skipped, never answered');
  assert.equal(x.lua('RESULT = FIELD_NOTES()'), '', 'its Field Notes entry was removed without a trace');
  const answer = replies.find((p) => p.id === m);
  assert.equal(answer?.ok, true, 'the manual ask was answered');
  assert.equal(entryOf(x, m).split('/')[0], 'done');
  assert.equal(x.lua('RESULT = tostring(ns.Proactive:Store().seen["level:12"])'), 'true', 'seen stays committed: the tip is not retried');
  assert.equal(x.lua('RESULT = #ns.Proactive.queue'), '0');
  assert.equal(x.results().filter((r) => r.startsWith(`tip:${tip}:`)).length, 1, 'one result for the tip: its ack');
  assert.equal(x.lua('RESULT = tostring(ns.Core:HasPending())'), 'false');
});

// -------------------------------------------------------------------- 7. a background burst cut short on purpose (#96)

// The player gets into a fight, or out of it. Combat makes the addon stop drawing a background cast partway.
const COMBAT = 'InCombatLockdown = function() return true end; ns.Proactive:OnEvent("PLAYER_REGEN_DISABLED"); RESULT = "ok"';
const PEACE = 'InCombatLockdown = function() return false end; RESULT = "ok"';
const problems = (x) => x.c.events.filter((e) => e.type === 'problem');

// Shows the companion the first two Beats of the background cast on screen, starts a fight, and lets
// both retransmit rounds expire with the addon hearing every one of them. Returns the cast's figures.
async function cutShort(x) {
  const { burstId, beats } = x.a.last();
  assert.ok(Number(beats) > 2, `needs a burst with Beats left to lose, got ${beats}`);
  const drawn = x.a.capture(1);
  assert.deepEqual(drawn.map((h) => h.j), [0, 1]);
  x.lua(COMBAT);
  assert.equal(x.a.state().playing, 'false', 'combat took the runes off the screen');
  for (const h of drawn) x.c.feed(h.img);
  for (let i = 0; i < 6; i++) {
    x.c.advance(5000);
    x.deliver();
    assert.equal(x.a.state().playing, 'false', 'nothing is drawn again during the fight');
  }
  assert.deepEqual(x.c.controls('retransmit').map((p) => p.round), [1, 2]);
  assert.deepEqual(x.c.controls('failed').map((p) => p.burstId), [Number(burstId)], 'the addon is still told');
  return { burstId, beats };
}

test('combat cuts an Ambient Sync short: no problem is reported, and a later sync goes through', async (t) => {
  const x = setup(t);
  const id = x.lua('RESULT = SEND_SYNC()');
  const { burstId, beats } = await cutShort(x);

  assert.deepEqual(problems(x), [], 'nobody asked anything, so no question was lost');
  assert.deepEqual(x.results(), [`sync:${id}:aborted`]);
  assert.ok(x.c.logs.includes(`Background burst ${burstId} stopped after 2 of ${beats} Beats.`), x.c.logs.join('\n'));
  assert.deepEqual(x.c.logs.filter((m) => /unreadable/i.test(m)), [], 'the log does not blame the runes');

  x.lua(PEACE);
  x.a.run_for(61); // an aborted sync waits a minute
  const later = x.lua('RESULT = SEND_SYNC()');
  await x.send();
  assert.deepEqual(x.results(), [`sync:${id}:aborted`, `sync:${later}:acked`]);
  assert.deepEqual(problems(x), []);
});

test('combat cuts a tip short: no problem is reported, and the tip stays queued', async (t) => {
  const x = setup(t);
  const id = x.lua('RESULT = SEND_TIP("level:12", 12)');
  await cutShort(x);
  assert.deepEqual(problems(x), []);
  assert.deepEqual(x.results(), [`tip:${id}:level:12:aborted`]);
  assert.equal(x.lua('RESULT = #ns.Proactive.queue'), '1');
  assert.equal(x.lua('RESULT = FIELD_NOTES()'), '');
});

test('an Ambient Sync that really loses a Beat gets it back through retransmit', async (t) => {
  const x = setup(t);
  const id = x.lua('RESULT = SEND_SYNC()');
  const burstId = Number(x.a.last().burstId);
  for (const h of x.a.capture()) if (h.j !== 1) x.c.feed(h.img);
  assert.deepEqual(x.c.controls('retransmit'), [{ kind: 'retransmit', burstId, round: 1, missing: [1] }]);
  x.deliver(1, { untilPlay: true });
  const again = x.a.capture();
  assert.deepEqual(again.map((h) => h.j), [1], 'only the lost Beat is drawn again');
  for (const h of again) x.c.feed(h.img);
  await x.c.settle();
  x.deliver();
  assert.deepEqual(x.results(), [`sync:${id}:acked`]);
  assert.deepEqual(x.c.controls('failed'), []);
  assert.deepEqual(problems(x), []);
});
