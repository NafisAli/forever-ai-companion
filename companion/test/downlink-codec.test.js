// End-to-end tests for shared downlink/codec.js, Metric Font Downlink framing
// (downlink/frame.js), cooperative Lua Json.Decode, and transport/DownlinkCodec.lua
// decoder/reassembler via fengari.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adler32, lzwCompress, lzwDecompress } from '../src/downlink/codec.js';
import { adler32 as gridAdler32, lzwDecompress as gridLzwDecompress } from '../src/grid.js';
import {
  CP_CAL_0,
  CP_CAL_255,
  CP_SENTINEL_A,
  DATA_CP_END,
  DATA_CP_START,
  FLAG_COMPRESSED,
  FLAG_FIN,
  FRAME_TYPE,
  HARD_WIRE_CAP,
  HEADER_SIZE,
  MAGIC,
  MAX_CHUNKS,
  MAX_RAW_LEN,
  MAX_SLOT_BYTES,
  METRIC_BASE,
  METRIC_STEP,
  PROTOCOL_VERSION,
  SOFT_WIRE_CAP,
  UNITS_PER_EM,
  buildMetricFont,
  buildSentinelFont,
  encodeFrames,
  tokenizeWoWText,
  validateMetricFont,
} from '../src/downlink/frame.js';
import { runLua } from './helpers.js';

const ADDON_FILES = ['Json.lua', 'Uplink.lua', 'transport/DownlinkCodec.lua'];

const LUA_HELPERS = `
local function fromHex(hex)
  return (hex:gsub("..", function(cc) return string.char(tonumber(cc, 16)) end))
end
local function toHex(s)
  return (s:gsub(".", function(c) return string.format("%02x", c:byte()) end))
end
local function decodeUtf8First(s)
  local b1 = s:byte(1)
  if not b1 then return 0 end
  if b1 < 0x80 then return b1 end
  if b1 < 0xE0 then
    return (b1 - 0xC0) * 64 + (s:byte(2) - 0x80)
  end
  return (b1 - 0xE0) * 4096 + (s:byte(2) - 0x80) * 64 + (s:byte(3) - 0x80)
end
`;

// Builds a WoW-like advance map string ("cp=aw;...") from a validated Metric Font.
function serializeAdvances(ttfBuf) {
  const info = validateMetricFont(ttfBuf);
  const parts = [];
  for (const [cp, aw] of info.advances.entries()) {
    parts.push(`${cp}=${aw}`);
  }
  return parts.join(';');
}

// Simulates WoW's FontString measurement of "<cp>A" at size 128 with integer
// physical pixel quantization at the given vertical resolution (e.g., 768p, 1080p).
// At 768p, ADR 0001 documents 120 * step / 2048 physical pixels per step
// (3.75 px/step for step = 64 FUnits).
function luaQuantizedMeasurePrelude(physHeight = 768, jitterPx = 0) {
  const physPerEm = 120 * (physHeight / 768);
  return `
local ADV = {}
for cp, aw in ADVANCES:gmatch("(%d+)=(%d+)") do
  ADV[tonumber(cp)] = tonumber(aw)
end
local A_AW = ADV[${CP_SENTINEL_A}] or 1024
local PHYS_PER_EM = ${physPerEm}
local JITTER = ${jitterPx}
local function simMeasurePair(cp)
  local aw = ADV[cp]
  if not aw then return 0 end
  local rawPx = (aw + A_AW) * PHYS_PER_EM / ${UNITS_PER_EM}
  local qPx = math.floor(rawPx + 0.5)
  if JITTER ~= 0 then
    qPx = qPx + (((cp % 3) - 1) * JITTER)
  end
  -- Convert quantized physical pixels back to WoW UI units (size 128 on WorldFrame).
  return qPx * (128 / PHYS_PER_EM)
end
`;
}

// ---------------------------------------------------------------------------
// 1. Shared codec.js symmetry with Uplink.lua & DownlinkCodec.lua
// ---------------------------------------------------------------------------

test('codec.js exports match grid.js re-exports', () => {
  assert.equal(gridAdler32, adler32);
  assert.equal(gridLzwDecompress, lzwDecompress);
});

test('codec.js Adler-32 matches Uplink.Adler32, Json.Hash, and DownlinkCodec.Adler32', () => {
  const samples = [
    Buffer.alloc(0),
    Buffer.from('FAIC', 'ascii'),
    Buffer.from('{"id":"1","text":"¡Hola Azeroth! Ümläut 日本語"}', 'utf8'),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
    Buffer.from('Thunderfury, Blessed Blade of the Windseeker! '.repeat(250), 'utf8'),
  ];
  for (const buf of samples) {
    const expected = adler32(buf);
    const out = runLua(`
      ${LUA_HELPERS}
      local s = fromHex(HEX)
      RESULT = string.format("%d,%d,%.0f", ns.Uplink.Adler32(s), ns.Json.Hash(s), ns.DownlinkCodec.Adler32(s))
    `, { HEX: buf.toString('hex') }, ADDON_FILES);
    const [uplink, jsonHash, downlink] = out.split(',').map(Number);
    // fengari runs Lua 5.3 with 32-bit signed integers, so integer-typed
    // Uplink.Adler32/Json.Hash wrap at 2^31; DownlinkCodec.Adler32 uses float
    // arithmetic (65536.0) and matches uint32 directly in both Lua 5.1 & 5.3.
    assert.equal(uplink >>> 0, expected);
    assert.equal(jsonHash >>> 0, expected);
    assert.equal(downlink, expected);
  }
});

test('codec.js LZW is byte-for-byte symmetric with Uplink.Compress and DownlinkCodec.LzwDecompress', () => {
  // UTF-8 / JSON payloads (0x20..0xFF) tested symmetrically across both
  // Uplink.Compress (Lua -> JS) and codec.js lzwCompress (JS -> Lua).
  const symmetricSamples = [
    Buffer.alloc(0),
    Buffer.from('a'),
    Buffer.from('abababababababababab'), // exercises KwKwK (code === dict.length)
    Buffer.from('aaaaa'.repeat(500)),
    Buffer.from(Array.from({ length: 224 }, (_, i) => i + 32)), // all non-control bytes 0x20..0xFF
    Buffer.from(JSON.stringify({
      id: 'req-99',
      items: Array.from({ length: 120 }, (_, i) => ({
        name: `Quest Item #${i} in Stranglethorn Vale`,
        desc: 'Collect 10 Raptor Heads and return to Hemet Nesingwary.',
        n: i * 17,
      })),
    }), 'utf8'), // large enough to transition past 9 -> 10 -> 11+ bit widths
  ];

  for (const raw of symmetricSamples) {
    const jsComp = lzwCompress(raw);
    assert.deepEqual(lzwDecompress(jsComp, raw.length), raw);

    const out = runLua(`
      ${LUA_HELPERS}
      local raw = fromHex(RAW_HEX)
      local jsComp = fromHex(JS_COMP_HEX)
      local luaComp = ns.Uplink.Compress(raw)
      local luaDecomp, err = ns.DownlinkCodec.LzwDecompress(jsComp, #raw)
      assert(not err, "Lua LzwDecompress failed: " .. tostring(err))
      RESULT = toHex(luaComp) .. "|" .. toHex(luaDecomp)
    `, {
      RAW_HEX: raw.toString('hex'),
      JS_COMP_HEX: jsComp.toString('hex'),
    }, ADDON_FILES);

    const [luaCompHex, luaDecompHex] = out.split('|');
    assert.equal(luaCompHex, jsComp.toString('hex'), 'JS lzwCompress and Lua Uplink.Compress must produce identical bytes');
    assert.equal(luaDecompHex, raw.toString('hex'), 'Lua DownlinkCodec.LzwDecompress must recover exact bytes');
    assert.deepEqual(lzwDecompress(Buffer.from(luaCompHex, 'hex'), raw.length), raw);
  }

  // Full 0x00..0xFF binary round-trip: JS lzwCompress -> Lua DownlinkCodec.LzwDecompress
  // (DownlinkCodec uses integer-indexed dictionary tables so all 256 byte values
  // round-trip cleanly even under fengari 0.1.4).
  const all256 = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const comp256 = lzwCompress(all256);
  assert.deepEqual(lzwDecompress(comp256, all256.length), all256);
  const decomp256Hex = runLua(`
    ${LUA_HELPERS}
    local d, err = ns.DownlinkCodec.LzwDecompress(fromHex(COMP_HEX), 256)
    assert(not err, "Lua LzwDecompress 0..255 failed: " .. tostring(err))
    RESULT = toHex(d)
  `, { COMP_HEX: comp256.toString('hex') }, ADDON_FILES);
  assert.equal(decomp256Hex, all256.toString('hex'));
});

// ---------------------------------------------------------------------------
// 2. downlink-frame.js Metric Font, Sentinel Font, framing & splitting
// ---------------------------------------------------------------------------

test('buildSentinelFont produces a pure deterministic valid Metric Font with calibration glyphs only', () => {
  const s1 = buildSentinelFont();
  const s2 = buildSentinelFont();
  assert.ok(Buffer.isBuffer(s1));
  assert.ok(s1.equals(s2), 'buildSentinelFont must be deterministic');
  assert.ok(s1.length < 1200, `sentinel font should stay compact, got ${s1.length} bytes`);

  const info = validateMetricFont(s1);
  assert.equal(info.isSentinel, true);
  assert.equal(info.bytes.length, 0);
  assert.equal(info.unitsPerEm, UNITS_PER_EM);
  assert.equal(info.numGlyphs, 5); // .notdef + space + A + E005 + E006
  assert.equal(info.advances.get(CP_CAL_0), METRIC_BASE);
  assert.equal(info.advances.get(CP_CAL_255), METRIC_BASE + 255 * METRIC_STEP);
  assert.ok(info.maxAdvanceWidth <= 16576);
});

test('Metric Font encodes and validates all 256 byte values cleanly inside PUA', () => {
  const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const ttf = buildMetricFont(allBytes, { familyName: 'FAICAll256' });
  const info = validateMetricFont(ttf);
  assert.equal(info.isSentinel, false);
  assert.deepEqual(info.bytes, allBytes);
  assert.ok(info.maxAdvanceWidth === 16576, 'max advanceWidth must be 256 + 255*64 = 16576');
  for (const cp of info.advances.keys()) {
    if (cp >= 0xE010) {
      assert.ok(cp >= DATA_CP_START && cp <= DATA_CP_END);
    }
  }
});

test('validateMetricFont rejects corrupted TTF checksums and truncated buffers', () => {
  const valid = buildSentinelFont();
  assert.throws(() => validateMetricFont(Buffer.alloc(0)), /too small/i);
  const bad = Buffer.from(valid);
  bad[bad.length - 1] ^= 0x01;
  assert.throws(() => validateMetricFont(bad), /checksum/i);
});

test('encodeFrames selects uncompressed vs LZW-compressed per frame strictly when smaller', () => {
  // Short non-repetitive payload: LZW output >= raw -> COMPRESSED must be 0.
  const tiny = encodeFrames(FRAME_TYPE.CONTROL, { kind: 'ack', id: '9', ts: 1 }, { messageId: 0xFFFFFFFF });
  assert.equal(tiny.length, 1);
  assert.equal(tiny[0].meta.compressed, false);
  assert.equal(tiny[0].meta.flags, FLAG_FIN);
  assert.equal(tiny[0].meta.messageId, 0xFFFFFFFF);
  assert.equal(tiny[0].meta.wireLen, tiny[0].meta.rawLen);
  assert.deepEqual(validateMetricFont(tiny[0].ttf).bytes, tiny[0].bytes);

  // Repetitive payload: LZW is strictly smaller -> COMPRESSED must be 1.
  const largeText = 'Go to Stranglethorn Vale and complete Tiger Mastery. '.repeat(40);
  const comp = encodeFrames(FRAME_TYPE.REPLY, {
    id: '42',
    gen: 3,
    text: largeText,
    ok: true,
    tokens: { i: 500, c: 200, o: 120 },
  }, { messageId: 7 });
  assert.equal(comp.length, 1);
  assert.equal(comp[0].meta.compressed, true);
  assert.equal(comp[0].meta.flags, FLAG_COMPRESSED | FLAG_FIN);
  assert.ok(comp[0].meta.wireLen < comp[0].meta.rawLen);
  assert.deepEqual(validateMetricFont(comp[0].ttf).bytes, comp[0].bytes);
});

test('encodeFrames enforces soft/hard wire limits, rawLen cap, and maxChunks cap', () => {
  assert.throws(
    () => encodeFrames(FRAME_TYPE.CONTROL, { kind: 'status', state: 'ready' }, { maxWireLen: HARD_WIRE_CAP + 1 }),
    /maxWireLen/,
  );
  assert.throws(
    () => encodeFrames(FRAME_TYPE.CONTROL, { kind: 'status', state: 'ready' }, { maxRawLen: MAX_RAW_LEN + 1 }),
    /maxRawLen/,
  );
  assert.throws(
    () => encodeFrames(FRAME_TYPE.CONTROL, { kind: 'status', state: 'ready' }, { maxChunks: MAX_CHUNKS + 1 }),
    /maxChunks/,
  );
  assert.throws(
    () => buildMetricFont(Buffer.alloc(MAX_SLOT_BYTES + 1)),
    /PUA slot ceiling/,
  );

  // Oversized CONTROL frame cannot split -> throws.
  assert.throws(
    () => encodeFrames(FRAME_TYPE.CONTROL, { kind: 'status', detail: 'x'.repeat(200) }, { maxWireLen: 80, compress: false }),
    /exceeds limits/,
  );

  // Oversized REPLY exceeding 16 chunks -> throws.
  assert.throws(
    () => encodeFrames(FRAME_TYPE.REPLY, { id: 'big', text: 'abcdefghij'.repeat(200), ok: true }, {
      maxWireLen: 60,
      compress: false,
      maxChunks: MAX_CHUNKS,
    }),
    /maximum of 16 chunks/,
  );

  // Hard PUA ceiling frame (wireLen == HARD_WIRE_CAP) fits strictly inside U+E010..U+F7FF.
  const exactRawLen = HARD_WIRE_CAP - JSON.stringify({ kind: 's', d: '' }).length;
  const maxFrames = encodeFrames(
    FRAME_TYPE.CONTROL,
    { kind: 's', d: 'A'.repeat(exactRawLen) },
    { maxWireLen: HARD_WIRE_CAP, compress: false },
  );
  assert.equal(maxFrames.length, 1);
  assert.equal(maxFrames[0].meta.wireLen, HARD_WIRE_CAP);
  assert.equal(maxFrames[0].bytes.length, MAX_SLOT_BYTES);
  const validated = validateMetricFont(maxFrames[0].ttf);
  assert.deepEqual(validated.bytes, maxFrames[0].bytes);
  assert.equal(validated.advances.has(DATA_CP_END), true);
  assert.equal(validated.advances.has(DATA_CP_END + 1), false);

  // Soft cap default is 6,000 bytes.
  assert.equal(SOFT_WIRE_CAP, 6000);
});

test('multi-chunk REPLY splits respect UTF-8 codepoints and never bisect WoW escape sequences', () => {
  const escapes = [
    '|cffa335ee|Hitem:19019::::::::60:::::|h[Thunderfury, Blessed Blade of the Windseeker]|h|r',
    '|cff00ff00Green text|r',
    '|TInterface\\Icons\\INV_Misc_Coin_01:14:14|t',
    '||cffff0000not-a-color||',
    'Español: áéíóúñ · Deutsch: äöüß · 日本語 · 🗡️⚔️🛡️',
  ];
  const atoms = tokenizeWoWText(escapes.join(' '));
  assert.equal(atoms.join(''), escapes.join(' '));
  assert.ok(atoms.includes('|cffa335ee'));
  assert.ok(atoms.includes('|Hitem:19019::::::::60:::::|h[Thunderfury, Blessed Blade of the Windseeker]|h'));
  assert.ok(atoms.includes('|r'));
  assert.ok(atoms.includes('|TInterface\\Icons\\INV_Misc_Coin_01:14:14|t'));
  assert.ok(atoms.includes('||'));
  assert.ok(atoms.includes('🗡'));

  const fullText = Array.from({ length: 6 }, (_, i) => `Turn ${i}: ${escapes.join(' ')} `).join('\n');
  const frames = encodeFrames(FRAME_TYPE.REPLY, {
    id: 'req-esc',
    gen: 5,
    text: fullText,
    ok: true,
    tokens: { i: 1200, c: 800, o: 345 },
    skipped: false,
    resync: 1700000000,
  }, { messageId: 101, maxWireLen: 260, compress: false });

  assert.ok(frames.length >= 4 && frames.length <= MAX_CHUNKS, `expected 4..16 chunks, got ${frames.length}`);

  let joined = '';
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const isLast = i === frames.length - 1;
    assert.equal(f.meta.seq, i);
    assert.equal(f.meta.fin, isLast);
    assert.equal(f.meta.messageId, 101);
    assert.ok(f.meta.wireLen <= 260);

    const payloadJson = f.bytes.subarray(HEADER_SIZE, HEADER_SIZE + f.meta.wireLen).toString('utf8');
    const obj = JSON.parse(payloadJson);
    assert.equal(obj.id, 'req-esc');
    if (i === 0) assert.equal(obj.gen, 5);
    else assert.equal(obj.gen, undefined);

    if (isLast) {
      assert.equal(obj.ok, true);
      assert.deepEqual(obj.tokens, { i: 1200, c: 800, o: 345 });
      assert.equal(obj.skipped, false);
      assert.equal(obj.resync, 1700000000);
    } else {
      assert.equal(obj.ok, undefined);
      assert.equal(obj.tokens, undefined);
    }

    // Verify no lone UTF-16 surrogates (broken UTF-8 codepoint).
    assert.equal(Buffer.from(obj.text, 'utf8').toString('utf8'), obj.text);
    // Verify no bisected WoW escapes inside any chunk.
    const chunkText = obj.text;
    assert.equal((chunkText.match(/(?<!\|)\|H/g) || []).length * 2, (chunkText.match(/(?<!\|)\|h/g) || []).length,
      `chunk ${i} bisected |H..|h..|h`);
    assert.equal((chunkText.match(/(?<!\|)\|T/g) || []).length, (chunkText.match(/(?<!\|)\|t/g) || []).length,
      `chunk ${i} bisected |T..|t`);
    assert.ok(!/(?<!\|)\|c[0-9a-fA-F]{0,7}$/.test(chunkText), `chunk ${i} bisected |cAARRGGBB at end`);
    assert.ok(!/(?<!\|)\|$/.test(chunkText), `chunk ${i} ended on half of an escape sequence`);

    joined += chunkText;
  }
  assert.equal(joined, fullText);
});

// ---------------------------------------------------------------------------
// 3. Pure-Lua cooperative Json.Decode
// ---------------------------------------------------------------------------

test('Json.Decode handles all JSON types, escapes, surrogate pairs, and cooperative step()', () => {
  const doc = {
    str: 'Quotes "here" \\ slash / \b\f\n\r\t UTF-8: áéíóú 日本語',
    emoji: '🗡️',
    nums: [0, -0, 42, -17, 3.14159, 1.5e3, -2.5e-2],
    bools: [true, false],
    emptyObj: {},
    emptyArr: [],
    nested: { a: { b: [1, null, 3] } },
    nullVal: null,
  };
  // Include explicit \uXXXX and surrogate pair escapes in the JSON text.
  const jsonText = JSON.stringify(doc)
    .replace('🗡', '\\uD83D\\uDDE1')
    .replace('á', '\\u00e1');

  const out = runLua(`
    local steps = 0
    local v, err = ns.Json.Decode(INPUT, function() steps = steps + 1 end)
    assert(err == nil, "decode failed: " .. tostring(err))
    assert(v.str == EXPECTED_STR, "str mismatch")
    assert(v.emoji == EXPECTED_EMOJI, "surrogate pair mismatch")
    assert(v.nums[1] == 0 and v.nums[3] == 42 and v.nums[4] == -17)
    assert(math.abs(v.nums[5] - 3.14159) < 1e-9)
    assert(v.nums[6] == 1500 and math.abs(v.nums[7] - (-0.025)) < 1e-9)
    assert(v.bools[1] == true and v.bools[2] == false)
    assert(next(v.emptyObj) == nil and #v.emptyArr == 0)
    assert(v.nested.a.b[1] == 1 and v.nested.a.b[2] == nil and v.nested.a.b[3] == 3)
    assert(v.nullVal == nil)

    -- Root null and false return nil/false with err == nil.
    local nv, nerr = ns.Json.Decode("  null  ")
    assert(nv == nil and nerr == nil)
    local fv, ferr = ns.Json.Decode("false")
    assert(fv == false and ferr == nil)

    -- Large array triggers step() every ~512 tokens.
    local big = {}
    for i = 1, 1200 do big[i] = i end
    local bigSteps = 0
    local bv, berr = ns.Json.Decode(ns.Json.Encode(big), function() bigSteps = bigSteps + 1 end)
    assert(berr == nil and #bv == 1200 and bigSteps >= 2, "expected >= 2 yields, got " .. bigSteps)
    RESULT = "ok:" .. bigSteps
  `, {
    INPUT: jsonText,
    EXPECTED_STR: doc.str,
    EXPECTED_EMOJI: doc.emoji,
  }, ADDON_FILES);

  assert.match(out, /^ok:\d+$/);
});

test('Json.Decode rejects malformed JSON with clear error messages', () => {
  const badInputs = [
    '',
    '   ',
    '{',
    '{"a":1,}',
    '[1,2,]',
    '{"a" 1}',
    '{1:2}',
    '"unterminated',
    '"bad\\xescape"',
    '"bad\\u123"',
    '"lone high \\uD83D end"',
    '"lone low \\uDDE1 end"',
    '"bad pair \\uD83D\\u0041"',
    '"raw\nnewline"',
    '01',
    '1.',
    '1e',
    'true false',
    'undefined',
    '['.repeat(70) + ']'.repeat(70),
  ];

  for (const bad of badInputs) {
    const out = runLua(`
      local v, err = ns.Json.Decode(BAD)
      assert(v == nil and type(err) == "string" and #err > 0, "expected error for: " .. BAD)
      RESULT = err
    `, { BAD: bad }, ADDON_FILES);
    assert.ok(out.length > 0);
  }

  // Also test raw NUL byte (0x00) inside string via hex.
  const nulErr = runLua(`
    ${LUA_HELPERS}
    local v, err = ns.Json.Decode(fromHex("2261006222"))
    assert(v == nil and type(err) == "string" and #err > 0)
    RESULT = err
  `, {}, ADDON_FILES);
  assert.match(nulErr, /control character/i);
});

// ---------------------------------------------------------------------------
// 4. Full JS -> .ttf -> 768p/1080p quantization -> fengari DownlinkCodec.lua
// ---------------------------------------------------------------------------

for (const res of [768, 1080]) {
  test(`full JS -> .ttf -> ${res}p integer-pixel quantization -> Lua round-trip (single REPLY, multi-chunk REPLY, CONTROL, unknown type)`, () => {
    // A) Single-chunk compressed REPLY
    const singleReplyObj = {
      id: 'req-single-1',
      gen: 4,
      text: 'Head to |cffa335ee|Hitem:19019::::::::60:::::|h[Thunderfury]|h|r in Silithus! ' +
        'Quest guide: '.repeat(12) + 'Español: áéíóúñ · Deutsch: äöüß',
      ok: true,
      tokens: { i: 450, c: 300, o: 95 },
    };
    const [singleFrame] = encodeFrames(FRAME_TYPE.REPLY, singleReplyObj, { messageId: 10 });
    assert.equal(singleFrame.meta.compressed, true);

    const singleOut = runLua(`
      ${luaQuantizedMeasurePrelude(res)}
      local r = ns.DownlinkCodec.ReadMetricFont(simMeasurePair)
      assert(r.status == "ok", "decode error: " .. tostring(r.err))
      assert(r.frame.version == 1 and r.frame.type == 1 and r.frame.messageId == 10 and r.frame.seq == 0 and r.frame.fin == true)
      local reasm = ns.DownlinkCodec.NewReassembler()
      local out = reasm:Push(r.frame)
      assert(out.status == "complete" and out.chunks == 1)
      RESULT = ns.Json.Encode(out.reply)
    `, { ADVANCES: serializeAdvances(singleFrame.ttf) }, ADDON_FILES);
    assert.deepEqual(JSON.parse(singleOut), singleReplyObj);

    // B) Multi-chunk REPLY (with onChunk callback + concatenated delivery on FIN = 1)
    const multiText = [
      'Paragraph 1: |cff00ff00Bring Frost Resistance|r and |TInterface\\Icons\\INV_Potion_20:14:14|t. ',
      'Paragraph 2: |cffa335ee|Hitem:19019::::::::60:::::|h[Thunderfury, Blessed Blade of the Windseeker]|h|r ',
      'Paragraph 3: Español áéíóúñ, Deutsch äöüß, 日本語テスト, emoji 🗡️! ',
      'Paragraph 4: Final checklist with || literal pipes and stats.',
    ].join('\n');
    const multiFrames = encodeFrames(FRAME_TYPE.REPLY, {
      id: 'req-multi-2',
      gen: 9,
      text: multiText,
      ok: true,
      tokens: { i: 900, c: 400, o: 210 },
      resync: 1700001234,
    }, { messageId: 22, maxWireLen: 180, compress: false });
    assert.ok(multiFrames.length >= 3, `expected >= 3 chunks, got ${multiFrames.length}`);

    const advList = multiFrames.map((f) => serializeAdvances(f.ttf)).join('\n');
    const multiOut = runLua(`
      local PHYS_PER_EM = ${120 * (res / 768)}
      local seenChunks = 0
      local reasm = ns.DownlinkCodec.NewReassembler({
        onChunk = function(info)
          seenChunks = seenChunks + 1
          assert(info.messageId == 22 and info.id == "req-multi-2" and info.gen == 9)
        end,
      })
      local finalReply
      local idx = 0
      for line in (ADV_LIST .. "\\n"):gmatch("(.-)\\n") do
        if #line > 0 then
          idx = idx + 1
          local adv = {}
          for cp, aw in line:gmatch("(%d+)=(%d+)") do adv[tonumber(cp)] = tonumber(aw) end
          local aAw = adv[${CP_SENTINEL_A}] or 1024
          local function measure(cp)
            local aw = adv[cp]
            if not aw then return 0 end
            local qPx = math.floor(((aw + aAw) * PHYS_PER_EM / ${UNITS_PER_EM}) + 0.5)
            return qPx * (128 / PHYS_PER_EM)
          end
          local r = ns.DownlinkCodec.ReadMetricFont(measure)
          assert(r.status == "ok", "chunk " .. idx .. " failed: " .. tostring(r.err))
          local res = reasm:Push(r.frame)
          if idx < ${multiFrames.length} then
            assert(res.status == "partial", "expected partial at " .. idx)
          else
            assert(res.status == "complete", "expected complete at end")
            finalReply = res.reply
          end
        end
      end
      assert(seenChunks == ${multiFrames.length}, "onChunk count mismatch")
      assert(reasm:PendingCount() == 0)
      RESULT = ns.Json.Encode(finalReply)
    `, { ADV_LIST: advList }, ADDON_FILES);
    assert.deepEqual(JSON.parse(multiOut), {
      id: 'req-multi-2',
      gen: 9,
      text: multiText,
      ok: true,
      tokens: { i: 900, c: 400, o: 210 },
      resync: 1700001234,
    });

    // C) CONTROL frame (also exercises high-bit uint32 messageId > 2^31)
    const ctrlObj = {
      kind: 'status',
      gen: 9,
      ts: 1700005555,
      state: 'ready',
      detail: 'Connected',
      provider: 'anthropic',
    };
    const [ctrlFrame] = encodeFrames(FRAME_TYPE.CONTROL, ctrlObj, { messageId: 0xDEADBEEF });
    const ctrlOut = runLua(`
      ${luaQuantizedMeasurePrelude(res)}
      local r = ns.DownlinkCodec.ReadMetricFont(simMeasurePair)
      assert(r.status == "ok" and r.frame.type == 2 and r.frame.fin == true and r.frame.messageId == 3735928559)
      RESULT = ns.Json.Encode(r.frame.payload)
    `, { ADVANCES: serializeAdvances(ctrlFrame.ttf) }, ADDON_FILES);
    assert.deepEqual(JSON.parse(ctrlOut), ctrlObj);

    // D) Unknown future frame type (3..255) decoded cleanly without throwing
    const futureObj = { futureField: 'v2-feature', count: 3 };
    const [futureFrame] = encodeFrames(77, futureObj, { messageId: 44 });
    const futureOut = runLua(`
      ${luaQuantizedMeasurePrelude(res)}
      local r = ns.DownlinkCodec.ReadMetricFont(simMeasurePair)
      assert(r.status == "ok" and r.frame.type == 77 and r.frame.messageId == 44)
      RESULT = ns.Json.Encode(r.frame.payload)
    `, { ADVANCES: serializeAdvances(futureFrame.ttf) }, ADDON_FILES);
    assert.deepEqual(JSON.parse(futureOut), futureObj);
  });
}

// ---------------------------------------------------------------------------
// 5. Every error code & pre-decompression checksum ordering
// ---------------------------------------------------------------------------

test('DownlinkCodec reports every defined error code accurately', () => {
  const makeCustomFrame = ({
    magic = MAGIC,
    version = PROTOCOL_VERSION,
    type = FRAME_TYPE.CONTROL,
    flags = FLAG_FIN,
    messageId = 1,
    seq = 0,
    wirePayload = Buffer.from('{"kind":"status"}', 'utf8'),
    wireLen = wirePayload.length,
    rawLen = wirePayload.length,
    corruptCrc = false,
  } = {}) => {
    const body = Buffer.alloc(HEADER_SIZE + wirePayload.length);
    body.write(magic, 0, 4, 'ascii');
    body.writeUInt8(version, 4);
    body.writeUInt8(type, 5);
    body.writeUInt8(flags, 6);
    body.writeUInt32BE(messageId, 7);
    body.writeUInt16BE(seq, 11);
    body.writeUInt16BE(wireLen, 13);
    body.writeUInt16BE(rawLen, 15);
    wirePayload.copy(body, HEADER_SIZE);
    let crc = adler32(body);
    if (corruptCrc) crc = (crc ^ 0x000000FF) >>> 0;
    const trailer = Buffer.alloc(4);
    trailer.writeUInt32BE(crc, 0);
    return Buffer.concat([body, trailer]);
  };

  // 1) bad_calibration (w0 == w255, tofu fallback)
  const badCal = runLua(`
    local r = ns.DownlinkCodec.ReadMetricFont(function() return 100 end)
    RESULT = r.status .. ":" .. tostring(r.err)
  `, {}, ADDON_FILES);
  assert.equal(badCal, 'error:bad_calibration');

  // 2) bad_header variants
  const badHeaderCases = [
    Buffer.from('short'),
    makeCustomFrame({ magic: 'NOPE' }),
    makeCustomFrame({ type: 0 }),
    makeCustomFrame({ wireLen: HARD_WIRE_CAP + 1 }),
    makeCustomFrame({ rawLen: MAX_RAW_LEN + 1 }),
    makeCustomFrame({ flags: FLAG_FIN, rawLen: 999 }), // uncompressed wireLen ~= rawLen
  ];
  for (const buf of badHeaderCases) {
    const out = runLua(`
      ${LUA_HELPERS}
      local r = ns.DownlinkCodec.DecodeFrame(fromHex(HEX))
      RESULT = r.status .. ":" .. tostring(r.err)
    `, { HEX: buf.toString('hex') }, ADDON_FILES);
    assert.equal(out, 'error:bad_header');
  }

  // 3) unsupported_version
  const badVer = runLua(`
    ${LUA_HELPERS}
    local r = ns.DownlinkCodec.DecodeFrame(fromHex(HEX))
    RESULT = r.status .. ":" .. tostring(r.err)
  `, { HEX: makeCustomFrame({ version: 2 }).toString('hex') }, ADDON_FILES);
  assert.equal(badVer, 'error:unsupported_version');

  // 4) bad_checksum — verify checksum runs BEFORE LZW decompression!
  // Put garbage LZW bytes AND corrupt checksum: must return bad_checksum, NOT bad_lzw.
  const badCrcBeforeLzw = makeCustomFrame({
    flags: FLAG_COMPRESSED | FLAG_FIN,
    wirePayload: Buffer.from([0xFF, 0xFF, 0xFF, 0xFF]),
    rawLen: 100,
    corruptCrc: true,
  });
  const badCrcOut = runLua(`
    ${LUA_HELPERS}
    local lzwCalled = false
    local orig = ns.DownlinkCodec.LzwDecompress
    ns.DownlinkCodec.LzwDecompress = function(...) lzwCalled = true return orig(...) end
    local r = ns.DownlinkCodec.DecodeFrame(fromHex(HEX))
    RESULT = r.status .. ":" .. tostring(r.err) .. ":" .. tostring(lzwCalled)
  `, { HEX: badCrcBeforeLzw.toString('hex') }, ADDON_FILES);
  assert.equal(badCrcOut, 'error:bad_checksum:false');

  // 5) bad_lzw — valid Adler-32 over corrupt LZW bytes, AND valid LZW with wrong rawLen
  const badLzwGarbage = makeCustomFrame({
    flags: FLAG_COMPRESSED | FLAG_FIN,
    wirePayload: Buffer.from([0xFF, 0xFF, 0xFF]),
    rawLen: 100,
  });
  const validJson = Buffer.from('{"kind":"status","state":"ready"}', 'utf8');
  const validLzw = lzwCompress(validJson);
  const badLzwLenMismatch = makeCustomFrame({
    flags: FLAG_COMPRESSED | FLAG_FIN,
    wirePayload: validLzw,
    rawLen: validJson.length + 5,
  });
  for (const buf of [badLzwGarbage, badLzwLenMismatch]) {
    const out = runLua(`
      ${LUA_HELPERS}
      local r = ns.DownlinkCodec.DecodeFrame(fromHex(HEX))
      RESULT = r.status .. ":" .. tostring(r.err)
    `, { HEX: buf.toString('hex') }, ADDON_FILES);
    assert.equal(out, 'error:bad_lzw');
  }

  // 6) bad_json — valid Adler-32 over malformed JSON, and non-table JSON for REPLY/CONTROL
  const badJsonMalformed = makeCustomFrame({
    wirePayload: Buffer.from('{"broken":', 'utf8'),
  });
  const badJsonScalar = makeCustomFrame({
    type: FRAME_TYPE.CONTROL,
    wirePayload: Buffer.from('"just-a-string"', 'utf8'),
  });
  for (const buf of [badJsonMalformed, badJsonScalar]) {
    const out = runLua(`
      ${LUA_HELPERS}
      local r = ns.DownlinkCodec.DecodeFrame(fromHex(HEX))
      RESULT = r.status .. ":" .. tostring(r.err)
    `, { HEX: buf.toString('hex') }, ADDON_FILES);
    assert.equal(out, 'error:bad_json');
  }
});

// ---------------------------------------------------------------------------
// 6. Fail-closed REPLY reassembler (out-of-order, >16 chunks, timeout, errors)
// ---------------------------------------------------------------------------

test('DownlinkCodec reassembler fails closed on out-of-order, >16 chunks, timeout, and slot error', () => {
  const out = runLua(`
    local clock = 1000
    local r = ns.DownlinkCodec.NewReassembler({ now = function() return clock end })
    local function mk(mid, seq, fin, text, id)
      return {
        version = 1, type = 1, flags = fin and 2 or 0,
        messageId = mid, seq = seq, fin = fin,
        payload = { id = id or "q1", text = text, ok = fin and true or nil },
      }
    end

    -- 1) Out-of-order discards partial buffer
    assert(r:Push(mk(1, 0, false, "part0")).status == "partial")
    assert(r:PendingCount() == 1)
    local ooo = r:Push(mk(1, 2, true, "part2"))
    assert(ooo.status == "error" and ooo.err == "out_of_order" and ooo.expected == 1 and ooo.got == 2)
    assert(r:PendingCount() == 0, "partial buffer must be discarded on out_of_order")

    -- 2) >16 chunks rejected and partial buffer discarded
    for s = 0, 14 do
      assert(r:Push(mk(2, s, false, "c" .. s)).status == "partial")
    end
    local over = r:Push(mk(2, 15, false, "c15-not-fin"))
    assert(over.status == "error" and over.err == "too_many_chunks")
    assert(r:PendingCount() == 0, "partial buffer must be discarded on too_many_chunks")

    -- Exactly 16 chunks (seq 0..15 with FIN on 15) succeeds
    for s = 0, 14 do
      assert(r:Push(mk(3, s, false, "x")).status == "partial")
    end
    local ok16 = r:Push(mk(3, 15, true, "y"))
    assert(ok16.status == "complete" and ok16.chunks == 16 and ok16.reply.text == string.rep("x", 15) .. "y")

    -- 3) Timeout pruning after 150 s (PENDING_TIMEOUT)
    clock = 2000
    assert(r:Push(mk(4, 0, false, "old")).status == "partial")
    clock = 2150 -- exactly 150 s: still alive
    assert(#r:Prune() == 0 and r:PendingCount() == 1)
    clock = 2151 -- > 150 s: pruned!
    local late = r:Push(mk(4, 1, true, "late"))
    assert(late.status == "error" and late.err == "out_of_order")
    assert(r:PendingCount() == 0)

    -- 4) Explicit verification failure mid-stream discards partial buffer
    assert(r:Push(mk(5, 0, false, "half")).status == "partial")
    r:AbortPending("bad_checksum")
    assert(r:PendingCount() == 0)
    local afterErr = r:Push(mk(5, 1, true, "second-half"))
    assert(afterErr.status == "error" and afterErr.err == "out_of_order")

    RESULT = "ok"
  `, {}, ADDON_FILES);
  assert.equal(out, 'ok');
});

// ---------------------------------------------------------------------------
// 7. ReadSlotAsync: empty stub contract & cooperative yielding under 4 ms budget
// ---------------------------------------------------------------------------

test('ReadSlotAsync returns empty on 0-byte stub and yields cooperatively across frames under debugprofilestop budget', () => {
  // Build a multi-KB JSON payload so glyph reads (> 256), LZW (> 1024 codes),
  // and JSON tokens (> 512) all exercise cooperative yielding!
  const items = Array.from({ length: 450 }, (_, i) => ({
    i,
    k: `entry_${i}`,
    v: `Desc ${i % 17} [Item ${i}]`,
  }));
  const [bigFrame] = encodeFrames(FRAME_TYPE.CONTROL, {
    kind: 'status',
    gen: 2,
    ts: 1700009999,
    state: 'ready',
    items,
  }, { messageId: 99, maxWireLen: SOFT_WIRE_CAP });
  assert.equal(bigFrame.meta.compressed, true);
  assert.ok(bigFrame.meta.wireLen > 600, `expected > 600 wire bytes to trigger glyph yields, got ${bigFrame.meta.wireLen}`);

  const out = runLua(`
    ${LUA_HELPERS}
    local ADV = {}
    for cp, aw in ADVANCES:gmatch("(%d+)=(%d+)") do
      ADV[tonumber(cp)] = tonumber(aw)
    end
    local A_AW = ADV[${CP_SENTINEL_A}] or 1024
    local PHYS_PER_EM = 120 -- 768p

    -- Synthetic debugprofilestop clock that advances during font/decode work
    -- so Core's 4 ms/frame budget forces multiple cooperative coroutine yields.
    local fakeNowMs = 0
    debugprofilestop = function()
      fakeNowMs = fakeNowMs + 2.5
      return fakeNowMs
    end

    local onUpdates = {}
    WorldFrame = {}
    CreateFrame = function(_, _, _)
      local f = {}
      function f:SetIgnoreParentScale(v) self._ignoreScale = v end
      function f:SetAlpha() end
      function f:SetSize() end
      function f:SetPoint() end
      function f:EnableMouse() end
      function f:Show() end
      function f:SetScript(ev, fn)
        if ev == "OnUpdate" then onUpdates[f] = fn end
      end
      function f:CreateFontString()
        local fs = { _font = nil, _text = "" }
        function fs:SetPoint() end
        function fs:SetWordWrap() end
        function fs:SetNonSpaceWrap() end
        function fs:Show() end
        function fs:SetFont(path, size)
          if path:find("empty") then
            return false
          end
          if path:find("mismatch") then
            self._font = "Fonts\\\\FRIZQT__.TTF"
            return true
          end
          self._font = path
          self._size = size
          return true
        end
        function fs:GetFont() return self._font, self._size end
        function fs:SetText(t) self._text = t end
        function fs:GetUnboundedStringWidth()
          local cp = decodeUtf8First(self._text)
          local aw = ADV[cp]
          if not aw then return 0 end
          local qPx = math.floor(((aw + A_AW) * PHYS_PER_EM / ${UNITS_PER_EM}) + 0.5)
          return qPx * (128 / PHYS_PER_EM)
        end
        return fs
      end
      return f
    end

    ns.Core = { BUDGET_MS = 4 }

    -- 1) 0-byte stub (SetFont false) -> empty
    local rEmpty
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanion\\\\slots\\\\empty.ttf", function(res)
      rEmpty = res
    end)
    assert(rEmpty and rEmpty.status == "empty", "expected empty on SetFont false")

    -- 2) GetFont mismatch -> empty
    local rMismatch
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanion\\\\slots\\\\mismatch.ttf", function(res)
      rMismatch = res
    end)
    assert(rMismatch and rMismatch.status == "empty", "expected empty on GetFont mismatch")

    -- 3) Valid slot -> cooperative coroutine spanning multiple OnUpdate frames
    local rValid
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanion\\\\slots\\\\0001.ttf", function(res)
      rValid = res
    end)
    assert(rValid == nil, "ReadSlotAsync must run asynchronously via OnUpdate")

    local ticks = 0
    while not rValid and ticks < 500 do
      ticks = ticks + 1
      for frame, fn in pairs(onUpdates) do
        if fn then fn(frame, 0.016) end
      end
    end
    assert(rValid and rValid.status == "ok", "async decode failed: " .. tostring(rValid and rValid.err))
    assert(ticks > 1, "expected multiple cooperative frame ticks, got " .. ticks)
    assert(rValid.frame.messageId == 99 and rValid.frame.type == 2)
    assert(rValid.frame.payload.state == "ready" and #rValid.frame.payload.items == 450)
    assert(rValid.frame.payload.items[450].k == "entry_449")
    assert(ns.DownlinkCodec.fontStringCount == 3)
    assert(ns.DownlinkCodec.host._ignoreScale == true)
    RESULT = "ok:" .. ticks
  `, { ADVANCES: serializeAdvances(bigFrame.ttf) }, ADDON_FILES);

  assert.match(out, /^ok:\d+$/);
  const ticks = Number(out.split(':')[1]);
  assert.ok(ticks >= 3, `expected >= 3 cooperative frames under synthetic 4 ms budget, got ${ticks}`);
});

// ---------------------------------------------------------------------------
// 8. ADR-0014 CreateFont + SetFontObject synchronous loader & SetFont fallback
// ---------------------------------------------------------------------------

test('DownlinkCodec:TryLoadFont uses one reusable CreateFont at FONT_SIZE=120 with immediate FontString cleanup', () => {
  const [frame] = encodeFrames(FRAME_TYPE.CONTROL, { kind: 'status', gen: 1, ts: 1700000000, state: 'ready' }, { messageId: 5 });

  const out = runLua(`
    ${LUA_HELPERS}
    local ADV = {}
    for cp, aw in ADVANCES:gmatch("(%d+)=(%d+)") do ADV[tonumber(cp)] = tonumber(aw) end
    local A_AW = ADV[${CP_SENTINEL_A}] or 1024
    local PHYS_PER_EM = 120

    local createFontCalls = 0
    local fontObjs = {}
    local fontStrings = {}
    local onUpdates = {}

    CreateFont = function(name)
      createFontCalls = createFontCalls + 1
      local fo = { _name = name, _font = nil, _size = nil }
      if _G and name then _G[name] = fo end
      function fo:SetFont(path, size, flags)
        self._lastAttempt = { path = path, size = size, flags = flags }
        if path:find("empty") or path:find("missing_sentinel") then
          return false
        end
        if path:find("mismatch") then
          self._font = "Fonts\\\\FRIZQT__.TTF"
          self._size = size
          return true
        end
        self._font = path
        self._size = size
        return true
      end
      function fo:GetFont() return self._font, self._size end
      fontObjs[#fontObjs + 1] = fo
      return fo
    end

    WorldFrame = {}
    CreateFrame = function()
      local f = {}
      function f:SetIgnoreParentScale() end
      function f:SetAlpha() end
      function f:SetSize() end
      function f:SetPoint() end
      function f:EnableMouse() end
      function f:Show() end
      function f:SetScript(ev, fn) if ev == "OnUpdate" then onUpdates[f] = fn end end
      function f:CreateFontString()
        local fs = {
          shown = false, anchored = false, hideCalls = 0, clearCalls = 0,
          _font = nil, _size = nil, _fontObj = nil, _text = "",
        }
        function fs:SetPoint() self.anchored = true end
        function fs:ClearAllPoints() self.anchored = false; self.clearCalls = self.clearCalls + 1 end
        function fs:Show() self.shown = true end
        function fs:Hide() self.shown = false; self.hideCalls = self.hideCalls + 1 end
        function fs:SetWordWrap() end
        function fs:SetNonSpaceWrap() end
        function fs:SetFontObject(fo)
          self._fontObj = fo
          if fo then self._font, self._size = fo:GetFont() end
        end
        function fs:SetFont() error("fallback SetFont must not be called when CreateFont is available") end
        function fs:GetFont() return self._font, self._size end
        function fs:SetText(t) self._text = t end
        function fs:GetUnboundedStringWidth()
          local cp = decodeUtf8First(self._text)
          local aw = ADV[cp]
          if not aw then return 0 end
          local qPx = math.floor(((aw + A_AW) * PHYS_PER_EM / ${UNITS_PER_EM}) + 0.5)
          return qPx * (128 / PHYS_PER_EM)
        end
        fontStrings[#fontStrings + 1] = fs
        return fs
      end
      return f
    end

    assert(ns.DownlinkCodec.FONT_SIZE == 120, "FONT_SIZE must be 120")

    -- 1) Empty stub -> immediate Hide/ClearAllPoints, 1 CreateFont created
    local rEmpty
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\slots\\\\0\\\\empty.ttf", function(res) rEmpty = res end)
    assert(rEmpty.status == "empty")
    assert(createFontCalls == 1)
    assert(#fontStrings == 1 and not fontStrings[1].shown and not fontStrings[1].anchored)
    assert(fontStrings[1].hideCalls == 1 and fontStrings[1].clearCalls == 1)

    -- 2) Mismatch -> reuses same CreateFont, immediate Hide/ClearAllPoints
    local rMis
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\slots\\\\0\\\\mismatch.ttf", function(res) rMis = res end)
    assert(rMis.status == "empty")
    assert(createFontCalls == 1, "must reuse single CreateFont")
    assert(#fontStrings == 2 and not fontStrings[2].shown and not fontStrings[2].anchored)
    assert(fontStrings[2].hideCalls == 1 and fontStrings[2].clearCalls == 1)

    -- 3) Valid slot -> reuses same CreateFont, fresh FontString, cleans up after decode completes
    local rValid
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\slots\\\\0\\\\0001.ttf", function(res) rValid = res end)
    assert(rValid == nil, "ReadSlotAsync completes on OnUpdate")
    assert(createFontCalls == 1)
    assert(#fontStrings == 3 and fontStrings[3].shown and fontStrings[3].anchored)
    assert(fontStrings[3]._size == 120 and fontStrings[3]._fontObj == fontObjs[1])
    for _ = 1, 50 do
      if rValid then break end
      for fr, fn in pairs(onUpdates) do if fn then fn(fr, 0.016) end end
    end
    assert(rValid and rValid.status == "ok" and rValid.frame.payload.state == "ready")
    assert(not fontStrings[3].shown and not fontStrings[3].anchored)
    assert(fontStrings[3].hideCalls == 1 and fontStrings[3].clearCalls == 1)

    -- 4) Live:ProbeSentinel also uses reusable CreateFont and immediately cleans up its FontString
    ns.db = {}
    assert(ns.Live:ProbeSentinel(0) == true)
    assert(createFontCalls == 1)
    assert(#fontStrings == 4 and not fontStrings[4].shown and not fontStrings[4].anchored)
    assert(fontStrings[4].hideCalls == 1 and fontStrings[4].clearCalls == 1)
    assert(ns.Live:ProbeSentinel(99) == true) -- sentinel path without missing_sentinel still probes via CreateFont

    RESULT = "ok"
  `, { ADVANCES: serializeAdvances(frame.ttf) }, ['Json.lua', 'Uplink.lua', 'transport/DownlinkCodec.lua', 'transport/Live.lua']);

  assert.equal(out, 'ok');
});

test('DownlinkCodec:TryLoadFont handles CreateFont:SetFont returning nil (void) and 0-byte stubs reporting targetPath on WoW 1.60.1', () => {
  const [frame] = encodeFrames(FRAME_TYPE.CONTROL, { kind: 'status', gen: 1, ts: 1700000000, state: 'ready' }, { messageId: 8 });

  const out = runLua(`
    ${LUA_HELPERS}
    local ADV = {}
    for cp, aw in ADVANCES:gmatch("(%d+)=(%d+)") do ADV[tonumber(cp)] = tonumber(aw) end
    local A_AW = ADV[${CP_SENTINEL_A}] or 1024
    local PHYS_PER_EM = 120

    CreateFont = function(name)
      local fo = { _name = name, _font = nil, _size = nil }
      if _G and name then _G[name] = fo end
      function fo:SetFont(path, size)
        -- WoW 1.60.1 SimpleFont:SetFont returns nil (void) AND accepts 0-byte
        -- stub paths into GetFont() (leaving glyphs as uniform .notdef width).
        self._font = path
        self._size = size
        return nil
      end
      function fo:GetFont() return self._font, self._size end
      return fo
    end

    local onUpdates = {}
    WorldFrame = {}
    CreateFrame = function()
      local f = {}
      function f:SetIgnoreParentScale() end
      function f:SetAlpha() end
      function f:SetSize() end
      function f:SetPoint() end
      function f:EnableMouse() end
      function f:Show() end
      function f:SetScript(ev, fn) if ev == "OnUpdate" then onUpdates[f] = fn end end
      function f:CreateFontString()
        local fs = { _font = nil, _size = nil, _text = "", shown = false, anchored = false, hideCalls = 0, clearCalls = 0 }
        function fs:SetPoint() self.anchored = true end
        function fs:ClearAllPoints() self.anchored = false; self.clearCalls = self.clearCalls + 1 end
        function fs:Show() self.shown = true end
        function fs:Hide() self.shown = false; self.hideCalls = self.hideCalls + 1 end
        function fs:SetWordWrap() end
        function fs:SetNonSpaceWrap() end
        function fs:SetFontObject(fo)
          if fo then self._font, self._size = fo:GetFont() end
        end
        function fs:GetFont() return self._font, self._size end
        function fs:SetText(t) self._text = t end
        function fs:GetUnboundedStringWidth()
          -- 0-byte stubs measure every codepoint identically (.notdef fallback)
          if self._font and self._font:find("empty") then
            return 42
          end
          local cp = decodeUtf8First(self._text)
          local aw = ADV[cp]
          if not aw then return 0 end
          local qPx = math.floor(((aw + A_AW) * PHYS_PER_EM / ${UNITS_PER_EM}) + 0.5)
          return qPx * (128 / PHYS_PER_EM)
        end
        return fs
      end
      return f
    end

    -- 1) Sentinel probe succeeds even when Font:SetFont returns nil
    ns.db = {}
    assert(ns.Live:ProbeSentinel(0) == true, "sentinel must succeed when Font:SetFont returns nil")
    assert(ns.DownlinkCodec.lastProbeDiag and ns.DownlinkCodec.lastProbeDiag.ok == true)

    -- 2) 0-byte stub whose GetFont() matches targetPath resolves via OnUpdate as status=empty (never bad_calibration!)
    local rEmpty
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\slots\\\\0\\\\empty.ttf", function(res) rEmpty = res end)
    for _ = 1, 20 do
      if rEmpty then break end
      for fr, fn in pairs(onUpdates) do if fn then fn(fr, 0.016) end end
    end
    assert(rEmpty and rEmpty.status == "empty", "0-byte stub must return empty, not error")

    -- 3) Next valid slot decodes cleanly via OnUpdate
    local rValid
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\slots\\\\0\\\\0001.ttf", function(res) rValid = res end)
    for _ = 1, 50 do
      if rValid then break end
      for fr, fn in pairs(onUpdates) do if fn then fn(fr, 0.016) end end
    end
    assert(rValid and rValid.status == "ok" and rValid.frame.payload.state == "ready", "valid slot must decode cleanly")

    RESULT = "ok"
  `, { ADVANCES: serializeAdvances(frame.ttf) }, ['Json.lua', 'Uplink.lua', 'transport/DownlinkCodec.lua', 'transport/Live.lua']);

  assert.equal(out, 'ok');
});

test('DownlinkCodec:TryLoadFont SetFont fallback defers Hide/ClearAllPoints of failed probes to the next poll', () => {
  const [frame] = encodeFrames(FRAME_TYPE.CONTROL, { kind: 'status', gen: 1, ts: 1700000000, state: 'ready' }, { messageId: 6 });

  const out = runLua(`
    ${LUA_HELPERS}
    local ADV = {}
    for cp, aw in ADVANCES:gmatch("(%d+)=(%d+)") do ADV[tonumber(cp)] = tonumber(aw) end
    local A_AW = ADV[${CP_SENTINEL_A}] or 1024
    local PHYS_PER_EM = 120

    CreateFont = nil
    local fontStrings = {}
    local onUpdates = {}

    WorldFrame = {}
    CreateFrame = function()
      local f = {}
      function f:SetIgnoreParentScale() end
      function f:SetAlpha() end
      function f:SetSize() end
      function f:SetPoint() end
      function f:EnableMouse() end
      function f:Show() end
      function f:SetScript(ev, fn) if ev == "OnUpdate" then onUpdates[f] = fn end end
      function f:CreateFontString()
        local fs = {
          shown = false, anchored = false, hideCalls = 0, clearCalls = 0,
          _font = nil, _size = nil, _text = "",
        }
        function fs:SetPoint() self.anchored = true end
        function fs:ClearAllPoints() self.anchored = false; self.clearCalls = self.clearCalls + 1 end
        function fs:Show() self.shown = true end
        function fs:Hide() self.shown = false; self.hideCalls = self.hideCalls + 1 end
        function fs:SetWordWrap() end
        function fs:SetNonSpaceWrap() end
        function fs:SetFont(path, size)
          if path:find("empty") then return false end
          if path:find("mismatch") then self._font = "Fonts\\\\FRIZQT__.TTF"; self._size = size; return true end
          self._font = path; self._size = size; return true
        end
        function fs:GetFont() return self._font, self._size end
        function fs:SetText(t) self._text = t end
        function fs:GetUnboundedStringWidth()
          local cp = decodeUtf8First(self._text)
          local aw = ADV[cp]
          if not aw then return 0 end
          local qPx = math.floor(((aw + A_AW) * PHYS_PER_EM / ${UNITS_PER_EM}) + 0.5)
          return qPx * (128 / PHYS_PER_EM)
        end
        fontStrings[#fontStrings + 1] = fs
        return fs
      end
      return f
    end

    -- Failed SetFont poll #1 must NOT call same-frame Hide/ClearAllPoints!
    local r1
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\slots\\\\0\\\\empty.ttf", function(res) r1 = res end)
    assert(r1.status == "empty")
    assert(#fontStrings == 1)
    assert(fontStrings[1].shown == true and fontStrings[1].anchored == true)
    assert(fontStrings[1].hideCalls == 0 and fontStrings[1].clearCalls == 0)

    -- Poll #2 (mismatch) defers cleanup of fs1, and keeps fs2 shown/anchored.
    local r2
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\slots\\\\0\\\\mismatch.ttf", function(res) r2 = res end)
    assert(r2.status == "empty")
    assert(#fontStrings == 2)
    assert(fontStrings[1].shown == false and fontStrings[1].anchored == false)
    assert(fontStrings[1].hideCalls == 1 and fontStrings[1].clearCalls == 1)
    assert(fontStrings[2].shown == true and fontStrings[2].anchored == true)
    assert(fontStrings[2].hideCalls == 0 and fontStrings[2].clearCalls == 0)

    -- Poll #3 (valid) cleans up fs2, decodes valid slot, and cleans up fs3 post-decode.
    local r3
    ns.DownlinkCodec:ReadSlotAsync("Interface\\\\AddOns\\\\ForeverAICompanionNext\\\\slots\\\\0\\\\0001.ttf", function(res) r3 = res end)
    assert(fontStrings[2].shown == false and fontStrings[2].anchored == false)
    for _ = 1, 50 do
      if r3 then break end
      for fr, fn in pairs(onUpdates) do if fn then fn(fr, 0.016) end end
    end
    assert(r3 and r3.status == "ok")
    assert(fontStrings[3].shown == false and fontStrings[3].anchored == false)
    assert(fontStrings[3].hideCalls == 1 and fontStrings[3].clearCalls == 1)

    RESULT = "ok"
  `, { ADVANCES: serializeAdvances(frame.ttf) }, ADDON_FILES);

  assert.equal(out, 'ok');
});
