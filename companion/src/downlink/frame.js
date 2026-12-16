// Pure Metric Font (.ttf) Downlink codec and streaming-capable Downlink Frame
// encoder/validator. Zero filesystem I/O — buffer-in / buffer-out deep module.
//
// Wire format (unsigned big-endian):
//   0..3   : magic ("FAIC")
//   4      : version (1)
//   5      : type (1 = REPLY, 2 = CONTROL, 3..255 reserved)
//   6      : flags (bit 0 = COMPRESSED, bit 1 = FIN; bits 2..7 = 0)
//   7..10  : messageId (uint32)
//   11..12 : seq (uint16, 0-based chunk index)
//   13..14 : wireLen (uint16, 0..6,000 soft cap; 6,107 hard PUA ceiling)
//   15..16 : rawLen (uint16, 0..32,768 uncompressed UTF-8 JSON byte cap)
//   17..   : wirePayload (wireLen bytes: raw or LZW-compressed UTF-8 JSON)
//   trailer: adler32 (uint32 over header[0..16] || wirePayload)
//
// Metric Font geometry (macOS CoreText & 768p-safe):
//   unitsPerEm = 2048, minimal 64x64 FUnit glyf contour per outlined glyph
//   U+0020 : space (unoutlined, aw = 512)
//   U+0041 : "A" sentinel (64x64 box, aw = 1024)
//   U+E005 : calibration val = 0   (64x64 box, aw = 256)
//   U+E006 : calibration val = 255 (64x64 box, aw = 16576)
//   U+E010..U+F7FF : data bytes (8-bit/glyph, aw = 256 + byte * 64; max 6,128 bytes)

import { adler32, lzwCompress } from './codec.js';
import { FRAME_MAGIC } from '../identity.js';

export const MAGIC = FRAME_MAGIC;
export const PROTOCOL_VERSION = 1;
export const FRAME_TYPE = Object.freeze({
  REPLY: 1,
  CONTROL: 2,
});
export const FLAG_COMPRESSED = 0x01;
export const FLAG_FIN = 0x02;

export const HEADER_SIZE = 17;
export const TRAILER_SIZE = 4;
export const OVERHEAD_SIZE = HEADER_SIZE + TRAILER_SIZE;

export const UNITS_PER_EM = 2048;
export const METRIC_BASE = 256;
export const METRIC_STEP = 64;
export const GLYPH_BOX_SIZE = 64;

export const CP_SPACE = 0x0020;
export const CP_SENTINEL_A = 0x0041;
export const CP_CAL_0 = 0xE005;
export const CP_CAL_255 = 0xE006;
export const DATA_CP_START = 0xE010;
export const DATA_CP_END = 0xF7FF;

export const MAX_SLOT_BYTES = DATA_CP_END - DATA_CP_START + 1; // 6,128
export const HARD_WIRE_CAP = MAX_SLOT_BYTES - OVERHEAD_SIZE;   // 6,107
export const SOFT_WIRE_CAP = 6000;
export const MAX_RAW_LEN = 32768;
export const MAX_CHUNKS = 16;

const SPACE_ADVANCE = 512;
const SENTINEL_A_ADVANCE = 1024;
const CAL_0_ADVANCE = METRIC_BASE;
const CAL_255_ADVANCE = METRIC_BASE + 255 * METRIC_STEP; // 16,576 (<= 32,767 int16)
const REQUIRED_TABLES = ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post'];
const HEX_8 = /^[0-9a-fA-F]{8}$/;

function pad4(buf) {
  const rem = buf.length & 3;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - rem)]);
}

function calcTableChecksum(buf) {
  const padded = pad4(buf);
  let sum = 0;
  for (let i = 0; i < padded.length; i += 4) {
    sum = (sum + padded.readUInt32BE(i)) >>> 0;
  }
  return sum;
}

// Single minimal 64x64 FUnit contour box (prevents tofu glyph fallback in WoW).
const BOX_GLYPH_64 = (() => {
  const buf = Buffer.alloc(36); // 34 bytes + 2-byte 4-byte alignment padding
  buf.writeInt16BE(1, 0);               // numberOfContours
  buf.writeInt16BE(0, 2);               // xMin
  buf.writeInt16BE(0, 4);               // yMin
  buf.writeInt16BE(GLYPH_BOX_SIZE, 6);  // xMax
  buf.writeInt16BE(GLYPH_BOX_SIZE, 8);  // yMax
  buf.writeUInt16BE(3, 10);             // endPtsOfContours[0] = 3 (4 points)
  buf.writeUInt16BE(0, 12);             // instructionLength = 0
  buf[14] = 0x01;                       // on-curve flags
  buf[15] = 0x01;
  buf[16] = 0x01;
  buf[17] = 0x01;
  buf.writeInt16BE(0, 18);              // x deltas
  buf.writeInt16BE(0, 20);
  buf.writeInt16BE(GLYPH_BOX_SIZE, 22);
  buf.writeInt16BE(0, 24);
  buf.writeInt16BE(0, 26);              // y deltas
  buf.writeInt16BE(GLYPH_BOX_SIZE, 28);
  buf.writeInt16BE(0, 30);
  buf.writeInt16BE(-GLYPH_BOX_SIZE, 32);
  return buf;
})();

function buildCmap(indexedGlyphs) {
  const segments = [];
  for (let i = 0; i < indexedGlyphs.length; i++) {
    const { codePoint, glyphId } = indexedGlyphs[i];
    const last = segments[segments.length - 1];
    if (
      last &&
      codePoint === last.endCode + 1 &&
      glyphId === last.startGlyphId + (codePoint - last.startCode)
    ) {
      last.endCode = codePoint;
    } else {
      segments.push({ startCode: codePoint, endCode: codePoint, startGlyphId: glyphId });
    }
  }
  segments.push({ startCode: 0xFFFF, endCode: 0xFFFF, startGlyphId: 0 });

  const segCount = segments.length;
  const segCountX2 = segCount * 2;
  let maxPow2 = 1;
  let entrySelector = 0;
  while ((maxPow2 << 1) <= segCount) {
    maxPow2 <<= 1;
    entrySelector++;
  }
  const searchRange = maxPow2 * 2;
  const rangeShift = segCountX2 - searchRange;

  const fmt4Len = 16 + segCount * 8;
  const headerLen = 4 + 2 * 8;
  const buf = Buffer.alloc(headerLen + fmt4Len);

  // Subtable directory: Platform 0/Encoding 3 (Unicode BMP, CoreText) & Platform 3/Encoding 1 (Windows BMP).
  buf.writeUInt16BE(0, 0);
  buf.writeUInt16BE(2, 2);
  buf.writeUInt16BE(0, 4);
  buf.writeUInt16BE(3, 6);
  buf.writeUInt32BE(headerLen, 8);
  buf.writeUInt16BE(3, 12);
  buf.writeUInt16BE(1, 14);
  buf.writeUInt32BE(headerLen, 16);

  let off = headerLen;
  buf.writeUInt16BE(4, off);
  buf.writeUInt16BE(fmt4Len, off + 2);
  buf.writeUInt16BE(0, off + 4);
  buf.writeUInt16BE(segCountX2, off + 6);
  buf.writeUInt16BE(searchRange, off + 8);
  buf.writeUInt16BE(entrySelector, off + 10);
  buf.writeUInt16BE(rangeShift, off + 12);
  off += 14;

  const endOff = off;
  const padOff = endOff + segCountX2;
  const startOff = padOff + 2;
  const deltaOff = startOff + segCountX2;
  const rangeOff = deltaOff + segCountX2;

  buf.writeUInt16BE(0, padOff);
  for (let i = 0; i < segCount; i++) {
    const s = segments[i];
    const delta = (s.startGlyphId - s.startCode) & 0xFFFF;
    buf.writeUInt16BE(s.endCode, endOff + i * 2);
    buf.writeUInt16BE(s.startCode, startOff + i * 2);
    buf.writeUInt16BE(delta, deltaOff + i * 2);
    buf.writeUInt16BE(0, rangeOff + i * 2);
  }
  return buf;
}

function buildName(familyName) {
  const psName = familyName.replace(/[^A-Za-z0-9-]/g, '') || MAGIC;
  const entries = [
    [1, familyName],
    [2, 'Regular'],
    [3, `1.000;${MAGIC};${psName}`],
    [4, `${familyName} Regular`],
    [5, 'Version 1.000'],
    [6, `${psName}-Regular`],
  ];
  const encoded = entries.map(([id, text]) => {
    const u16 = Buffer.alloc(text.length * 2);
    for (let i = 0; i < text.length; i++) u16.writeUInt16BE(text.charCodeAt(i), i * 2);
    return { id, bytes: u16 };
  });
  const count = encoded.length;
  const recSize = 12;
  const strStart = 6 + count * recSize;
  const strTotal = encoded.reduce((a, e) => a + e.bytes.length, 0);
  const buf = Buffer.alloc(strStart + strTotal);
  buf.writeUInt16BE(0, 0);
  buf.writeUInt16BE(count, 2);
  buf.writeUInt16BE(strStart, 4);

  let strOffset = 0;
  for (let i = 0; i < count; i++) {
    const r = 6 + i * recSize;
    const e = encoded[i];
    buf.writeUInt16BE(3, r);
    buf.writeUInt16BE(1, r + 2);
    buf.writeUInt16BE(0x0409, r + 4);
    buf.writeUInt16BE(e.id, r + 6);
    buf.writeUInt16BE(e.bytes.length, r + 8);
    buf.writeUInt16BE(strOffset, r + 10);
    e.bytes.copy(buf, strStart + strOffset);
    strOffset += e.bytes.length;
  }
  return buf;
}

export function buildMetricFont(frameBytes, { familyName = 'FAICMetric' } = {}) {
  const data = Buffer.isBuffer(frameBytes) ? frameBytes : Buffer.from(frameBytes || []);
  if (data.length > MAX_SLOT_BYTES) {
    throw new RangeError(`Frame length ${data.length} exceeds PUA slot ceiling ${MAX_SLOT_BYTES}`);
  }

  // Sorted strictly by Unicode codepoint: U+0020, U+0041, U+E005, U+E006, U+E010..
  const glyphs = [
    { codePoint: CP_SPACE, advanceWidth: SPACE_ADVANCE, outlined: false },
    { codePoint: CP_SENTINEL_A, advanceWidth: SENTINEL_A_ADVANCE, outlined: true },
    { codePoint: CP_CAL_0, advanceWidth: CAL_0_ADVANCE, outlined: true },
    { codePoint: CP_CAL_255, advanceWidth: CAL_255_ADVANCE, outlined: true },
  ];
  for (let i = 0; i < data.length; i++) {
    glyphs.push({
      codePoint: DATA_CP_START + i,
      advanceWidth: METRIC_BASE + data[i] * METRIC_STEP,
      outlined: true,
    });
  }

  const indexed = glyphs.map((g, idx) => ({ ...g, glyphId: idx + 1 }));
  const numGlyphs = indexed.length + 1; // +1 for .notdef (gid 0)

  const glyfChunks = [BOX_GLYPH_64];
  const loca = Buffer.alloc((numGlyphs + 1) * 4);
  let glyfPos = 0;
  loca.writeUInt32BE(0, 0);
  glyfPos += BOX_GLYPH_64.length;
  loca.writeUInt32BE(glyfPos, 4);

  let maxAdvance = CAL_255_ADVANCE;
  for (let i = 0; i < indexed.length; i++) {
    const g = indexed[i];
    if (g.advanceWidth > maxAdvance) maxAdvance = g.advanceWidth;
    if (g.outlined) {
      glyfChunks.push(BOX_GLYPH_64);
      glyfPos += BOX_GLYPH_64.length;
    }
    loca.writeUInt32BE(glyfPos, (i + 2) * 4);
  }
  const glyf = Buffer.concat(glyfChunks);

  const hmtx = Buffer.alloc(numGlyphs * 4);
  hmtx.writeUInt16BE(SENTINEL_A_ADVANCE, 0); // .notdef
  hmtx.writeInt16BE(0, 2);
  for (let i = 0; i < indexed.length; i++) {
    const off = (i + 1) * 4;
    hmtx.writeUInt16BE(indexed[i].advanceWidth, off);
    hmtx.writeInt16BE(0, off + 2);
  }

  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);        // version 1.0
  head.writeUInt32BE(0x00010000, 4);        // fontRevision 1.0
  head.writeUInt32BE(0, 8);                 // checkSumAdjustment (filled last)
  head.writeUInt32BE(0x5F0F3CF5, 12);       // magicNumber
  head.writeUInt16BE(0x0003, 16);           // flags
  head.writeUInt16BE(UNITS_PER_EM, 18);     // unitsPerEm = 2048
  head.writeBigInt64BE(3800000000n, 20);    // deterministic created timestamp
  head.writeBigInt64BE(3800000000n, 28);    // deterministic modified timestamp
  head.writeInt16BE(0, 36);                 // xMin
  head.writeInt16BE(0, 38);                 // yMin
  head.writeInt16BE(GLYPH_BOX_SIZE, 40);    // xMax
  head.writeInt16BE(GLYPH_BOX_SIZE, 42);    // yMax
  head.writeUInt16BE(0, 44);                // macStyle
  head.writeUInt16BE(8, 46);                // lowestRecPPEM
  head.writeInt16BE(2, 48);                 // fontDirectionHint
  head.writeInt16BE(1, 50);                 // indexToLocFormat = 1 (long offsets)
  head.writeInt16BE(0, 52);                 // glyphDataFormat

  const ascender = Math.round(UNITS_PER_EM * 0.8);
  const descender = -Math.round(UNITS_PER_EM * 0.2);
  const hhea = Buffer.alloc(36);
  hhea.writeUInt32BE(0x00010000, 0);
  hhea.writeInt16BE(ascender, 4);
  hhea.writeInt16BE(descender, 6);
  hhea.writeInt16BE(0, 8);
  hhea.writeUInt16BE(maxAdvance, 10);
  hhea.writeInt16BE(0, 12);
  hhea.writeInt16BE(0, 14);
  hhea.writeInt16BE(GLYPH_BOX_SIZE, 16);
  hhea.writeInt16BE(1, 18);
  hhea.writeInt16BE(0, 20);
  hhea.writeInt16BE(0, 22);
  hhea.writeInt16BE(0, 32);
  hhea.writeUInt16BE(numGlyphs, 34);

  const maxp = Buffer.alloc(32);
  maxp.writeUInt32BE(0x00010000, 0);
  maxp.writeUInt16BE(numGlyphs, 4);
  maxp.writeUInt16BE(4, 6);  // maxPoints
  maxp.writeUInt16BE(1, 8);  // maxContours
  maxp.writeUInt16BE(2, 14); // maxZones

  const os2 = Buffer.alloc(96);
  os2.writeUInt16BE(4, 0);
  os2.writeInt16BE(SENTINEL_A_ADVANCE, 2);
  os2.writeUInt16BE(400, 4);
  os2.writeUInt16BE(5, 6);
  os2.writeUInt16BE(0, 8);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.65), 10);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.7), 12);
  os2.writeInt16BE(0, 14);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.14), 16);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.65), 18);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.7), 20);
  os2.writeInt16BE(0, 22);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.48), 24);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.05), 26);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.26), 28);
  os2.writeInt16BE(0, 30);
  os2.writeUInt32BE(0x00000001, 42); // Basic Latin
  os2.writeUInt32BE(0x02000000, 46); // Private Use Area (bit 57)
  os2.write(MAGIC, 58, 'ascii');
  os2.writeUInt16BE(0x0040, 62);     // REGULAR
  os2.writeUInt16BE(indexed[0].codePoint, 64);
  os2.writeUInt16BE(indexed[indexed.length - 1].codePoint, 66);
  os2.writeInt16BE(ascender, 68);
  os2.writeInt16BE(descender, 70);
  os2.writeInt16BE(0, 72);
  os2.writeUInt16BE(ascender, 74);
  os2.writeUInt16BE(-descender, 76);
  os2.writeUInt32BE(1, 78);
  os2.writeUInt32BE(0, 82);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.5), 86);
  os2.writeInt16BE(Math.round(UNITS_PER_EM * 0.7), 88);
  os2.writeUInt16BE(0, 90);
  os2.writeUInt16BE(CP_SPACE, 92);
  os2.writeUInt16BE(0, 94);

  const cmap = buildCmap(indexed);
  const name = buildName(familyName);
  const post = Buffer.alloc(32);
  post.writeUInt32BE(0x00030000, 0);
  post.writeInt16BE(-200, 8);
  post.writeInt16BE(100, 10);

  const tables = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['glyf', glyf],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['name', name],
    ['post', post],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const numTables = tables.length;
  let maxPow2 = 1;
  let entrySelector = 0;
  while ((maxPow2 << 1) <= numTables) {
    maxPow2 <<= 1;
    entrySelector++;
  }
  const searchRange = maxPow2 * 16;
  const rangeShift = numTables * 16 - searchRange;

  const headerSize = 12 + numTables * 16;
  let totalSize = headerSize;
  const layout = tables.map(([tag, tableData]) => {
    const padded = pad4(tableData);
    const entry = {
      tag,
      padded,
      offset: totalSize,
      length: tableData.length,
      checksum: calcTableChecksum(padded),
    };
    totalSize += padded.length;
    return entry;
  });

  const out = Buffer.alloc(totalSize);
  out.writeUInt32BE(0x00010000, 0);
  out.writeUInt16BE(numTables, 4);
  out.writeUInt16BE(searchRange, 6);
  out.writeUInt16BE(entrySelector, 8);
  out.writeUInt16BE(rangeShift, 10);

  let headOffset = 0;
  for (let i = 0; i < layout.length; i++) {
    const t = layout[i];
    const recOff = 12 + i * 16;
    out.write(t.tag, recOff, 4, 'ascii');
    out.writeUInt32BE(t.checksum, recOff + 4);
    out.writeUInt32BE(t.offset, recOff + 8);
    out.writeUInt32BE(t.length, recOff + 12);
    t.padded.copy(out, t.offset);
    if (t.tag === 'head') headOffset = t.offset;
  }

  const wholeChecksum = calcTableChecksum(out);
  const checkSumAdjustment = (0xB1B0AFBA - wholeChecksum) >>> 0;
  out.writeUInt32BE(checkSumAdjustment, headOffset + 8);

  return out;
}

// Pure deterministic Metric Font with calibration glyphs only (no data bytes).
export function buildSentinelFont() {
  return buildMetricFont(Buffer.alloc(0), { familyName: 'FAICSentinel' });
}

// Parses and validates a Metric Font .ttf buffer, verifying every TrueType
// table, checksum, geometry invariant, and decoding hmtx advances back into
// the raw frame bytes.
export function validateMetricFont(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    throw new Error('Buffer too small for TTF');
  }
  const sfnt = buf.readUInt32BE(0);
  if (sfnt !== 0x00010000) {
    throw new Error(`Invalid sfntVersion: 0x${sfnt.toString(16)}`);
  }
  const numTables = buf.readUInt16BE(4);
  if (buf.length < 12 + numTables * 16) {
    throw new Error('Truncated TTF table directory');
  }

  const records = new Map();
  let prevTag = '';
  for (let i = 0; i < numTables; i++) {
    const r = 12 + i * 16;
    const tag = buf.toString('ascii', r, r + 4);
    if (prevTag && tag <= prevTag) {
      throw new Error(`Unsorted or duplicate table tag: ${tag}`);
    }
    prevTag = tag;
    const checkSum = buf.readUInt32BE(r + 4);
    const offset = buf.readUInt32BE(r + 8);
    const length = buf.readUInt32BE(r + 12);
    if (offset + length > buf.length) {
      throw new Error(`Table ${tag} out of bounds`);
    }
    records.set(tag, { tag, checkSum, offset, length });

    const slice = buf.subarray(offset, offset + length);
    let computed = calcTableChecksum(slice);
    if (tag === 'head') {
      if (length < 54) throw new Error('head table too small');
      const adj = buf.readUInt32BE(offset + 8);
      computed = (computed - adj) >>> 0;
    }
    if (computed !== checkSum) {
      throw new Error(`Checksum mismatch in ${tag}`);
    }
  }

  for (const req of REQUIRED_TABLES) {
    if (!records.has(req)) throw new Error(`Missing required table: ${req}`);
  }

  const wholeSum = calcTableChecksum(buf);
  if (wholeSum !== 0xB1B0AFBA) {
    throw new Error(`Invalid whole-font checksum: 0x${wholeSum.toString(16)}`);
  }

  const headRec = records.get('head');
  if (buf.readUInt32BE(headRec.offset + 12) !== 0x5F0F3CF5) {
    throw new Error('Invalid head.magicNumber');
  }
  const unitsPerEm = buf.readUInt16BE(headRec.offset + 18);
  if (unitsPerEm !== UNITS_PER_EM) {
    throw new Error(`Unexpected unitsPerEm: ${unitsPerEm}`);
  }
  if (buf.readInt16BE(headRec.offset + 50) !== 1) {
    throw new Error('Unexpected head.indexToLocFormat');
  }

  const maxpRec = records.get('maxp');
  const numGlyphs = buf.readUInt16BE(maxpRec.offset + 4);
  const hheaRec = records.get('hhea');
  const numHMetrics = buf.readUInt16BE(hheaRec.offset + 34);
  if (numHMetrics !== numGlyphs) {
    throw new Error(`numberOfHMetrics ${numHMetrics} != numGlyphs ${numGlyphs}`);
  }
  const hmtxRec = records.get('hmtx');
  if (hmtxRec.length < numHMetrics * 4) {
    throw new Error('hmtx table too small');
  }

  const locaRec = records.get('loca');
  const glyfRec = records.get('glyf');
  if (locaRec.length < (numGlyphs + 1) * 4) {
    throw new Error('loca table too small');
  }
  const locaOffsets = new Array(numGlyphs + 1);
  for (let i = 0; i <= numGlyphs; i++) {
    const off = buf.readUInt32BE(locaRec.offset + i * 4);
    if ((i > 0 && off < locaOffsets[i - 1]) || off > glyfRec.length) {
      throw new Error(`Invalid loca offset at glyph ${i}: ${off}`);
    }
    locaOffsets[i] = off;
  }

  const cmapRec = records.get('cmap');
  const subCount = buf.readUInt16BE(cmapRec.offset + 2);
  if (subCount < 1) throw new Error('cmap has no subtables');
  const subOff = cmapRec.offset + buf.readUInt32BE(cmapRec.offset + 8);
  const fmt = buf.readUInt16BE(subOff);
  if (fmt !== 4) throw new Error(`Expected cmap format 4, got ${fmt}`);

  const segCountX2 = buf.readUInt16BE(subOff + 6);
  const segCount = segCountX2 / 2;
  const endOff = subOff + 14;
  const startOff = endOff + segCountX2 + 2;
  const deltaOff = startOff + segCountX2;

  const advances = new Map();
  const outlined = new Map();
  let maxAdvanceWidth = 0;

  for (let i = 0; i < segCount; i++) {
    const start = buf.readUInt16BE(startOff + i * 2);
    const end = buf.readUInt16BE(endOff + i * 2);
    const delta = buf.readInt16BE(deltaOff + i * 2);
    if (start > end) throw new Error('cmap segment start > end');
    if (start === 0xFFFF) continue;
    for (let cp = start; cp <= end; cp++) {
      const gid = (cp + delta) & 0xFFFF;
      if (gid === 0 || gid >= numGlyphs) {
        throw new Error(`Invalid mapped gid ${gid} for U+${cp.toString(16)}`);
      }
      const aw = buf.readUInt16BE(hmtxRec.offset + gid * 4);
      if (aw > 32767) {
        throw new Error(`advanceWidth ${aw} exceeds signed int16 limit at U+${cp.toString(16)}`);
      }
      if (aw > maxAdvanceWidth) maxAdvanceWidth = aw;
      advances.set(cp, aw);
      outlined.set(cp, locaOffsets[gid + 1] > locaOffsets[gid]);
    }
  }

  if (advances.get(CP_SPACE) !== SPACE_ADVANCE) throw new Error('Missing or invalid U+0020 space glyph');
  if (advances.get(CP_SENTINEL_A) !== SENTINEL_A_ADVANCE || !outlined.get(CP_SENTINEL_A)) {
    throw new Error('Missing or unoutlined U+0041 sentinel glyph');
  }
  if (advances.get(CP_CAL_0) !== CAL_0_ADVANCE || !outlined.get(CP_CAL_0)) {
    throw new Error('Missing or invalid U+E005 calibration glyph');
  }
  if (advances.get(CP_CAL_255) !== CAL_255_ADVANCE || !outlined.get(CP_CAL_255)) {
    throw new Error('Missing or invalid U+E006 calibration glyph');
  }

  const dataCps = [];
  for (const cp of advances.keys()) {
    if (cp === CP_SPACE || cp === CP_SENTINEL_A || cp === CP_CAL_0 || cp === CP_CAL_255) continue;
    if (cp < DATA_CP_START || cp > DATA_CP_END) {
      throw new Error(`Data glyph U+${cp.toString(16).toUpperCase()} outside PUA range U+E010..U+F7FF`);
    }
    if (!outlined.get(cp)) {
      throw new Error(`Data glyph U+${cp.toString(16).toUpperCase()} missing glyf outline`);
    }
    dataCps.push(cp);
  }
  dataCps.sort((a, b) => a - b);

  const bytes = Buffer.alloc(dataCps.length);
  for (let i = 0; i < dataCps.length; i++) {
    const expectedCp = DATA_CP_START + i;
    if (dataCps[i] !== expectedCp) {
      throw new Error(`Non-contiguous data glyph at index ${i}: got U+${dataCps[i].toString(16)}`);
    }
    const aw = advances.get(expectedCp);
    const delta = aw - METRIC_BASE;
    if (delta < 0 || delta % METRIC_STEP !== 0 || delta / METRIC_STEP > 255) {
      throw new Error(`Invalid advanceWidth ${aw} at U+${expectedCp.toString(16)}`);
    }
    bytes[i] = delta / METRIC_STEP;
  }

  return {
    numTables,
    numGlyphs,
    unitsPerEm,
    maxAdvanceWidth,
    isSentinel: bytes.length === 0,
    bytes,
    advances,
  };
}

function findEscapeClose(text, from, closeChar) {
  let j = from;
  while (j < text.length) {
    if (text[j] === '|') {
      if (text[j + 1] === '|') {
        j += 2;
        continue;
      }
      if (text[j + 1] === closeChar) {
        return j + 2;
      }
    }
    j++;
  }
  return -1;
}

// Tokenizes UTF-16 text into indivisible atoms that respect Unicode codepoint
// boundaries (never splitting surrogate pairs) and never bisect WoW escape
// sequences (||, |cAARRGGBB, |cn..:, |r, |n, |H..|h..|h, |T..|t, |A..|a, |K..|k).
export function tokenizeWoWText(text) {
  const atoms = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    if (text[i] === '|' && i + 1 < len) {
      const next = text[i + 1];
      if (next === '|' || next === 'r' || next === 'n') {
        atoms.push(text.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (next === 'c') {
        if (i + 10 <= len && HEX_8.test(text.slice(i + 2, i + 10))) {
          atoms.push(text.slice(i, i + 10));
          i += 10;
          continue;
        }
        if (text[i + 2] === 'n') {
          const colon = text.indexOf(':', i + 3);
          if (colon !== -1) {
            atoms.push(text.slice(i, colon + 1));
            i = colon + 1;
            continue;
          }
        }
        atoms.push(text.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (next === 'H') {
        const firstH = findEscapeClose(text, i + 2, 'h');
        if (firstH !== -1) {
          const secondH = findEscapeClose(text, firstH, 'h');
          const end = secondH !== -1 ? secondH : firstH;
          atoms.push(text.slice(i, end));
          i = end;
          continue;
        }
        atoms.push(text.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (next === 'T' || next === 'A' || next === 'K') {
        const end = findEscapeClose(text, i + 2, next.toLowerCase());
        if (end !== -1) {
          atoms.push(text.slice(i, end));
          i = end;
          continue;
        }
        atoms.push(text.slice(i, i + 2));
        i += 2;
        continue;
      }
    }

    const cp = text.codePointAt(i);
    const step = cp > 0xFFFF ? 2 : 1;
    atoms.push(text.slice(i, i + step));
    i += step;
  }

  return atoms;
}

function buildWireFrame({ type, compressed, fin, messageId, seq, rawBuf, wireBuf, familyName }) {
  const flags = (compressed ? FLAG_COMPRESSED : 0) | (fin ? FLAG_FIN : 0);
  const frame = Buffer.alloc(HEADER_SIZE + wireBuf.length + TRAILER_SIZE);
  frame.write(MAGIC, 0, 'ascii');
  frame.writeUInt8(PROTOCOL_VERSION, 4);
  frame.writeUInt8(type, 5);
  frame.writeUInt8(flags, 6);
  frame.writeUInt32BE(messageId >>> 0, 7);
  frame.writeUInt16BE(seq, 11);
  frame.writeUInt16BE(wireBuf.length, 13);
  frame.writeUInt16BE(rawBuf.length, 15);
  wireBuf.copy(frame, HEADER_SIZE);

  const checksum = adler32(frame.subarray(0, HEADER_SIZE + wireBuf.length));
  frame.writeUInt32BE(checksum, HEADER_SIZE + wireBuf.length);

  const ttf = buildMetricFont(frame, { familyName });
  return {
    bytes: frame,
    ttf,
    meta: {
      version: PROTOCOL_VERSION,
      type,
      flags,
      compressed,
      fin,
      messageId: messageId >>> 0,
      seq,
      wireLen: wireBuf.length,
      rawLen: rawBuf.length,
      frameLen: frame.length,
      adler32: checksum,
      ttfLen: ttf.length,
    },
  };
}

function preparePayload(obj, { compress, maxWireLen, maxRawLen }) {
  const rawBuf = Buffer.from(JSON.stringify(obj), 'utf8');
  if (rawBuf.length > maxRawLen) return null;

  let wireBuf = rawBuf;
  let compressed = false;
  if (compress && rawBuf.length > 0) {
    const lzw = lzwCompress(rawBuf);
    if (lzw.length < rawBuf.length) {
      wireBuf = lzw;
      compressed = true;
    }
  }
  if (wireBuf.length > maxWireLen) return null;
  return { rawBuf, wireBuf, compressed };
}

export function encodeFrames(type, payloadObj, opts = {}) {
  if (!Number.isInteger(type) || type < 1 || type > 255) {
    throw new RangeError(`Invalid Downlink frame type: ${type}`);
  }
  if (!payloadObj || typeof payloadObj !== 'object' || Array.isArray(payloadObj)) {
    throw new TypeError('payloadObj must be a plain object');
  }

  const messageId = opts.messageId ?? 1;
  if (!Number.isInteger(messageId) || messageId < 0 || messageId > 0xFFFFFFFF) {
    throw new RangeError(`Invalid messageId: ${messageId}`);
  }
  const maxWireLen = opts.maxWireLen ?? SOFT_WIRE_CAP;
  if (!Number.isInteger(maxWireLen) || maxWireLen < 1 || maxWireLen > HARD_WIRE_CAP) {
    throw new RangeError(`maxWireLen ${maxWireLen} must be within 1..${HARD_WIRE_CAP}`);
  }
  const maxRawLen = opts.maxRawLen ?? MAX_RAW_LEN;
  if (!Number.isInteger(maxRawLen) || maxRawLen < 1 || maxRawLen > MAX_RAW_LEN) {
    throw new RangeError(`maxRawLen ${maxRawLen} must be within 1..${MAX_RAW_LEN}`);
  }
  const maxChunks = opts.maxChunks ?? MAX_CHUNKS;
  if (!Number.isInteger(maxChunks) || maxChunks < 1 || maxChunks > MAX_CHUNKS) {
    throw new RangeError(`maxChunks ${maxChunks} must be within 1..${MAX_CHUNKS}`);
  }
  const compress = opts.compress !== false;
  const familyPrefix = opts.familyName || MAGIC;
  const limits = { compress, maxWireLen, maxRawLen };

  if (type !== FRAME_TYPE.REPLY) {
    const body = opts.gen !== undefined && payloadObj.gen === undefined
      ? { ...payloadObj, gen: opts.gen }
      : payloadObj;
    const prepared = preparePayload(body, limits);
    if (!prepared) {
      throw new Error(`Frame payload exceeds limits (maxRawLen=${maxRawLen}, maxWireLen=${maxWireLen})`);
    }
    return [buildWireFrame({
      type,
      compressed: prepared.compressed,
      fin: true,
      messageId,
      seq: 0,
      rawBuf: prepared.rawBuf,
      wireBuf: prepared.wireBuf,
      familyName: `${familyPrefix}_${messageId}_0`,
    })];
  }

  // REPLY (type = 1) with automatic UTF-8 & WoW-escape-safe multi-chunk splitting.
  const { id, text = '', gen: bodyGen, ...terminalMeta } = payloadObj;
  if (typeof text !== 'string') {
    throw new TypeError('REPLY payloadObj.text must be a string');
  }
  const gen = opts.gen !== undefined ? opts.gen : bodyGen;

  const buildReplyObj = (seq, chunkText, isFinal) => {
    const out = {};
    if (id !== undefined) out.id = id;
    if (seq === 0 && gen !== undefined) out.gen = gen;
    out.text = chunkText;
    if (isFinal) {
      for (const [k, v] of Object.entries(terminalMeta)) {
        if (v !== undefined) out[k] = v;
      }
    }
    return out;
  };

  // Fast path: fits in a single REPLY frame.
  const single = preparePayload(buildReplyObj(0, text, true), limits);
  if (single) {
    return [buildWireFrame({
      type,
      compressed: single.compressed,
      fin: true,
      messageId,
      seq: 0,
      rawBuf: single.rawBuf,
      wireBuf: single.wireBuf,
      familyName: `${familyPrefix}_${messageId}_0`,
    })];
  }

  const atoms = tokenizeWoWText(text);
  const frames = [];
  let pos = 0;

  while (true) {
    const seq = frames.length;
    if (seq >= maxChunks) {
      throw new Error(`REPLY exceeds maximum of ${maxChunks} chunks`);
    }

    // Try placing all remaining atoms in the terminal chunk.
    const restText = atoms.slice(pos).join('');
    const finalAttempt = preparePayload(buildReplyObj(seq, restText, true), limits);
    if (finalAttempt) {
      frames.push(buildWireFrame({
        type,
        compressed: finalAttempt.compressed,
        fin: true,
        messageId,
        seq,
        rawBuf: finalAttempt.rawBuf,
        wireBuf: finalAttempt.wireBuf,
        familyName: `${familyPrefix}_${messageId}_${seq}`,
      }));
      break;
    }

    if (pos >= atoms.length) {
      throw new Error(`Terminal REPLY metadata exceeds limits (maxRawLen=${maxRawLen}, maxWireLen=${maxWireLen})`);
    }

    // Binary search largest non-terminal prefix that fits.
    let lo = pos + 1;
    let hi = atoms.length;
    let bestEnd = -1;
    let bestPrepared = null;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const attempt = preparePayload(buildReplyObj(seq, atoms.slice(pos, mid).join(''), false), limits);
      if (attempt) {
        bestEnd = mid;
        bestPrepared = attempt;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (bestEnd === -1) {
      throw new Error(`Indivisible REPLY token exceeds limits (maxRawLen=${maxRawLen}, maxWireLen=${maxWireLen})`);
    }

    frames.push(buildWireFrame({
      type,
      compressed: bestPrepared.compressed,
      fin: false,
      messageId,
      seq,
      rawBuf: bestPrepared.rawBuf,
      wireBuf: bestPrepared.wireBuf,
      familyName: `${familyPrefix}_${messageId}_${seq}`,
    }));
    pos = bestEnd;
  }

  return frames;
}
