// Per-chat Effort storage, resolution, dispatch, and Chat Restore (#114):
//   - Seam 1: addon Chats:ResolveEffort / Chats:SetEffort / Chats:EffortPick with Live:Effort()
//   - Seam 2: addon Core:Ask, voice fallback resend, CONTROL(resync_retry), and Field Notes tips vs typed questions
//   - Seam 3: companion transcripts.js + dispatcher.js + packRestoreFrames
//   - Seam 4: end-to-end Chat Restore round-trip (dispatcher -> CONTROL(restore) -> addon Chats:ImportRestored)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTranscriptStore, packRestoreFrames } from '../src/context/transcripts.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { FRAME_TYPE, encodeFrames } from '../src/downlink/frame.js';
import { run } from './context-sync-harness.js';

const tmp = (prefix = 'faic-chat-effort-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeMockDownlink() {
  const controls = [];
  const replies = [];
  const processed = new Set();
  return {
    controls,
    replies,
    syncCursor() {},
    getBudgetTier: () => 'full',
    isProcessed: (id) => processed.has(id),
    markProcessed: (id) => processed.add(id),
    sendControl(ctrl) {
      encodeFrames(FRAME_TYPE.CONTROL, { ts: 1700000000, gen: 1, ...ctrl }, { messageId: controls.length + 1, gen: 1 });
      controls.push(ctrl);
      return { ok: true, exhausted: false, written: 1, slots: [controls.length] };
    },
    sendReply(payload) {
      replies.push(payload);
      return { ok: true, exhausted: false, written: 1, slots: [1] };
    },
  };
}

const SONNET_SPEC = `{
  model = "sonnet",
  levels = {
    { id = "low", name = "Low" },
    { id = "medium", name = "Medium" },
    { id = "high", name = "High" },
  },
  default = "medium",
}`;

const OPUS_SPEC = `{
  model = "opus",
  levels = {
    { id = "low", name = "Low" },
    { id = "medium", name = "Medium" },
    { id = "high", name = "High" },
    { id = "xhigh", name = "Xhigh" },
    { id = "max", name = "Max" },
  },
  default = "high",
}`;

const UNKNOWN_DEFAULT_SPEC = `{
  model = "mystery",
  levels = {
    { id = "low", name = "Low" },
    { id = "medium", name = "Medium" },
    { id = "high", name = "High" },
  },
}`;

test('Seam 1: chat without a pick follows the model default across model switches, and picking the default clears storage without sending anything', () => {
  const { r, sent } = run(`
    SETUP()
    ns.Live:SetEffort(${SONNET_SPEC})
    local chat = ns.Chats:Current()

    local r1 = ns.Chats:ResolveEffort(chat)
    -- Picking the default stores nothing.
    local okDef = ns.Chats:SetEffort(chat.id, "medium")
    local rawAfterDef = chat.effort

    -- Model changes to Opus (default=high, even though "medium" still exists on Opus):
    -- chat without a pick must follow Opus's default ("high").
    ns.Live:SetEffort(${OPUS_SPEC})
    local r2 = ns.Chats:ResolveEffort(chat)

    -- Picking a non-default ("low") stores it; picking Opus's default ("high") clears it.
    local okLow = ns.Chats:SetEffort(chat.id, "low")
    local rawLow = chat.effort
    local r3 = ns.Chats:ResolveEffort(chat)

    local okClear = ns.Chats:SetEffort(chat.id, "high")
    local rawCleared = chat.effort
    local r4 = ns.Chats:ResolveEffort(chat)

    -- Back to Sonnet after clearing: follows Sonnet's default ("medium") again.
    ns.Live:SetEffort(${SONNET_SPEC})
    local r5 = ns.Chats:ResolveEffort(chat)

    FINISH({
      r1Avail = r1.available, r1Id = r1.id, r1Def = r1.default, r1Idx = r1.index, r1DefIdx = r1.defaultIndex, r1IsDef = r1.isDefault,
      okDef = okDef, rawAfterDef = tostring(rawAfterDef),
      r2Id = r2.id, r2Def = r2.default, r2Idx = r2.index, r2IsDef = r2.isDefault,
      okLow = okLow, rawLow = tostring(rawLow), r3Id = r3.id, r3IsDef = r3.isDefault,
      okClear = okClear, rawCleared = tostring(rawCleared), r4Id = r4.id, r4IsDef = r4.isDefault,
      r5Id = r5.id, r5Def = r5.default, r5IsDef = r5.isDefault,
    })
  `);

  assert.equal(sent.length, 0, 'picking effort levels must not send anything over the Uplink');
  assert.equal(r.r1Avail, 'true');
  assert.equal(r.r1Id, 'medium');
  assert.equal(r.r1Def, 'medium');
  assert.equal(r.r1Idx, '2');
  assert.equal(r.r1DefIdx, '2');
  assert.equal(r.r1IsDef, 'true');
  assert.equal(r.okDef, 'true');
  assert.equal(r.rawAfterDef, 'nil');
  assert.equal(r.r2Id, 'high');
  assert.equal(r.r2Def, 'high');
  assert.equal(r.r2Idx, '3');
  assert.equal(r.r2IsDef, 'true');
  assert.equal(r.okLow, 'true');
  assert.equal(r.rawLow, 'low');
  assert.equal(r.r3Id, 'low');
  assert.equal(r.r3IsDef, 'false');
  assert.equal(r.okClear, 'true');
  assert.equal(r.rawCleared, 'nil');
  assert.equal(r.r4Id, 'high');
  assert.equal(r.r4IsDef, 'true');
  assert.equal(r.r5Id, 'medium');
  assert.equal(r.r5Def, 'medium');
  assert.equal(r.r5IsDef, 'true');
});

test('Seam 1: unsupported pick shows the current default, stays remembered, and returns with a model that offers it', () => {
  const { r, sent } = run(`
    SETUP()
    ns.Live:SetEffort(${OPUS_SPEC})
    local chat = ns.Chats:Current()
    ns.Chats:SetEffort(chat.id, "xhigh")

    -- Switch to Sonnet (lacks xhigh, default=medium): shows default, remembers xhigh.
    ns.Live:SetEffort(${SONNET_SPEC})
    local onSonnet = ns.Chats:ResolveEffort(chat)

    -- Switch to model with unknown default (Automatic) that also lacks xhigh: shows nil (Automatic), remembers xhigh.
    ns.Live:SetEffort(${UNKNOWN_DEFAULT_SPEC})
    local onUnknown = ns.Chats:ResolveEffort(chat)

    -- Switch to model with no effort levels: unavailable, still remembers xhigh.
    ns.Live:SetEffort(nil)
    local onNone = ns.Chats:ResolveEffort(chat)

    -- Switch back to Opus: xhigh returns.
    ns.Live:SetEffort(${OPUS_SPEC})
    local backOnOpus = ns.Chats:ResolveEffort(chat)

    -- Unknown default with a supported pick vs resetting to Automatic (nil / "default").
    ns.Live:SetEffort(${UNKNOWN_DEFAULT_SPEC})
    local chat2 = ns.Chats:New()
    -- Reuse guard: give chat1 a message so New() creates chat2.
    ns.Chats:AddMessage(chat, { id = "m0", question = "hi", status = "done", t = 1 })
    chat2 = ns.Chats:New()
    local autoInit = ns.Chats:ResolveEffort(chat2)
    ns.Chats:SetEffort(chat2.id, "HIGH")
    local autoPicked = ns.Chats:ResolveEffort(chat2)
    local aPickRaw = chat2.effort
    local badPickOk = ns.Chats:SetEffort(chat2.id, "ultra")
    local rawAfterBad = chat2.effort
    ns.Chats:SetEffort(chat2.id, nil)
    local autoReset = ns.Chats:ResolveEffort(chat2)
    local aResetRaw = chat2.effort

    -- Pick equal to a later model's default stays stored if untouched, shows as default, and works again on return.
    ns.Live:SetEffort(${SONNET_SPEC})
    ns.Chats:SetEffort(chat2.id, "high")
    ns.Live:SetEffort(${OPUS_SPEC})
    local sameAsNewDef = ns.Chats:ResolveEffort(chat2)
    local rawSameAsNewDef = chat2.effort

    -- Corrupt / "default" SavedVariables values are treated as unset.
    chat2.effort = "  default  "
    local corruptPick = ns.Chats:EffortPick(chat2)

    FINISH({
      sId = onSonnet.id, sDef = onSonnet.default, sPicked = onSonnet.picked, sIsDef = onSonnet.isDefault,
      uId = tostring(onUnknown.id), uDef = tostring(onUnknown.default), uPicked = onUnknown.picked, uIsDef = onUnknown.isDefault,
      nAvail = onNone.available, nId = tostring(onNone.id), nPicked = onNone.picked,
      bId = backOnOpus.id, bIdx = backOnOpus.index, bIsDef = backOnOpus.isDefault,
      aInitId = tostring(autoInit.id), aInitDef = tostring(autoInit.default), aInitIsDef = autoInit.isDefault,
      aPickId = autoPicked.id, aPickRaw = tostring(aPickRaw), aPickIsDef = autoPicked.isDefault,
      badPickOk = badPickOk, rawAfterBad = tostring(rawAfterBad),
      aResetId = tostring(autoReset.id), aResetRaw = tostring(aResetRaw), aResetIsDef = autoReset.isDefault,
      sameId = sameAsNewDef.id, sameIsDef = sameAsNewDef.isDefault, rawSameAsNewDef = tostring(rawSameAsNewDef),
      corruptPick = tostring(corruptPick),
    })
  `);

  assert.equal(sent.length, 0);
  assert.equal(r.sId, 'medium');
  assert.equal(r.sDef, 'medium');
  assert.equal(r.sPicked, 'xhigh');
  assert.equal(r.sIsDef, 'true');
  assert.equal(r.uId, 'nil');
  assert.equal(r.uDef, 'nil');
  assert.equal(r.uPicked, 'xhigh');
  assert.equal(r.uIsDef, 'true');
  assert.equal(r.nAvail, 'false');
  assert.equal(r.nId, 'nil');
  assert.equal(r.nPicked, 'xhigh');
  assert.equal(r.bId, 'xhigh');
  assert.equal(r.bIdx, '4');
  assert.equal(r.bIsDef, 'false');
  assert.equal(r.aInitId, 'nil');
  assert.equal(r.aInitDef, 'nil');
  assert.equal(r.aInitIsDef, 'true');
  assert.equal(r.aPickId, 'high');
  assert.equal(r.aPickRaw, 'high');
  assert.equal(r.aPickIsDef, 'false');
  assert.equal(r.badPickOk, 'false');
  assert.equal(r.rawAfterBad, 'high');
  assert.equal(r.aResetId, 'nil');
  assert.equal(r.aResetRaw, 'nil');
  assert.equal(r.aResetIsDef, 'true');
  assert.equal(r.sameId, 'high');
  assert.equal(r.sameIsDef, 'true');
  assert.equal(r.rawSameAsNewDef, 'high');
  assert.equal(r.corruptPick, 'nil');
});

test('Seam 2: Core:Ask sends req.chat.effort for picks, omits at default, and omits on Field Notes tips while sending on typed Field Notes questions', () => {
  const { r, sent } = run(`
    SETUP()
    ns.Live:SetEffort(${SONNET_SPEC})
    local chat = ns.Chats:Current()

    -- 1. Chat at default: req.chat.effort is omitted.
    local id1 = ns.Core:Ask("Question at default")
    PUMP()
    ns.Core:ApplyReply({ id = id1, ok = true, text = "Answer 1" })

    -- 2. Pick "high" on the chat: next question sends req.chat.effort = "high".
    ns.Chats:SetEffort(chat.id, "high")
    local id2 = ns.Core:Ask("Question at high")
    PUMP()
    local entry2 = ns.Core:FindEntry(id2)
    local entryEffortBeforeReply = entry2 and entry2.effort
    ns.Core:ApplyReply({ id = id2, ok = true, text = "Answer 2" })
    local entryEffortAfterReply = entry2 and entry2.effort

    -- 3. Field Notes chat with a picked effort:
    --    proactive tip must NOT send req.chat.effort; typed question in Field Notes MUST send it.
    local fn = ns.Chats:FieldNotes(nil, true)
    ns.Chats:SetEffort(fn.id, "low")
    local tipId = TIP("level:12")
    PUMP()
    ns.Core:ApplyReply({ id = tipId, ok = true, text = "Tip answer" })

    local fnQ = ns.Core:Ask("Follow-up typed in Field Notes", nil, fn.id)
    PUMP()
    ns.Core:ApplyReply({ id = fnQ, ok = true, text = "Follow-up answer" })

    FINISH({
      eBefore = tostring(entryEffortBeforeReply),
      eAfter = tostring(entryEffortAfterReply),
      fnPicked = tostring(fn.effort),
    })
  `);

  assert.equal(sent.length, 4);
  assert.equal('effort' in sent[0].req.chat, false, 'default chat must omit req.chat.effort');
  assert.equal(sent[1].req.chat.effort, 'high', 'picked chat must send req.chat.effort');
  assert.equal('effort' in sent[2].req.chat, false, 'proactive Field Notes tip must omit req.chat.effort');
  assert.equal(sent[3].req.chat.effort, 'low', 'typed question in Field Notes must send req.chat.effort');
  assert.equal(r.eBefore, 'high');
  assert.equal(r.eAfter, 'nil', 'ApplyRetention clears transient entry.effort once finished');
  assert.equal(r.fnPicked, 'low');
});

test('Seam 2: picking a level while a question is running changes only the next question; voice fallback and resync_retry resends keep the original level', () => {
  const { sent } = run(`
    SETUP({ voice = true })
    ns.Live:SetEffort(${SONNET_SPEC})
    local chat = ns.Chats:Current()

    -- Case A: Ask at "high" over voice, then clear to default mid-flight.
    -- Voice timeout fallback must resend with "high", NOT default.
    ns.Chats:SetEffort(chat.id, "high")
    local idA = ns.Core:Ask("Question A via voice")
    PUMP()
    -- Player resets chat to default while Question A is still pending.
    ns.Chats:SetEffort(chat.id, "medium")
    ADVANCE(10)
    ns.Core:HasPending()
    ADVANCE(0.1)
    PUMP()
    ns.Core:ApplyReply({ id = idA, ok = true, text = "Answer A" })

    -- Next question uses the new level (default -> omitted).
    local idB = ns.Core:Ask("Question B at default")
    PUMP()
    -- While Question B is pending (at default), player picks "low" AND companion asks resync_retry.
    ns.Chats:SetEffort(chat.id, "low")
    ns.Core:ApplyControl({ kind = "resync_retry", id = idB, resync = EPOCH })
    PUMP()
    ns.Core:ApplyReply({ id = idB, ok = true, text = "Answer B" })

    -- Next question after B uses "low".
    local idC = ns.Core:Ask("Question C at low")
    PUMP()
    -- While Question C is pending (at "low"), player picks "high" AND companion asks resync_retry.
    ns.Chats:SetEffort(chat.id, "high")
    ns.Core:ApplyControl({ kind = "resync_retry", id = idC, resync = EPOCH })
    PUMP()
    ns.Core:ApplyReply({ id = idC, ok = true, text = "Answer C" })

    -- Final question uses "high".
    local idD = ns.Core:Ask("Question D at high")
    PUMP()
    ns.Core:ApplyReply({ id = idD, ok = true, text = "Answer D" })

    FINISH({})
  `);

  // Expected sends:
  // 0: A (voice, high)
  // 1: A resend (halo, high)
  // 2: B (voice, omitted)
  // 3: B resync_retry (voice, omitted)
  // 4: C (voice, low)
  // 5: C resync_retry (voice, low)
  // 6: D (voice, high)
  assert.equal(sent.length, 7);
  assert.equal(sent[0].via, 'voice');
  assert.equal(sent[0].req.chat.effort, 'high');
  assert.equal(sent[1].via, 'halo');
  assert.equal(sent[1].id, sent[0].id);
  assert.equal(sent[1].req.chat.effort, 'high', 'voice timeout resend keeps original non-default effort');

  assert.equal('effort' in sent[2].req.chat, false, 'next question after clearing uses default');
  assert.equal(sent[3].id, sent[2].id);
  assert.equal('effort' in sent[3].req.chat, false, 'resync_retry of default question stays default even after mid-flight pick');

  assert.equal(sent[4].req.chat.effort, 'low');
  assert.equal(sent[5].id, sent[4].id);
  assert.equal(sent[5].req.chat.effort, 'low', 'resync_retry of non-default question keeps original effort even after mid-flight change');

  assert.equal(sent[6].req.chat.effort, 'high');
});

test('Seam 3: dispatcher and transcript store record each chat last-question effort, clear it on default, and preserve it across proactive Field Notes tips', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcripts.json');
  const transcripts = createTranscriptStore({ file, now: () => 1700000100 });
  const downlink = makeMockDownlink();
  const dispatcher = createTurnDispatcher({
    cfg: { provider: 'claude-code', preset: 'claude-code', model: 'sonnet', timeoutMs: 5000 },
    downlink,
    system: 'test system',
    contextCache: {},
    transcripts,
    usageLedger: null,
    askFn: async () => ({ text: 'Answer text.', model: 'sonnet' }),
  });
  t.after(() => dispatcher.stop());

  const baseCtx = { character: { name: 'Sharp', class: 'Mage', level: 60 } };

  // Chat 1: asked at "xhigh" -> stored as "xhigh".
  await dispatcher.submit({
    id: 'q1',
    charKey: 'Sharp-Forever',
    assistant: 'fizzi',
    question: 'Hard question',
    chat: { id: 'c-xhigh', title: 'Hard question', effort: 'xhigh' },
    context: baseCtx,
  });

  // Chat 2: first asked at "high", then asked at default (no effort) -> effort must be cleared!
  await dispatcher.submit({
    id: 'q2a',
    charKey: 'Sharp-Forever',
    assistant: 'fizzi',
    question: 'First at high',
    chat: { id: 'c-default', title: 'Reset chat', effort: 'high' },
    context: baseCtx,
  });
  await dispatcher.submit({
    id: 'q2b',
    charKey: 'Sharp-Forever',
    assistant: 'fizzi',
    question: 'Second at default',
    chat: { id: 'c-default', title: 'Reset chat' },
    context: baseCtx,
  });

  // Field Notes: typed question at "low", followed by a proactive tip -> "low" must survive the tip!
  await dispatcher.submit({
    id: 'fn-q1',
    charKey: 'Sharp-Forever',
    assistant: 'fizzi',
    question: 'Follow-up in Field Notes',
    chat: { id: 'fn:Sharp-Forever', title: 'Field Notes', effort: 'low' },
    context: baseCtx,
  });
  await dispatcher.submit({
    id: 'fn-tip1',
    charKey: 'Sharp-Forever',
    assistant: 'fizzi',
    question: '',
    proactive: { kind: 'level', key: 'level:60', level: 60 },
    chat: { id: 'fn:Sharp-Forever', title: 'Field Notes' },
    context: baseCtx,
  });

  // Reload from disk to verify persistence and normalization.
  const reloaded = createTranscriptStore({ file });
  const bundle = reloaded.getRestoreBundle('Sharp-Forever', null);
  const byId = Object.fromEntries(bundle.chats.map((c) => [c.id, c]));

  assert.equal(byId['c-xhigh'].effort, 'xhigh');
  assert.equal('effort' in byId['c-default'], false, 'chat whose last question was at default has no stored effort');
  assert.equal(byId['fn:Sharp-Forever'].effort, 'low', 'proactive Field Notes tip must not clear Field Notes typed-question effort');

  // packRestoreFrames preserves effort on packed frames.
  const frames = packRestoreFrames(bundle, { dbToken: 'db-wipe-1' });
  const packedById = Object.fromEntries(frames.flatMap((f) => f.chats).map((c) => [c.id, c]));
  assert.equal(packedById['c-xhigh'].effort, 'xhigh');
  assert.equal('effort' in packedById['c-default'], false);
  assert.equal(packedById['fn:Sharp-Forever'].effort, 'low');
});

test('Seam 4: after a SavedVariables wipe, Chat Restore brings back each chat last-question effort and omits it for default chats', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcripts.json');
  const transcripts = createTranscriptStore({ file, now: () => 1700000200 });
  const downlink = makeMockDownlink();
  const dispatcher = createTurnDispatcher({
    cfg: { provider: 'claude-code', preset: 'claude-code', model: 'sonnet', timeoutMs: 5000 },
    downlink,
    system: 'test system',
    contextCache: {},
    transcripts,
    usageLedger: null,
    askFn: async () => ({ text: 'Restored answer.', model: 'sonnet' }),
  });
  t.after(() => dispatcher.stop());

  const baseCtx = { character: { name: 'Sharp', class: 'Mage', level: 60 } };
  await dispatcher.submit({
    id: 'r-q1',
    charKey: 'Sharp-Forever',
    assistant: 'fizzi',
    question: 'Deep question',
    chat: { id: 'c-deep', title: 'Deep chat', effort: 'xhigh' },
    context: baseCtx,
  });
  await dispatcher.submit({
    id: 'r-q2',
    charKey: 'Sharp-Forever',
    assistant: 'fizzi',
    question: 'Normal question',
    chat: { id: 'c-norm', title: 'Normal chat' },
    context: baseCtx,
  });
  await dispatcher.submit({
    id: 'r-fn1',
    charKey: 'Sharp-Forever',
    assistant: 'fizzi',
    question: 'Typed in Field Notes',
    chat: { id: 'fn:Sharp-Forever', title: 'Field Notes', effort: 'low' },
    context: baseCtx,
  });

  // Simulate post-wipe restore request from addon (hello with restore="send").
  await dispatcher.submit({
    id: 'hello-send-1',
    op: 'hello',
    restore: 'send',
    charKey: 'Sharp-Forever',
    dbToken: 'db-fresh-wipe',
  });
  const restoreFrames = downlink.controls.filter((c) => c.kind === 'restore');
  assert.ok(restoreFrames.length >= 1, 'companion emitted CONTROL(restore) frames');

  // Feed the exact CONTROL(restore) frames into a fresh wiped addon.
  const framesJson = JSON.stringify(restoreFrames);
  const { r, sent } = run(`
    SETUP()
    ns.db.dbToken = "db-fresh-wipe"
    -- Pre-existing Field Notes chat created before restore (e.g. a tip arrived first) with no effort pick.
    local fnPre = ns.Chats:FieldNotes(nil, true)
    ns.Chats:AddMessage(fnPre, { id = "pre-tip", question = "", answer = "Tip", status = "done", t = 1700000300, proactive = { kind = "zone" } })

    -- Open and accept restore session (matching ADR-0020 offered Chat Restore).
    ns.Core:CharData().restore = "open"
    ns.Core:AcceptRestore()
    -- Cancel the hello that AcceptRestore started so we can test ApplyControl directly.
    ns.Core:CancelHello()

    local frames = ns.Json.Decode(${JSON.stringify(framesJson)})
    for _, frame in ipairs(frames) do
      ns.Core:ApplyControl(frame)
    end

    local cDeep = ns.Chats:Get("c-deep")
    local cNorm = ns.Chats:Get("c-norm")
    local cFn = ns.Chats:Get("fn:Sharp-Forever")

    -- On Sonnet (lacks xhigh, default=medium): c-deep shows default ("medium") while remembering "xhigh",
    -- and asking sends the remembered pick ("xhigh") so the companion validates it against the active model.
    ns.Live:SetEffort(${SONNET_SPEC})
    local deepSonnet = ns.Chats:ResolveEffort(cDeep)
    local normSonnet = ns.Chats:ResolveEffort(cNorm)
    local fnSonnet = ns.Chats:ResolveEffort(cFn)
    local id0 = ns.Core:Ask("Follow-up deep on sonnet", nil, "c-deep")
    PUMP()
    ns.Core:ApplyReply({ id = id0, ok = true, text = "ok" })

    -- Switch to Opus (offers xhigh, default=high): c-deep shows "xhigh", c-norm follows Opus default ("high").
    ns.Live:SetEffort(${OPUS_SPEC})
    local deepOpus = ns.Chats:ResolveEffort(cDeep)
    local normOpus = ns.Chats:ResolveEffort(cNorm)

    -- Ask a follow-up in both restored chats to verify wire payload.
    local id1 = ns.Core:Ask("Follow-up deep", nil, "c-deep")
    PUMP()
    ns.Core:ApplyReply({ id = id1, ok = true, text = "ok" })
    local id2 = ns.Core:Ask("Follow-up norm", nil, "c-norm")
    PUMP()
    ns.Core:ApplyReply({ id = id2, ok = true, text = "ok" })

    FINISH({
      deepRaw = tostring(cDeep and cDeep.effort),
      normRaw = tostring(cNorm and cNorm.effort),
      fnRaw = tostring(cFn and cFn.effort),
      deepSonnetId = deepSonnet.id, deepSonnetIsDef = deepSonnet.isDefault,
      normSonnetId = normSonnet.id, normSonnetIsDef = normSonnet.isDefault,
      fnSonnetId = fnSonnet.id, fnSonnetIsDef = fnSonnet.isDefault,
      deepOpusId = deepOpus.id, deepOpusIsDef = deepOpus.isDefault,
      normOpusId = normOpus.id, normOpusIsDef = normOpus.isDefault,
    })
  `);

  assert.equal(r.deepRaw, 'xhigh');
  assert.equal(r.normRaw, 'nil');
  assert.equal(r.fnRaw, 'low');
  assert.equal(r.deepSonnetId, 'medium');
  assert.equal(r.deepSonnetIsDef, 'true');
  assert.equal(r.normSonnetId, 'medium');
  assert.equal(r.normSonnetIsDef, 'true');
  assert.equal(r.fnSonnetId, 'low');
  assert.equal(r.fnSonnetIsDef, 'false');
  assert.equal(r.deepOpusId, 'xhigh');
  assert.equal(r.deepOpusIsDef, 'false');
  assert.equal(r.normOpusId, 'high');
  assert.equal(r.normOpusIsDef, 'true');

  assert.equal(sent.length, 3);
  assert.equal(sent[0].req.chat.effort, 'xhigh', 'sending while active model lacks pick still carries the remembered pick for companion validation');
  assert.equal(sent[1].req.chat.effort, 'xhigh');
  assert.equal('effort' in sent[2].req.chat, false);

  // If the player already typed a post-wipe manual question in Field Notes at default,
  // merging restored Field Notes messages must not overwrite their post-wipe default choice.
  const { r: rManual } = run(`
    SETUP()
    ns.db.dbToken = "db-fresh-wipe"
    local fnPre = ns.Chats:FieldNotes(nil, true)
    ns.Chats:AddMessage(fnPre, { id = "post-wipe-manual", question = "Post-wipe question", answer = "ok", status = "done", t = 1700000300 })

    ns.Core:CharData().restore = "open"
    ns.Core:AcceptRestore()
    ns.Core:CancelHello()
    local frames = ns.Json.Decode(${JSON.stringify(framesJson)})
    for _, frame in ipairs(frames) do
      ns.Core:ApplyControl(frame)
    end
    local cFn = ns.Chats:Get("fn:Sharp-Forever")
    FINISH({ fnRaw = tostring(cFn and cFn.effort), msgCount = #(cFn and cFn.messages or {}) })
  `);
  assert.equal(rManual.fnRaw, 'nil');
  assert.equal(rManual.msgCount, '2');
});
