-- Minimal JSON encoder (WoW has none built in).
-- Defensive: any value that cannot be encoded (for example a Midnight
-- "secret value" that errors on comparison or string operations) becomes
-- null instead of breaking the whole document.
local _, ns = ...

local Json = {}
ns.Json = Json

local ESC = {
  ['"'] = '\\"', ['\\'] = '\\\\', ['\b'] = '\\b', ['\f'] = '\\f',
  ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t',
}

local function encodeString(s)
  local out = s:gsub('[%c"\\]', function(c)
    return ESC[c] or string.format("\\u%04x", c:byte())
  end)
  return '"' .. out .. '"'
end

local function encodeNumber(n)
  if n ~= n or n == math.huge or n == -math.huge then return "null" end
  if n % 1 == 0 and n > -1e15 and n < 1e15 then
    -- WoW's Lua 5.1 on Windows refuses %d past 32 bits (section hashes reach
    -- 2^32): %.0f writes those whole numbers exactly.
    if n >= -2147483648 and n < 2147483648 then return string.format("%d", n) end
    return string.format("%.0f", n)
  end
  local s = string.format("%.2f", n)
  s = s:gsub("0+$", "")
  s = s:gsub("%.$", "")
  return s
end

local function isArray(t)
  local n = #t
  if n == 0 then return next(t) == nil end
  for k in pairs(t) do
    if type(k) ~= "number" or k < 1 or k > n or k % 1 ~= 0 then return false end
  end
  return true
end

local function isSecret(v)
  if not issecretvalue then return false end
  local ok, secret = pcall(issecretvalue, v)
  return not ok or secret
end

local encode

local function encodeTable(t, depth)
  local parts = {}
  if isArray(t) then
    for i = 1, #t do parts[i] = encode(t[i], depth + 1) end
    return "[" .. table.concat(parts, ",") .. "]"
  end
  local keys = {}
  for k in pairs(t) do
    if type(k) == "string" and not isSecret(k) then keys[#keys + 1] = k end
  end
  table.sort(keys)
  for _, k in ipairs(keys) do
    parts[#parts + 1] = encodeString(k) .. ":" .. encode(t[k], depth + 1)
  end
  return "{" .. table.concat(parts, ",") .. "}"
end

encode = function(v, depth)
  if isSecret(v) then return "null" end
  local t = type(v)
  local fn
  if t == "nil" then return "null"
  elseif t == "boolean" then return v and "true" or "false"
  elseif t == "number" then fn = encodeNumber
  elseif t == "string" then fn = encodeString
  elseif t == "table" and depth <= 20 then
    local ok, out = pcall(encodeTable, v, depth)
    return ok and out or "null"
  else
    return "null"
  end
  local ok, out = pcall(fn, v)
  return ok and out or "null"
end

function Json.Encode(v)
  return encode(v, 0)
end

-- Adler-32 of a string (used to tell whether a section changed).
function Json.Hash(s)
  local a, b = 1, 0
  for i = 1, #s do
    a = (a + s:byte(i)) % 65521
    b = (b + a) % 65521
  end
  return b * 65536 + a
end

-- Cooperative pure-Lua JSON decoder (strictly Lua 5.1 safe, never loadstring).
-- Yields via optional `step()` every ~512 tokens so it shares Core's frame budget.
-- Returns `value, nil` on success (value may be nil for JSON `null`), or
-- `nil, errMsg` on malformed JSON.
local floor, char = math.floor, string.char
local DECODE_MAX_DEPTH = 64
local DECODE_YIELD_INTERVAL = 512

local UNESC = {
  ['"'] = '"', ['\\'] = '\\', ['/'] = '/',
  b = '\b', f = '\f', n = '\n', r = '\r', t = '\t',
}

local function utf8Encode(cp)
  if cp < 0x80 then
    return char(cp)
  elseif cp < 0x800 then
    return char(0xC0 + floor(cp / 64), 0x80 + (cp % 64))
  elseif cp < 0x10000 then
    return char(
      0xE0 + floor(cp / 4096),
      0x80 + (floor(cp / 64) % 64),
      0x80 + (cp % 64)
    )
  else
    return char(
      0xF0 + floor(cp / 262144),
      0x80 + (floor(cp / 4096) % 64),
      0x80 + (floor(cp / 64) % 64),
      0x80 + (cp % 64)
    )
  end
end

function Json.Decode(str, step)
  if type(str) ~= "string" then return nil, "expected string" end
  local len = #str
  local pos = 1
  local tokens = 0

  local function tick()
    tokens = tokens + 1
    if step and tokens % DECODE_YIELD_INTERVAL == 0 then step() end
  end

  local function skipWs()
    local _, e = str:find("^[ \t\r\n]+", pos)
    if e then pos = e + 1 end
  end

  local function parseHex4(at)
    if at + 3 > len then return nil end
    local h = str:sub(at, at + 3)
    if not h:find("^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$") then return nil end
    return tonumber(h, 16)
  end

  local function parseString()
    tick()
    pos = pos + 1 -- skip opening '"'
    local parts
    local segStart = pos
    local scan = pos
    while scan <= len do
      local j = str:find('["\\%c]', scan)
      if not j then return nil, "unterminated string" end
      local b = str:byte(j)
      if b == 34 then -- '"'
        pos = j + 1
        if not parts then return str:sub(segStart, j - 1), nil end
        if j > segStart then parts[#parts + 1] = str:sub(segStart, j - 1) end
        return table.concat(parts), nil
      elseif b == 92 then -- '\'
        parts = parts or {}
        if j > segStart then parts[#parts + 1] = str:sub(segStart, j - 1) end
        if j >= len then return nil, "unterminated escape sequence" end
        local esc = str:sub(j + 1, j + 1)
        local rep = UNESC[esc]
        if rep then
          parts[#parts + 1] = rep
          segStart = j + 2
          scan = j + 2
        elseif esc == "u" then
          local cp = parseHex4(j + 2)
          if not cp then return nil, "invalid \\u escape at position " .. j end
          local after = j + 6
          if cp >= 0xD800 and cp <= 0xDBFF then
            if str:sub(after, after + 1) ~= "\\u" then
              return nil, "missing low surrogate at position " .. j
            end
            local low = parseHex4(after + 2)
            if not low or low < 0xDC00 or low > 0xDFFF then
              return nil, "invalid low surrogate at position " .. after
            end
            cp = 0x10000 + (cp - 0xD800) * 1024 + (low - 0xDC00)
            after = after + 6
          elseif cp >= 0xDC00 and cp <= 0xDFFF then
            return nil, "unexpected low surrogate at position " .. j
          end
          parts[#parts + 1] = utf8Encode(cp)
          segStart = after
          scan = after
        else
          return nil, "invalid escape '\\" .. esc .. "' at position " .. j
        end
        tick()
      elseif b < 32 then
        return nil, "unescaped control character at position " .. j
      else
        -- 0x7F (DEL) is permitted inside JSON strings
        scan = j + 1
      end
    end
    return nil, "unterminated string"
  end

  local function parseNumber()
    tick()
    local start = pos
    if str:byte(pos) == 45 then pos = pos + 1 end -- '-'
    local b = str:byte(pos)
    if not b then return nil, "invalid number at position " .. start end
    if b == 48 then -- '0'
      pos = pos + 1
      local nb = str:byte(pos)
      if nb and nb >= 48 and nb <= 57 then
        return nil, "leading zero in number at position " .. start
      end
    elseif b >= 49 and b <= 57 then -- '1'..'9'
      local _, e = str:find("^[0-9]+", pos)
      pos = e + 1
    else
      return nil, "invalid number at position " .. start
    end
    if str:byte(pos) == 46 then -- '.'
      pos = pos + 1
      local _, e = str:find("^[0-9]+", pos)
      if not e then return nil, "missing fraction digits at position " .. start end
      pos = e + 1
    end
    local eb = str:byte(pos)
    if eb == 101 or eb == 69 then -- 'e' or 'E'
      pos = pos + 1
      local sb = str:byte(pos)
      if sb == 43 or sb == 45 then pos = pos + 1 end -- '+' or '-'
      local _, e = str:find("^[0-9]+", pos)
      if not e then return nil, "missing exponent digits at position " .. start end
      pos = e + 1
    end
    local num = tonumber(str:sub(start, pos - 1))
    if not num then return nil, "invalid number at position " .. start end
    return num, nil
  end

  local parseValue

  local function parseArray(depth)
    if depth > DECODE_MAX_DEPTH then return nil, "maximum nesting depth exceeded" end
    tick()
    pos = pos + 1 -- skip '['
    skipWs()
    local arr = {}
    if str:byte(pos) == 93 then -- ']'
      pos = pos + 1
      return arr, nil
    end
    local n = 0
    while true do
      local val, err = parseValue(depth + 1)
      if err then return nil, err end
      n = n + 1
      arr[n] = val
      skipWs()
      local b = str:byte(pos)
      if b == 93 then -- ']'
        pos = pos + 1
        return arr, nil
      elseif b == 44 then -- ','
        pos = pos + 1
        skipWs()
      else
        return nil, "expected ',' or ']' at position " .. pos
      end
    end
  end

  local function parseObject(depth)
    if depth > DECODE_MAX_DEPTH then return nil, "maximum nesting depth exceeded" end
    tick()
    pos = pos + 1 -- skip '{'
    skipWs()
    local obj = {}
    if str:byte(pos) == 125 then -- '}'
      pos = pos + 1
      return obj, nil
    end
    while true do
      if str:byte(pos) ~= 34 then -- '"'
        return nil, "expected string key at position " .. pos
      end
      local key, kerr = parseString()
      if kerr then return nil, kerr end
      skipWs()
      if str:byte(pos) ~= 58 then -- ':'
        return nil, "expected ':' at position " .. pos
      end
      pos = pos + 1
      skipWs()
      local val, verr = parseValue(depth + 1)
      if verr then return nil, verr end
      obj[key] = val
      skipWs()
      local b = str:byte(pos)
      if b == 125 then -- '}'
        pos = pos + 1
        return obj, nil
      elseif b == 44 then -- ','
        pos = pos + 1
        skipWs()
      else
        return nil, "expected ',' or '}' at position " .. pos
      end
    end
  end

  parseValue = function(depth)
    skipWs()
    if pos > len then return nil, "unexpected end of input" end
    local b = str:byte(pos)
    if b == 34 then -- '"'
      return parseString()
    elseif b == 123 then -- '{'
      return parseObject(depth)
    elseif b == 91 then -- '['
      return parseArray(depth)
    elseif b == 116 then -- 't'
      if str:sub(pos, pos + 3) == "true" then
        tick()
        pos = pos + 4
        return true, nil
      end
      return nil, "invalid token at position " .. pos
    elseif b == 102 then -- 'f'
      if str:sub(pos, pos + 4) == "false" then
        tick()
        pos = pos + 5
        return false, nil
      end
      return nil, "invalid token at position " .. pos
    elseif b == 110 then -- 'n'
      if str:sub(pos, pos + 3) == "null" then
        tick()
        pos = pos + 4
        return nil, nil
      end
      return nil, "invalid token at position " .. pos
    elseif b == 45 or (b >= 48 and b <= 57) then -- '-' or '0'..'9'
      return parseNumber()
    end
    return nil, "unexpected character at position " .. pos
  end

  local val, err = parseValue(0)
  if err then return nil, err end
  skipWs()
  if pos <= len then
    return nil, "trailing characters at position " .. pos
  end
  return val, nil
end
