// The addon half of the Rune Halo end-to-end tests (halo-e2e.test.js, sync-e2e.test.js):
// the REAL addon (every file the .toc loads) on the WoW mock of rune-halo-harness.js,
// with a Lua driver to ask, wait for the halo, capture each Beat's hold as a screen-reader
// image, and hand CONTROL / REPLY frames back the way the Downlink delivers them.
import { ADDON_NAME } from '../src/config.js';
import { decodeTGA } from '../src/uplink/image.js';
import { encodeTGA } from './helpers.js';
import { CORE_MOCK, LuaSession, compositeRects, parseRects, tocFiles, wowMock } from './rune-halo-harness.js';

export const PHYS_W = 1920, PHYS_H = 1080;

// Lua side of the driver: ask, wait for the halo to start, and capture what each `hold`
// shows. A capture is taken once per Beat hold, after a few rendered frames, like the
// capture helper sees it.
export const DRIVER = `
  function ASK(q)
    local id = ns.Core:Ask(q)
    for _ = 1, 4000 do
      if ns.RuneHalo.playing then return id end
      STEP()
    end
    error("the halo never started playing")
  end
  -- Asks and lets three seconds pass: for casts that are refused or end early.
  function ASK_AND_WAIT(q)
    local id = ns.Core:Ask(q)
    RUN_FOR(3)
    return id
  end
  function ENTRY_STATE(id)
    local e = ns.Chats:FindEntry(id)
    return "status=" .. tostring(e and e.status) .. ";err=" .. tostring(e and e.errCode)
  end
  -- Runs the playing burst to its end (or just past the hold of Beat stopAtJ), returning
  -- one "j<TAB>dump" line per hold.
  function CAPTURE_PLAY(stopAtJ)
    local out, seen = {}, {}
    for _ = 1, 4000 do
      local p = ns.RuneHalo.playing
      if not p then break end
      STEP()
      p = ns.RuneHalo.playing
      if p and p.phase == "hold" and p.holdFrames >= 3 and not seen[p.beat] then
        seen[p.beat] = true
        out[#out + 1] = p.list[p.beat].j .. "\\t" .. DUMP_HALO()
        if p.list[p.beat].j == stopAtJ then break end
      end
    end
    return table.concat(out, "\\n")
  end
  -- Idles on the fake clock until the halo starts a Play (replays, cancel), or gives up.
  function WAIT_PLAY(maxSec)
    for _ = 1, math.ceil(maxSec * 60) do
      if ns.RuneHalo.playing then return true end
      STEP()
    end
    return false
  end
  function STATE()
    local active = ns.Uplink:ActiveBurst()
    return table.concat({
      "busy=" .. tostring(ns.Uplink.busy and true or false),
      "retained=" .. tostring(active ~= nil),
      "working=" .. tostring(ns.Uplink.job ~= nil),
      "playing=" .. tostring(ns.RuneHalo.playing ~= nil),
    }, ";")
  end
  -- Hands a CONTROL payload (JSON) to the addon through the Downlink slot reader.
  function QUEUE_FRAME(frameType, json)
    local payload = ns.Json.Decode(json)
    payload.ts = time()
    SLOT_QUEUE[#SLOT_QUEUE + 1] = { type = frameType, seq = 0, fin = true, messageId = 1, payload = payload }
  end
  function QUEUE_CONTROL(json) QUEUE_FRAME(2, json) end
`;

export function kv(out) {
  return Object.fromEntries(out.split(';').map((p) => { const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)]; }));
}

// `extraLua`: more driver code for one test file. `files`: what the client loads.
export function addon(extraLua = '', files = tocFiles()) {
  const s = new LuaSession(files, `${wowMock({ physW: PHYS_W, physH: PHYS_H })}\n${CORE_MOCK}\n${DRIVER}\n${extraLua}`);
  s.run(`BOOT(${JSON.stringify(ADDON_NAME)}); RESULT = "ok"`);
  return {
    s,
    run: (code) => s.run(code),
    state: () => kv(s.run('RESULT = STATE()')),
    // Ask and wait for the halo to start; returns the request id.
    ask(question) { s.setString('Q', question); return s.run('RESULT = ASK(Q)'); },
    // Plays the current burst out, returning the captured holds as TGA-decoded screen-reader images.
    capture(untilJ = 'nil') {
      const raw = s.run(`RESULT = CAPTURE_PLAY(${untilJ})`);
      if (!raw) return [];
      return raw.split('\n').map((line) => {
        const tab = line.indexOf('\t');
        const rects = parseRects(line.slice(tab + 1));
        const img = compositeRects(rects, PHYS_W, PHYS_H);
        // Through a real 24-bit TGA, like the capture helper's frames.
        return { j: Number(line.slice(0, tab)), img: decodeTGA(encodeTGA(img)) };
      });
    },
    waitPlay: (sec) => s.run(`RESULT = tostring(WAIT_PLAY(${sec}))`) === 'true',
    run_for: (sec) => s.run(`RUN_FOR(${sec}); RESULT = "ok"`),
    // Delivers any Downlink frame (REPLY = 1, CONTROL = 2) the way Live reads the Downlink.
    deliverFrame(frameType, payload, settleSec = 1) {
      s.setString('CTL', JSON.stringify(payload));
      s.run(`QUEUE_FRAME(${frameType}, CTL); RESULT = "ok"`);
      s.run(`RUN_FOR(${settleSec}); RESULT = "ok"`);
    },
    // Delivers a CONTROL payload the way Live reads the Downlink, then lets the poll loop run.
    deliver(payload, settleSec = 1) {
      s.setString('CTL', JSON.stringify(payload));
      s.run('QUEUE_CONTROL(CTL); RESULT = "ok"');
      s.run(`RUN_FOR(${settleSec}); RESULT = "ok"`);
    },
    last: () => kv(s.run('RESULT = "burstId=" .. ns.Uplink.last.burstId .. ";beats=" .. ns.Uplink.last.beats .. ";bytes=" .. ns.Uplink.last.bytes')),
  };
}

