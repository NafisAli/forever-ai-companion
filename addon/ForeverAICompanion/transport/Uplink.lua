-- Game -> companion transport.
-- Addons cannot use the network or write files on demand, so the request is
-- drawn for a fraction of a second on screen as a Rune Halo (ADR-0015, drawn
-- by ns.RuneHalo) and the companion app reads it straight from the screen
-- (no screenshot, no hidden UI, no freeze).
--
-- This file owns everything around the drawing (ADR-0017, wire contract in
-- companion/test/fixtures/rune-halo/README.md): the FAIN framing, cutting a
-- request into Beats, the burst id, retaining the active burst for selective
-- retransmit and blind replay, and the send lock.
--
-- Beat framing (contract section 1). One Beat carries the single frame as is.
-- A longer frame is cut into chunks of (capacity of Beat j - 12 - 6) bytes and
-- each Beat carries the forced-v1 FAIN frame of
--   0x1E | 0x42 | burstId hi | burstId lo | index (u8) | count (u8) | chunk
--
-- Legacy strip layout, kept as pure encoders (BuildGrid / ToSymbols) because
-- the companion's decoder tests still use them (cell coordinates, row r /
-- column c, origin top-left):
--   row 0          : alternating white/black, starting white   (horizontal pitch)
--   column 0       : alternating white/black, starting white   (vertical pitch)
--   row 1, c=1..4  : gray levels 0,1,2,3                       (color calibration)
--   row 1, c=5,6   : grid width W  (two 6-bit symbols, high first)
--   row 1, c=7,8   : grid height H (two 6-bit symbols, high first)
--   rows 2..H-1, columns 1..W-1 : data symbols, row-major
-- Each cell holds one 6-bit symbol: 2 bits per R/G/B channel, 4 dark levels
-- (LEVELS below). "White" in the rulers is the brightest level.
-- Data bytes (all lengths big endian):
--   v1: "FAIC" | 1 | length(3) | payload | adler32(payload)(4)
--   v2: "FAIC" | 2 | compressedLength(3) | payloadLength(3) | LZW(payload) | adler32(payload)(4)
-- LZW: codes start at 9 bits and grow to 16; the dictionary stops at 65536 entries.
local _, ns = ...

local Uplink = {}
ns.Uplink = Uplink

Uplink.MAGIC = "FAIN"
Uplink.MAX_COLS = 4095  -- limit of the 12-bit width field (legacy strip encoder)

-- Besides fitting in 255 Beats, keep a request to a size the game draws
-- reliably in a few seconds.
Uplink.MAX_FRAME_BYTES = 7000
Uplink.MAX_BEATS = 255
Uplink.FAIN_OVERHEAD = 12 -- "FAIN", version, 3-byte length, Adler-32
Uplink.BEAT_HEADER = 6    -- 0x1E 0x42 burstId(2) index count
Uplink.BLIND_REPLAY_DELAY = 3.0 -- seconds of silence after the last Beat
Uplink.FAIL_FAST_DELAY = 4.0    -- seconds of silence after a replay

-- burstId: u16 in 1..65535, seeded once per login or /reload and +1 per cast.
Uplink.lastBurstId = math.random(1, 65535)

local floor, ceil, min = math.floor, math.ceil, math.min

local function bigEndian(n, bytes)
  local out = {}
  for i = bytes, 1, -1 do
    out[i] = string.char(n % 256)
    n = floor(n / 256)
  end
  return table.concat(out)
end

-- `step`, where accepted, is called every so often during long loops so the
-- caller can pause and continue on the next frame (see Core: no freezes).
function Uplink.Adler32(s, step)
  local a, b = 1, 0
  for i = 1, #s do
    a = (a + s:byte(i)) % 65521
    b = (b + a) % 65521
    if step and i % 4096 == 0 then step() end
  end
  return b * 65536 + a
end

function Uplink.Compress(s, step)
  local dict, nextCode, width = {}, 256, 9
  for i = 0, 255 do dict[string.char(i)] = i end
  local out, acc, nbits = {}, 0, 0
  local function emit(code)
    acc = acc * 2 ^ width + code
    nbits = nbits + width
    while nbits >= 8 do
      nbits = nbits - 8
      local byte = floor(acc / 2 ^ nbits)
      out[#out + 1] = string.char(byte)
      acc = acc - byte * 2 ^ nbits
    end
  end
  local w = ""
  for i = 1, #s do
    local c = s:sub(i, i)
    local wc = w .. c
    if dict[wc] then
      w = wc
    else
      emit(dict[w])
      if nextCode < 65536 then
        dict[wc] = nextCode
        nextCode = nextCode + 1
        if nextCode > 2 ^ width and width < 16 then width = width + 1 end
      end
      w = c
    end
    if step and i % 1024 == 0 then step() end
  end
  if w ~= "" then emit(dict[w]) end
  if nbits > 0 then out[#out + 1] = string.char(acc * 2 ^ (8 - nbits)) end
  return table.concat(out)
end

-- The bytes drawn on screen. Compressed when that makes them smaller, unless
-- forceV1 (Beat frames are always v1: the whole burst has its own checksum).
function Uplink.Frame(payload, step, forceV1)
  local checksum = bigEndian(Uplink.Adler32(payload, step), 4)
  local compressed = not forceV1 and Uplink.Compress(payload, step)
  if compressed and #compressed + 3 < #payload then
    return Uplink.MAGIC .. string.char(2) .. bigEndian(#compressed, 3) .. bigEndian(#payload, 3)
      .. compressed .. checksum
  end
  return Uplink.MAGIC .. string.char(1) .. bigEndian(#payload, 3) .. payload .. checksum
end

-- 3 bytes -> 4 symbols of 6 bits (the last group is zero-padded).
function Uplink.ToSymbols(bytes)
  local out = {}
  for i = 1, #bytes, 3 do
    local b1, b2, b3 = bytes:byte(i, i + 2)
    local n = b1 * 65536 + (b2 or 0) * 256 + (b3 or 0)
    out[#out + 1] = floor(n / 262144) % 64
    out[#out + 1] = floor(n / 4096) % 64
    out[#out + 1] = floor(n / 64) % 64
    out[#out + 1] = n % 64
  end
  return out
end

local function gridSize(frameLen, maxCols)
  local W = min(maxCols, Uplink.MAX_COLS)
  local symbols = ceil(frameLen / 3) * 4
  local H = 2 + ceil(symbols / (W - 1))
  return W, H
end

-- Returns W, H and a flat array of symbols: cells[r * W + c + 1].
-- `frame` is the output of Uplink.Frame().
function Uplink.BuildGrid(frame, maxCols, step)
  local symbols = Uplink.ToSymbols(frame)
  local W, H = gridSize(#frame, maxCols)
  local dataCols = W - 1
  local cells = {}
  for r = 0, H - 1 do
    if step then step() end
    for c = 0, W - 1 do
      local v
      if r == 0 then
        v = (c % 2 == 0) and 63 or 0
      elseif c == 0 then
        v = (r % 2 == 0) and 63 or 0
      elseif r == 1 then
        if c == 5 then v = floor(W / 64) % 64
        elseif c == 6 then v = W % 64
        elseif c == 7 then v = floor(H / 64) % 64
        elseif c == 8 then v = H % 64
        else
          local level = (c - 1) % 4
          v = level * 21 -- same level on R, G and B
        end
      else
        v = symbols[(r - 2) * dataCols + c] or 0
      end
      cells[r * W + c + 1] = v
    end
  end
  return W, H, cells
end

function Uplink:Init()
  -- Nothing to build: the Rune Halo (ns.RuneHalo) owns every frame and texture.
end

-- Warms the renderer up in the background after the login rush.
function Uplink:Warmup()
  ns.RuneHalo:Warmup()
end

-- Beats ----------------------------------------------------------------------

-- Chunk sizes for a frame of `len` bytes, or nil when it needs more than 255
-- Beats. One Beat holds the whole frame when Beat 0 is big enough.
function Uplink:Plan(len)
  local rh = ns.RuneHalo
  if rh:CapacityBytes(0) >= len then return { len } end
  local sizes, covered = {}, 0
  while covered < len do
    local j = #sizes
    if j >= self.MAX_BEATS then return nil end
    local size = rh:CapacityBytes(j) - self.FAIN_OVERHEAD - self.BEAT_HEADER
    if size < 1 then return nil end
    size = min(size, len - covered)
    sizes[#sizes + 1] = size
    covered = covered + size
  end
  return sizes
end

function Uplink:Fits(frameLen)
  if frameLen > self.MAX_FRAME_BYTES then return false end
  return self:Plan(frameLen) ~= nil
end

-- The frame each Beat draws. A single Beat is the frame itself.
function Uplink:SplitBeats(frame, burstId, sizes)
  if #sizes == 1 then return { frame } end
  local beats, pos = {}, 1
  for j, size in ipairs(sizes) do
    local header = string.char(30, 66, floor(burstId / 256), burstId % 256, j - 1, #sizes)
    beats[j] = Uplink.Frame(header .. frame:sub(pos, pos + size - 1), nil, true)
    pos = pos + size
  end
  return beats
end

function Uplink:NextBurstId()
  self.lastBurstId = self.lastBurstId % 65535 + 1
  return self.lastBurstId
end

-- Casts ------------------------------------------------------------------------
-- One cast is one burst: its Beats built by the renderer, kept in RAM while the
-- companion may still ask for some of them again, and released when it
-- answers, fails, is stopped or is replaced by the next cast.
--
-- cast = { id, burstId, background, oneshot, beats, built, count, lastRound,
--          onAbort, onFail, playing, dead, queued, seq }
--
-- A manual cast (the player's question) holds the send lock, Uplink.busy, from
-- Prepare until the companion answers it, the player stops it or it fails. A
-- background cast (a tip) never holds it and a manual ask preempts it. A
-- one-shot (the out-of-band cancel) holds it only while it plays.

local function allIndices(cast)
  local list = {}
  for j = 0, cast.count - 1 do list[#list + 1] = j end
  return list
end

-- Calls fn(cast) after `delay` unless the cast moved on (played, was released).
function Uplink:Arm(cast, delay, fn)
  cast.seq = (cast.seq or 0) + 1
  local seq = cast.seq
  ns.Live:After(delay, function()
    if Uplink.cast == cast and cast.seq == seq and not cast.dead then fn(cast) end
  end)
end

-- Ends a cast: stops it if it is playing, drops its Beats and its lock. Whoever is
-- waiting for the first playback to end (Reveal's callback) hears it did not
-- finish, or Core would stay "working" for good after a Stop or an early ack.
function Uplink:Drop(cast, reason)
  if cast.dead then return end
  cast.dead = true
  if self.cast == cast then
    self.cast = nil
    self.busy = false
    self.preparing = false -- a cast that is gone is not being built any more
  end
  local callback = cast.revealCb
  cast.revealCb = nil
  if cast.playing then
    cast.playing = false
    ns.RuneHalo:Stop(reason or "stopped")
  end
  if callback then callback(false, reason or "stopped") end
end

-- Reasons that are good news: nobody needs to hear the cast stopped.
local DONE = { ack = true, reply = true, done = true }

-- Drops a cast; a background cast also tells its owner why (to requeue it).
function Uplink:Retire(cast, reason)
  self:Drop(cast, reason)
  if cast.background and cast.onAbort and not DONE[reason] then cast.onAbort(reason) end
end

-- The companion answered, or the player stopped the question: let go of the
-- cast of request `id` (any cast when id is nil).
function Uplink:Release(id, reason)
  local cast = self.cast
  if not cast or (id ~= nil and cast.id ~= id) then return false end
  self:Retire(cast, reason)
  return true
end

function Uplink:ReleaseBurst(burstId, reason)
  local cast = self.cast
  if not cast or cast.burstId ~= burstId then return false end
  self:Retire(cast, reason)
  return true
end

-- Track 9 hooks.
function Uplink:IsBusy()
  local cast = self.cast
  return (self.busy or self.preparing or (cast ~= nil and cast.playing)) and true or false
end

function Uplink:ActiveBurst()
  local cast = self.cast
  if not cast or cast.oneshot then return nil end
  return { burstId = cast.burstId, id = cast.id, background = cast.background }
end

function Uplink:AbortBackground(reason)
  local cast = self.cast
  if not cast or not cast.background then return false end
  self:Retire(cast, reason)
  return true
end

function Uplink:PreemptBackground()
  return self:AbortBackground("preempted")
end

-- A background cast that is being built or drawn gives up (a tip or sync that
-- must not be on screen now: combat, Alt+Z...). One that has finished playing
-- draws nothing: its Beats just wait for the companion's ack, retransmit or the
-- timeout, and aborting it would only get the tip asked (and answered) twice.
function Uplink:AbortBackgroundDrawing(reason)
  local cast = self.cast
  if not cast or not cast.background or not (self.preparing or cast.playing) then return false end
  self:Retire(cast, reason)
  return true
end

-- fn() is true when a background burst should rather give up than draw (the
-- player is busy: see Proactive:VisualQuiet). Consulted before a background cast
-- first plays and before each retransmit replay; a manual cast is never gated.
function Uplink:SetQuietCheck(fn)
  self.quietCheck = fn
end

function Uplink:BackgroundMustWait()
  return (self.quietCheck ~= nil and self.quietCheck()) and true or false
end

-- Builds every Beat of `frame` (from Uplink.Frame) while it is hidden.
-- step() is called regularly so the work can span several frames.
-- opts: id (the request id), background, oneshot, onAbort(reason) (background
-- casts), onFail(errCode) (manual casts: the burst could not be delivered;
-- errCode "timeout" when nothing confirmed it, "unreadable" when a cast was cut short).
function Uplink:Prepare(frame, step, opts)
  opts = opts or {}
  local background = opts.background and true or false
  if self.preparing then
    -- The player's question beats a tip that is still being built; nothing else
    -- may start while a cast is being built.
    local building = self.cast
    if background or not (building and building.background) then return false, ns.L.SEND_IN_PROGRESS end
    self:CancelPrepare("preempted")
  end
  if not background then self:PreemptBackground() end
  if self.busy then return false, ns.L.SEND_IN_PROGRESS end
  -- A tip never retires a manual burst, even one whose lock was let go but whose
  -- Beats are kept for a late retransmit.
  if background and self.cast and not self.cast.background then return false, ns.L.SEND_IN_PROGRESS end
  local sizes = self:Plan(#frame)
  if not sizes then return false, ns.L.DOESNT_FIT end

  if self.cast then self:Retire(self.cast, "superseded") end
  local burstId = self:NextBurstId()
  local beats = self:SplitBeats(frame, burstId, sizes)
  local cast = {
    id = opts.id, burstId = burstId, background = background, oneshot = opts.oneshot and true or false,
    onAbort = opts.onAbort, onFail = opts.onFail,
    beats = beats, count = #beats, built = {}, lastRound = 0,
  }
  self.cast = cast
  self.busy = not background
  self.preparing = true
  local rh = ns.RuneHalo
  for j = 1, #beats do
    cast.built[j] = rh:BuildBeat(beats[j], j - 1, step)
    -- Released while the work was paused between frames (Stop, a manual ask): the
    -- cast is gone and so are the flags it held; leave them to whoever owns them now.
    if cast.dead then return false, "released" end
  end
  self.preparing = false
  self.last = { bytes = #frame, beats = #beats, burstId = burstId }
  return true
end

-- Preparation failed half way (see Core) or was preempted: let go of the half built cast.
function Uplink:CancelPrepare(reason)
  if not self.preparing then return end
  self.preparing = false
  if self.cast then self:Retire(self.cast, reason or "failed") end
end

-- Draws the Beats at `indices` (0-based) of the cast.
function Uplink:PlayCast(cast, indices, kind)
  local list = {}
  for i, j in ipairs(indices) do list[i] = cast.built[j + 1] end
  cast.seq = (cast.seq or 0) + 1
  cast.playId = (cast.playId or 0) + 1
  cast.playing = true
  local playId = cast.playId
  local ok, why = ns.RuneHalo:Play(list, {
    onDone = function(done, reason) Uplink:OnPlayDone(cast, playId, kind, done, reason) end,
  })
  if not ok then self:OnPlayDone(cast, playId, kind, false, why or "unavailable") end
end

-- Shows the prepared burst. callback(ok, reason) runs once it is gone (or
-- could not be shown).
function Uplink:Reveal(callback)
  local cast = self.cast
  if not cast then
    if callback then callback(false, "released") end
    return
  end
  cast.revealCb = callback
  -- Things can turn busy while the Beats are built (or between that and now): a
  -- background cast then never draws; its owner hears it was aborted.
  if cast.background and self:BackgroundMustWait() then
    self:Retire(cast, "quiet")
    return
  end
  self:PlayCast(cast, allIndices(cast), "initial")
end

-- Prepare + Reveal in one go (no frame spreading).
function Uplink:Send(frame, callback, opts)
  local ok, err = self:Prepare(frame, nil, opts)
  if not ok then return false, err end
  self:Reveal(callback)
  return true
end

-- A manual burst the companion cannot read: the player hears about it at once
-- (ADR-0012 "unreadable"; the answer may still arrive, see Core.FailUnreadable).
function Uplink:FailManual(cast, reason)
  self:Retire(cast, reason)
  -- "timeout": nothing confirmed even the blind replay, so the companion saw no
  -- Beat at all, most likely because the app is closed. An abort (hidden UI, Move
  -- Mode...) is about the runes.
  if cast.onFail then cast.onFail(reason == "timeout" and "timeout" or "unreadable", reason) end
end

function Uplink:OnPlayDone(cast, playId, kind, ok, reason)
  if cast.dead or cast.playId ~= playId or not cast.playing then return end
  cast.playing = false
  local callback = cast.revealCb
  if kind == "initial" then cast.revealCb = nil end
  if not ok then
    reason = reason or "aborted"
    if callback then callback(false, reason) end
    if cast.dead then return end
    if cast.background or cast.oneshot then
      self:Retire(cast, reason)
    else
      self:FailManual(cast, reason)
    end
    return
  end
  if callback then callback(true) end
  if cast.dead then return end

  local queued = cast.queued
  if queued then
    cast.queued = nil
    self:Replay(cast, queued, "retransmit")
    return
  end
  if cast.oneshot then
    self:Retire(cast, "done")
  elseif not cast.background then
    -- Nothing answers a burst the companion could not see: replay it once
    -- after 3.0 s, give up 4.0 s after that. After a retransmit replay the
    -- companion owns recovery (another round, or CONTROL(failed)); only the
    -- 150 s pending timeout backs it up.
    if kind == "initial" then
      self:Arm(cast, self.BLIND_REPLAY_DELAY, function() self:BlindReplay(cast) end)
    elseif kind == "blind" then
      self:Arm(cast, self.FAIL_FAST_DELAY, function() self:FailManual(cast, "timeout") end)
    end
  end
end

-- Draws some Beats of an active cast again (same built Beats: same phase and
-- seed per Beat). A manual replay takes the lock again.
function Uplink:Replay(cast, indices, kind)
  if not cast.background then self.busy = true end
  self:PlayCast(cast, indices, kind)
end

function Uplink:BlindReplay(cast)
  if ns.Live:AppState() == "ready" and UIParent:IsShown() and not ns.RuneHalo:IsMoveMode() then
    self:Replay(cast, allIndices(cast), "blind")
  else
    -- The companion is not listening (or the screen is hidden): no point in
    -- drawing again, and no reason to lock the player out until the 150 s
    -- timeout. The Beats stay in case a late retransmit still comes.
    self.busy = false
  end
end

-- CONTROL(retransmit) from the companion (see Live: one per drain sweep).
-- Replays only the missing Beats of the active burst, once per round.
function Uplink:OnRetransmit(ctrl)
  local cast = self.cast
  if not cast or cast.oneshot or tonumber(ctrl.burstId) ~= cast.burstId then return false end
  local round = tonumber(ctrl.round)
  if not round or round <= cast.lastRound then return false end
  local missing, seen = {}, {}
  for _, j in ipairs(ctrl.missing or {}) do
    j = tonumber(j)
    if j and j >= 0 and j < cast.count and j == floor(j) and not seen[j] then
      seen[j] = true
      missing[#missing + 1] = j
    end
  end
  if #missing == 0 then return false end
  table.sort(missing)
  if cast.background and self:BackgroundMustWait() then
    self:Retire(cast, "quiet")
    return true
  end
  cast.lastRound = round
  if cast.playing then
    cast.queued = missing
  else
    self:Replay(cast, missing, "retransmit")
  end
  return true
end

-- Compact out-of-band cancel payload (~80-120 B JSON; zero character collection).
function Uplink.CancelPayload(id, chatId)
  local payload = {
    id = tostring(id),
    cancel = true,
  }
  if chatId and chatId ~= "" then
    payload.chat = { id = tostring(chatId) }
  end
  if ns.Live and ns.Live.RequestFields then
    payload.downlink = ns.Live:RequestFields()
  end
  return payload
end

-- Sends a lightweight out-of-band cancel Uplink immediately over Voice Uplink
-- (when available) and/or Visual Uplink without collecting character state.
function Uplink:SendCancel(id, chatId, opts)
  if not id or id == "" then return false end
  opts = opts or {}
  local json = ns.Json.Encode(Uplink.CancelPayload(id, chatId))
  local frame = Uplink.Frame(json)
  local voiceSent = false
  local visualSent = false
  -- The cancel is a one-shot cast: it holds the lock only while it plays.
  local castOpts = { id = "cancel-" .. tostring(id), oneshot = true }

  if ns.Voice and ns.Voice.Available and ns.Voice:Available() then
    voiceSent = ns.Voice:Send(frame, "cancel-" .. tostring(id)) and true or false
  end

  local wantVisual = (not voiceSent) or opts.both == true or opts.visual == true
  if wantVisual then
    if not self.busy and not self.preparing then
      visualSent = self:Send(frame, opts.callback, castOpts) and true or false
    elseif not voiceSent and C_Timer and C_Timer.After then
      C_Timer.After(0.15, function()
        if not self.busy and not self.preparing then
          self:Send(frame, opts.callback, castOpts)
        end
      end)
    end
  end

  self.lastCancel = {
    id = tostring(id),
    bytes = #frame,
    jsonBytes = #json,
    voice = voiceSent,
    visual = visualSent,
  }
  return voiceSent or visualSent, self.lastCancel
end