-- Metric Font (.ttf) Downlink decoder and fail-closed Reply Chunk reassembler.
-- Reads 8-bit glyph advance widths from dynamically generated TrueType fonts
-- (step = 64 FUnits, base = 256, U+E005/U+E006 calibration, U+E010..U+F7FF
-- data) on a dedicated off-screen WorldFrame with SetIgnoreParentScale(true).
-- Strictly Lua 5.1 sandbox-safe; shares Core.lua's 4 ms/frame budget via
-- cooperative coroutines (never yields across pcall).
local ADDON, ns = ...
local ADDON_FOLDER = (type(ADDON) == "string" and ADDON ~= "") and ADDON or "ForeverAICompanionNext"

local DownlinkCodec = {}
ns.DownlinkCodec = DownlinkCodec

DownlinkCodec.MAGIC = "FAIN"
DownlinkCodec.VERSION = 1
DownlinkCodec.TYPE_REPLY = 1
DownlinkCodec.TYPE_CONTROL = 2
DownlinkCodec.FLAG_COMPRESSED = 1
DownlinkCodec.FLAG_FIN = 2
DownlinkCodec.HEADER_SIZE = 17
DownlinkCodec.TRAILER_SIZE = 4
DownlinkCodec.MAX_WIRE_LEN = 6107
DownlinkCodec.MAX_RAW_LEN = 32768
DownlinkCodec.MAX_CHUNKS = 16
DownlinkCodec.PENDING_TIMEOUT = 150
DownlinkCodec.FONT_SIZE = 120
DownlinkCodec.BUDGET_MS = 4
DownlinkCodec.GLYPH_YIELD_INTERVAL = 256
DownlinkCodec.LZW_YIELD_INTERVAL = 1024

local CP_CAL_0 = 0xE005
local CP_CAL_255 = 0xE006
local DATA_CP_START = 0xE010
local LZW_MAX_DICT = 65536

local floor, char = math.floor, string.char

local POW2 = {}
for i = 0, 16 do POW2[i] = 2 ^ i end

local function nowMs()
  if debugprofilestop then return debugprofilestop() end
  return (GetTime and GetTime() or 0) * 1000
end

-- Encodes a BMP Unicode codepoint (0x0000..0xFFFF) as UTF-8 bytes.
function DownlinkCodec.Utf8Char(cp)
  if cp < 0x80 then
    return char(cp)
  elseif cp < 0x800 then
    return char(0xC0 + floor(cp / 64), 0x80 + (cp % 64))
  else
    return char(
      0xE0 + floor(cp / 4096),
      0x80 + (floor(cp / 64) % 64),
      0x80 + (cp % 64)
    )
  end
end

-- Adler-32 over a binary string; yields every 4096 bytes if `step` is provided.
function DownlinkCodec.Adler32(s, step)
  local a, b = 1, 0
  for i = 1, #s do
    a = (a + s:byte(i)) % 65521
    b = (b + a) % 65521
    if step and i % 4096 == 0 then step() end
  end
  return b * 65536.0 + a
end

-- LZW decompressor symmetric with Uplink.Compress and companion/src/downlink/codec.js
-- (9..16-bit MSB-first codes, 65,536-entry dictionary cap).
-- Yields every ~1,024 codes via optional `step()`.
function DownlinkCodec.LzwDecompress(data, rawLen, step)
  if type(data) ~= "string" or type(rawLen) ~= "number" or rawLen < 0 or rawLen > DownlinkCodec.MAX_RAW_LEN then
    return nil, "bad_lzw"
  end
  if rawLen == 0 then
    if #data > 0 then return nil, "bad_lzw" end
    return "", nil
  end

  local dict = {}
  for i = 0, 255 do dict[i] = char(i) end
  local dictLen = 256
  local encNext = 256
  local width = 9
  local widthLimit = 512

  local out = {}
  local produced = 0
  local acc, nbits, bytePos = 0, 0, 1
  local dataLen = #data
  local prev = nil
  local codes = 0

  while produced < rawLen do
    if encNext > widthLimit and width < 16 then
      width = width + 1
      widthLimit = POW2[width]
    end
    while nbits < width do
      if bytePos > dataLen then return nil, "bad_lzw" end
      acc = acc * 256 + data:byte(bytePos)
      bytePos = bytePos + 1
      nbits = nbits + 8
    end
    nbits = nbits - width
    local p = POW2[nbits]
    local code = floor(acc / p)
    acc = acc - code * p

    local entry
    if code < dictLen then
      entry = dict[code]
    elseif code == dictLen and prev then
      entry = prev .. prev:sub(1, 1)
    else
      return nil, "bad_lzw"
    end

    out[#out + 1] = entry
    produced = produced + #entry
    if produced > rawLen then return nil, "bad_lzw" end

    if prev and dictLen < LZW_MAX_DICT then
      dict[dictLen] = prev .. entry:sub(1, 1)
      dictLen = dictLen + 1
    end
    prev = entry
    if encNext < LZW_MAX_DICT then encNext = encNext + 1 end

    codes = codes + 1
    if step and codes % DownlinkCodec.LZW_YIELD_INTERVAL == 0 then step() end
  end

  if bytePos <= dataLen then return nil, "bad_lzw" end
  local result = table.concat(out)
  if #result ~= rawLen then return nil, "bad_lzw" end
  return result, nil
end

local function parseHeader(bytes)
  if type(bytes) ~= "string" or #bytes < DownlinkCodec.HEADER_SIZE then
    return nil, "bad_header"
  end
  if bytes:sub(1, 4) ~= DownlinkCodec.MAGIC then
    return nil, "bad_header"
  end
  local version = bytes:byte(5)
  if version ~= DownlinkCodec.VERSION then
    return nil, "unsupported_version"
  end
  local ftype = bytes:byte(6)
  if ftype < 1 then
    return nil, "bad_header"
  end
  local flags = bytes:byte(7)
  local compressed = (flags % 2) == 1
  local fin = (floor(flags / 2) % 2) == 1
  local messageId = ((bytes:byte(8) * 256.0 + bytes:byte(9)) * 256.0 + bytes:byte(10)) * 256.0 + bytes:byte(11)
  local seq = bytes:byte(12) * 256 + bytes:byte(13)
  local wireLen = bytes:byte(14) * 256 + bytes:byte(15)
  local rawLen = bytes:byte(16) * 256 + bytes:byte(17)

  if wireLen > DownlinkCodec.MAX_WIRE_LEN or rawLen > DownlinkCodec.MAX_RAW_LEN then
    return nil, "bad_header"
  end
  if not compressed and wireLen ~= rawLen then
    return nil, "bad_header"
  end

  return {
    version = version,
    type = ftype,
    flags = flags,
    compressed = compressed,
    fin = fin,
    messageId = messageId,
    seq = seq,
    wireLen = wireLen,
    rawLen = rawLen,
  }, nil
end

-- Pure frame decoder: verifies header, checks Adler-32 over header[0..16] || wirePayload
-- BEFORE running LZW decompression, asserts #decompressed == rawLen, then decodes JSON.
function DownlinkCodec.DecodeFrame(bytes, step)
  local hdr, hdrErr = parseHeader(bytes)
  if hdrErr then return { status = "error", err = hdrErr } end

  local bodyEnd = DownlinkCodec.HEADER_SIZE + hdr.wireLen
  local totalLen = bodyEnd + DownlinkCodec.TRAILER_SIZE
  if #bytes < totalLen then
    return { status = "error", err = "bad_header" }
  end

  local expectedCrc = ((bytes:byte(bodyEnd + 1) * 256.0 + bytes:byte(bodyEnd + 2)) * 256.0
    + bytes:byte(bodyEnd + 3)) * 256.0 + bytes:byte(bodyEnd + 4)
  local actualCrc = DownlinkCodec.Adler32(bytes:sub(1, bodyEnd), step)
  if actualCrc ~= expectedCrc then
    return { status = "error", err = "bad_checksum" }
  end

  local wirePayload = bytes:sub(DownlinkCodec.HEADER_SIZE + 1, bodyEnd)
  local rawJson
  if hdr.compressed then
    local lzwErr
    rawJson, lzwErr = DownlinkCodec.LzwDecompress(wirePayload, hdr.rawLen, step)
    if lzwErr or not rawJson or #rawJson ~= hdr.rawLen then
      return { status = "error", err = "bad_lzw" }
    end
  else
    rawJson = wirePayload
  end

  local payload, jsonErr = ns.Json.Decode(rawJson, step)
  if jsonErr then
    return { status = "error", err = "bad_json" }
  end
  if (hdr.type == DownlinkCodec.TYPE_REPLY or hdr.type == DownlinkCodec.TYPE_CONTROL)
    and type(payload) ~= "table"
  then
    return { status = "error", err = "bad_json" }
  end

  return {
    status = "ok",
    frame = {
      version = hdr.version,
      type = hdr.type,
      flags = hdr.flags,
      messageId = hdr.messageId,
      seq = hdr.seq,
      fin = hdr.fin,
      payload = payload,
    },
  }
end

-- Pure Metric Font reader seam: calibrates via U+E005/U+E006, reads header bytes
-- first to fail fast on corrupt fonts, then reads wirePayload + trailer yielding
-- every ~256 glyphs, and passes the raw bytes to DecodeFrame.
function DownlinkCodec.ReadMetricFont(measurePair, step)
  local w0 = measurePair(CP_CAL_0)
  local w255 = measurePair(CP_CAL_255)
  if type(w0) ~= "number" or type(w255) ~= "number" then
    return { status = "error", err = "bad_calibration" }
  end
  local stepPx = (w255 - w0) / 255
  if stepPx ~= stepPx or w255 <= w0 or stepPx <= 0.1 then
    return { status = "error", err = "bad_calibration" }
  end

  local function readByte(idx)
    local w = measurePair(DATA_CP_START + idx)
    if type(w) ~= "number" then return 0 end
    local v = floor((w - w0) / stepPx + 0.5)
    if v < 0 then v = 0 elseif v > 255 then v = 255 end
    return v
  end

  local chars = {}
  for i = 0, DownlinkCodec.HEADER_SIZE - 1 do
    chars[i + 1] = char(readByte(i))
  end

  local hdrBytes = table.concat(chars)
  local hdr, hdrErr = parseHeader(hdrBytes)
  if hdrErr then
    return { status = "error", err = hdrErr }
  end

  local totalLen = DownlinkCodec.HEADER_SIZE + hdr.wireLen + DownlinkCodec.TRAILER_SIZE
  for i = DownlinkCodec.HEADER_SIZE, totalLen - 1 do
    chars[i + 1] = char(readByte(i))
    if step and (i + 1) % DownlinkCodec.GLYPH_YIELD_INTERVAL == 0 then step() end
  end

  return DownlinkCodec.DecodeFrame(table.concat(chars), step)
end

-- Dedicated off-screen WorldFrame host (combat-safe, scale-independent).
function DownlinkCodec:EnsureHost()
  if self.host then return self.host end
  local wf = CreateFrame("Frame", nil, WorldFrame)
  if wf.SetIgnoreParentScale then pcall(wf.SetIgnoreParentScale, wf, true) end
  wf:SetAlpha(0)
  wf:SetSize(1, 1)
  wf:SetPoint("TOPLEFT", WorldFrame, "TOPLEFT", -5000, 5000)
  if wf.EnableMouse then wf:EnableMouse(false) end
  wf:Show()
  self.host = wf
  return wf
end

local function normalizePath(p)
  return type(p) == "string" and p:gsub("/", "\\"):lower() or ""
end

function DownlinkCodec:ReleaseFontString(fs)
  if not fs then return end
  if fs.SetText then pcall(fs.SetText, fs, "") end
  if fs.Hide then pcall(fs.Hide, fs) end
  if fs.ClearAllPoints then pcall(fs.ClearAllPoints, fs) end
end

-- Reusable CreateFont probe object (ADR-0014): avoids FontString:SetFont()'s
-- async cold-load delay and same-frame Hide() cancellation on Wow.exe 1.60.1.
function DownlinkCodec:EnsureProbeFont()
  if self.probeFont then return self.probeFont end
  if type(CreateFont) ~= "function" then return nil end
  local name = ADDON_FOLDER .. "_DownlinkProbeFont"
  local existing = _G and _G[name]
  if existing then
    self.probeFont = existing
    return existing
  end
  local ok, fontObj = pcall(CreateFont, name)
  if ok and fontObj then
    self.probeFont = fontObj
    return fontObj
  end
  return nil
end

local function makeMeasurePair(fs)
  local utf8char = DownlinkCodec.Utf8Char
  return function(cp)
    fs:SetText(utf8char(cp) .. "A")
    local w = fs.GetUnboundedStringWidth and fs:GetUnboundedStringWidth() or fs:GetStringWidth()
    return w or 0
  end
end

-- Verifies that the loaded font actually contains our Metric Font calibration
-- glyphs (U+E005 -> 256 FUnits, U+E006 -> 16576 FUnits). On WoW 1.60.1,
-- CreateFont():SetFont() accepts 0-byte stubs into GetFont() without error,
-- so checking calibration distinguishes an unwritten 0-byte stub (where both
-- codepoints measure identically as .notdef) from a real Metric Font slot.
local function hasValidCalibration(fs)
  if not (fs and fs.SetText and (fs.GetUnboundedStringWidth or fs.GetStringWidth)) then
    return true
  end
  local measure = makeMeasurePair(fs)
  local w0 = measure(CP_CAL_0)
  local w255 = measure(CP_CAL_255)
  if type(w0) ~= "number" or type(w255) ~= "number" then return false end
  local stepPx = (w255 - w0) / 255
  return stepPx == stepPx and w255 > w0 and stepPx > 0.1
end

-- Creates a fresh FontString and attempts to load `fontPath` at size 120.
-- Uses one reusable CreateFont object + fresh FontString:SetFontObject() when
-- available (synchronous 1-call cold load + immediate Hide/ClearAllPoints when
-- empty). If CreateFont is absent, falls back to FontString:SetFont() and defers
-- cleanup of failed probes to the next poll (never same-frame Hide/ClearAllPoints).
function DownlinkCodec:TryLoadFont(fontPath)
  if self.deferredHideFs then
    local prev = self.deferredHideFs
    self.deferredHideFs = nil
    self:ReleaseFontString(prev)
  end

  local host = self:EnsureHost()
  local fs = host:CreateFontString(nil, "ARTWORK")
  self.fontStringCount = (self.fontStringCount or 0) + 1
  fs:SetPoint("TOPLEFT", host, "TOPLEFT", 0, 0)
  if fs.SetWordWrap then fs:SetWordWrap(false) end
  if fs.SetNonSpaceWrap then fs:SetNonSpaceWrap(false) end
  fs:Show()

  local targetPath = normalizePath(fontPath)
  local probeFont = self:EnsureProbeFont()
  if probeFont and probeFont.SetFont and fs.SetFontObject then
    -- In WoW 1.60.1, Font:SetFont() on a CreateFont() object may return nil (void)
    -- and may still report a 0-byte stub's path via GetFont(). Verify both
    -- GetFont() == targetPath AND real calibration glyphs before treating the
    -- slot as loaded.
    local okSet, retSet = pcall(probeFont.SetFont, probeFont, fontPath, self.FONT_SIZE, "")
    local okGet, gotPath = false, nil
    if okSet and retSet ~= false then
      pcall(fs.SetFontObject, fs, probeFont)
      okGet, gotPath = pcall(fs.GetFont, fs)
      if (not okGet or type(gotPath) ~= "string" or gotPath == "") and probeFont.GetFont then
        okGet, gotPath = pcall(probeFont.GetFont, probeFont)
      end
      if okGet and type(gotPath) == "string" and normalizePath(gotPath) == targetPath
        and hasValidCalibration(fs)
      then
        self.lastProbeDiag = { mode = "createFont", ok = true, okSet = okSet, retSet = retSet, gotPath = gotPath }
        return fs
      end
    end
    self.lastProbeDiag = {
      mode = "createFont",
      ok = false,
      okSet = okSet,
      retSet = retSet,
      gotPath = gotPath,
      targetPath = targetPath,
    }
    self:ReleaseFontString(fs)
    return nil
  end

  local okSet, retSet = pcall(fs.SetFont, fs, fontPath, self.FONT_SIZE, "")
  local okGet, gotPath = pcall(fs.GetFont, fs)
  if okSet and retSet ~= false and retSet ~= nil
    and okGet and type(gotPath) == "string"
    and normalizePath(gotPath) == targetPath
    and hasValidCalibration(fs)
  then
    return fs
  end

  -- Fallback path: never Hide()/ClearAllPoints() on the same frame as a failed
  -- SetFont(), or WoW 1.60.1 cancels the queued async cold-font load.
  self.deferredHideFs = fs
  return nil
end

-- Reads and verifies a Metric Font slot asynchronously under Core's 4 ms/frame budget.
-- Invokes `cb` with one of:
--   { status = "empty" }
--   { status = "ok", frame = { version, type, flags, messageId, seq, fin, payload } }
--   { status = "error", err = "bad_calibration" | "bad_header" | "unsupported_version" | "bad_checksum" | "bad_lzw" | "bad_json" }
function DownlinkCodec:ReadSlotAsync(fontPath, cb)
  local fs = self:TryLoadFont(fontPath)
  if not fs then
    cb({ status = "empty" })
    return
  end

  local measurePair = makeMeasurePair(fs)
  local job = { cb = cb, fs = fs }
  job.co = coroutine.create(function()
    local function step()
      if nowMs() > (job.deadline or 0) then coroutine.yield() end
    end
    return DownlinkCodec.ReadMetricFont(measurePair, step)
  end)

  self.queue = self.queue or {}
  self.queue[#self.queue + 1] = job
  if self.activeJob then return end

  self.driver = self.driver or CreateFrame("Frame")
  self.activeJob = table.remove(self.queue, 1)
  self.driver:SetScript("OnUpdate", function(f)
    local cur = DownlinkCodec.activeJob
    if not cur then
      f:SetScript("OnUpdate", nil)
      return
    end
    local budget = (ns.Core and ns.Core.BUDGET_MS) or DownlinkCodec.BUDGET_MS
    cur.deadline = nowMs() + budget
    local resumed, res = coroutine.resume(cur.co)
    if coroutine.status(cur.co) ~= "dead" then return end

    DownlinkCodec:ReleaseFontString(cur.fs)
    cur.fs = nil

    DownlinkCodec.activeJob = nil
    if #DownlinkCodec.queue > 0 then
      DownlinkCodec.activeJob = table.remove(DownlinkCodec.queue, 1)
    else
      f:SetScript("OnUpdate", nil)
    end

    if not resumed then
      cur.cb({ status = "error", err = "bad_header" })
    else
      cur.cb(res)
    end
  end)
end

-- Fail-closed REPLY chunk reassembler keyed by messageId.
-- Caps messages at 16 chunks, prunes partial buffers after 150 s (PENDING_TIMEOUT),
-- discards partial state on any out-of-order chunk or verification error, and
-- supports an optional `onChunk` callback while delivering concatenated text on FIN = 1.
function DownlinkCodec.NewReassembler(opts)
  opts = opts or {}
  local r = {
    maxChunks = opts.maxChunks or DownlinkCodec.MAX_CHUNKS,
    timeout = opts.timeout or DownlinkCodec.PENDING_TIMEOUT,
    now = opts.now or function() return GetTime and GetTime() or (time and time() or 0) end,
    onChunk = opts.onChunk,
    pending = {},
  }

  function r:Prune(nowSec)
    local t = nowSec or self.now()
    local expired = {}
    for mid, buf in pairs(self.pending) do
      if t - buf.updatedAt > self.timeout then
        expired[#expired + 1] = mid
        self.pending[mid] = nil
      end
    end
    return expired
  end

  function r:PendingCount()
    local n = 0
    for _ in pairs(self.pending) do n = n + 1 end
    return n
  end

  function r:ExportPending()
    local nowSec = self.now()
    self:Prune(nowSec)
    local out = {}
    local count = 0
    for mid, buf in pairs(self.pending) do
      local partsCopy = {}
      for i = 1, #buf.parts do partsCopy[i] = buf.parts[i] end
      out[tostring(mid)] = {
        messageId = buf.messageId,
        id = buf.id,
        gen = buf.gen,
        parts = partsCopy,
        nextSeq = buf.nextSeq,
        age = math.max(0, nowSec - (buf.updatedAt or nowSec)),
      }
      count = count + 1
    end
    if count == 0 then return nil end
    return out
  end

  function r:ImportPending(saved)
    if type(saved) ~= "table" then return 0 end
    local nowSec = self.now()
    local loaded = 0
    for _, rec in pairs(saved) do
      if type(rec) == "table" and type(rec.messageId) == "number" and type(rec.parts) == "table" then
        local nextSeq = tonumber(rec.nextSeq)
        local age = tonumber(rec.age) or 0
        if nextSeq and nextSeq >= 1 and nextSeq <= self.maxChunks and #rec.parts == nextSeq
          and age >= 0 and age <= self.timeout
        then
          local partsCopy = {}
          local valid = true
          for i = 1, nextSeq do
            if type(rec.parts[i]) ~= "string" then
              valid = false
              break
            end
            partsCopy[i] = rec.parts[i]
          end
          if valid then
            self.pending[rec.messageId] = {
              messageId = rec.messageId,
              id = rec.id,
              gen = rec.gen,
              parts = partsCopy,
              nextSeq = nextSeq,
              startedAt = nowSec - age,
              updatedAt = nowSec - age,
            }
            loaded = loaded + 1
          end
        end
      end
    end
    return loaded
  end

  function r:Fail(messageId, err)
    if messageId ~= nil then
      self.pending[messageId] = nil
    end
    return { status = "error", err = err or "failed", messageId = messageId }
  end

  function r:AbortPending(err)
    local dropped = {}
    for mid in pairs(self.pending) do
      dropped[#dropped + 1] = mid
      self.pending[mid] = nil
    end
    return { status = "error", err = err or "slot_error", dropped = dropped }
  end

  function r:Push(frame)
    local nowSec = self.now()
    self:Prune(nowSec)

    if type(frame) ~= "table" or frame.type ~= DownlinkCodec.TYPE_REPLY then
      return { status = "error", err = "not_reply" }
    end

    local mid = frame.messageId
    local payload = frame.payload
    if type(mid) ~= "number" or type(frame.seq) ~= "number"
      or type(payload) ~= "table" or type(payload.text) ~= "string"
    then
      if mid ~= nil then self.pending[mid] = nil end
      return { status = "error", err = "invalid_reply", messageId = mid }
    end

    local buf = self.pending[mid]
    local expected = buf and buf.nextSeq or 0
    if frame.seq ~= expected then
      self.pending[mid] = nil
      return {
        status = "error",
        err = "out_of_order",
        messageId = mid,
        expected = expected,
        got = frame.seq,
      }
    end

    local nextCount = frame.seq + 1
    if nextCount > self.maxChunks or (nextCount == self.maxChunks and not frame.fin) then
      self.pending[mid] = nil
      return {
        status = "error",
        err = "too_many_chunks",
        messageId = mid,
        maxChunks = self.maxChunks,
      }
    end

    if buf and buf.id ~= nil and payload.id ~= nil and payload.id ~= buf.id then
      self.pending[mid] = nil
      return { status = "error", err = "id_mismatch", messageId = mid }
    end

    if not buf then
      buf = {
        messageId = mid,
        id = payload.id,
        gen = payload.gen,
        parts = {},
        nextSeq = 0,
        startedAt = nowSec,
        updatedAt = nowSec,
      }
      self.pending[mid] = buf
    end

    buf.parts[#buf.parts + 1] = payload.text
    buf.nextSeq = nextCount
    buf.updatedAt = nowSec

    if self.onChunk then
      self.onChunk({
        messageId = mid,
        seq = frame.seq,
        fin = frame.fin and true or false,
        id = buf.id,
        gen = buf.gen,
        text = payload.text,
        payload = payload,
      })
    end

    if not frame.fin then
      return {
        status = "partial",
        messageId = mid,
        seq = frame.seq,
        chunks = buf.nextSeq,
      }
    end

    self.pending[mid] = nil
    local reply = {}
    for k, v in pairs(payload) do reply[k] = v end
    reply.id = buf.id ~= nil and buf.id or payload.id
    if buf.gen ~= nil and reply.gen == nil then reply.gen = buf.gen end
    reply.text = table.concat(buf.parts)

    return {
      status = "complete",
      messageId = mid,
      chunks = buf.nextSeq,
      reply = reply,
    }
  end

  return r
end
