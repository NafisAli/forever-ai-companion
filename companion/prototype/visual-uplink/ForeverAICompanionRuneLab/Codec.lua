-- Self-contained FAIN framing + multi-beat envelope for the Rune Lab prototype.
-- Mirrored 1:1 from addon/ForeverAICompanion/Uplink.lua and uplink-proto.js so
-- every payload rendered in game decodes through the real companion/src/grid.js
-- parseFrame() + Adler-32 check.
local _, ns = ...

local Codec = {}
ns.Codec = Codec

Codec.MAGIC = "FAIN"
Codec.BEAT_HEADER = 5
Codec.V1_OVERHEAD = 12

local floor = math.floor

local function bigEndian(n, bytes)
  local out = {}
  for i = bytes, 1, -1 do
    out[i] = string.char(n % 256)
    n = floor(n / 256)
  end
  return table.concat(out)
end

function Codec.Adler32(s)
  local a, b = 1, 0
  for i = 1, #s do
    a = (a + s:byte(i)) % 65521
    b = (b + a) % 65521
  end
  return b * 65536 + a
end

function Codec.Compress(s)
  local dict, nextCode, width = {}, 256, 9
  for i = 0, 255 do dict[string.char(i)] = i end
  local out, acc, nbits = {}, 0, 0
  local function emit(code)
    acc = acc * (2 ^ width) + code
    nbits = nbits + width
    while nbits >= 8 do
      nbits = nbits - 8
      local byte = floor(acc / (2 ^ nbits))
      out[#out + 1] = string.char(byte)
      acc = acc - byte * (2 ^ nbits)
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
        if nextCode > (2 ^ width) and width < 16 then width = width + 1 end
      end
      w = c
    end
  end
  if w ~= "" then emit(dict[w]) end
  if nbits > 0 then out[#out + 1] = string.char(acc * (2 ^ (8 - nbits))) end
  return table.concat(out)
end

function Codec.Frame(payload, forceV1)
  local checksum = bigEndian(Codec.Adler32(payload), 4)
  if not forceV1 then
    local compressed = Codec.Compress(payload)
    if #compressed + 3 < #payload then
      return Codec.MAGIC .. string.char(2) .. bigEndian(#compressed, 3) .. bigEndian(#payload, 3)
        .. compressed .. checksum
    end
  end
  return Codec.MAGIC .. string.char(1) .. bigEndian(#payload, 3) .. payload .. checksum
end

function Codec.BeatFrame(id, index, count, chunk)
  local body = string.char(0x1E, 0x42, id % 256, index % 256, count % 256) .. chunk
  return Codec.Frame(body, true)
end
