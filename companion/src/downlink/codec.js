// Shared binary codecs symmetric with addon/ForeverAICompanion/transport/Uplink.lua
// and addon/ForeverAICompanion/transport/DownlinkCodec.lua:
//   - Adler-32 checksum (uint32)
//   - LZW compression/decompression (9..16-bit codes, 65,536-entry dictionary cap)

export const LZW_MAX_DICT = 65536;

export function adler32(buf) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return (b * 65536 + a) >>> 0;
}

// LZW encoder matching Uplink.Compress (9..16-bit MSB-first codes, 65,536 cap).
export function lzwCompress(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length === 0) return Buffer.alloc(0);

  const dict = new Map();
  let nextCode = 256;
  let width = 9;
  let widthLimit = 512;
  const out = [];
  let acc = 0;
  let nbits = 0;

  const emit = (code) => {
    acc = (acc << width) | code;
    nbits += width;
    while (nbits >= 8) {
      nbits -= 8;
      out.push((acc >>> nbits) & 0xff);
      acc &= (1 << nbits) - 1;
    }
  };

  let wCode = buf[0];
  for (let i = 1; i < buf.length; i++) {
    const c = buf[i];
    const key = (wCode << 8) | c;
    const found = dict.get(key);
    if (found !== undefined) {
      wCode = found;
    } else {
      emit(wCode);
      if (nextCode < LZW_MAX_DICT) {
        dict.set(key, nextCode);
        nextCode++;
        if (nextCode > widthLimit && width < 16) {
          width++;
          widthLimit = 1 << width;
        }
      }
      wCode = c;
    }
  }
  emit(wCode);
  if (nbits > 0) out.push((acc << (8 - nbits)) & 0xff);
  return Buffer.from(out);
}

// LZW decoder matching Uplink.Compress / lzwCompress (9..16-bit codes, 65,536 cap).
export function lzwDecompress(input, outLength) {
  if (!Number.isInteger(outLength) || outLength < 0) {
    throw new Error('Invalid LZW output length');
  }
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (outLength === 0) {
    if (data.length > 0) throw new Error('Trailing bytes in empty LZW stream');
    return Buffer.alloc(0);
  }

  const dict = [];
  for (let i = 0; i < 256; i++) dict.push(Buffer.from([i]));

  const out = [];
  let produced = 0;
  let encNext = 256; // the encoder's next free code when it emitted the next code
  let width = 9;
  let widthLimit = 512;
  let acc = 0;
  let nbits = 0;
  let bytePos = 0;
  let prev = null;

  while (produced < outLength) {
    if (encNext > widthLimit && width < 16) {
      width++;
      widthLimit = 1 << width;
    }
    while (nbits < width) {
      if (bytePos >= data.length) throw new Error('Truncated LZW stream');
      acc = (acc << 8) | data[bytePos++];
      nbits += 8;
    }
    nbits -= width;
    const code = acc >>> nbits;
    acc &= (1 << nbits) - 1;

    let entry;
    if (code < dict.length) {
      entry = dict[code];
    } else if (code === dict.length && prev) {
      entry = Buffer.concat([prev, prev.subarray(0, 1)]);
    } else {
      throw new Error('Invalid LZW code');
    }

    out.push(entry);
    produced += entry.length;
    if (produced > outLength) throw new Error('LZW output exceeds expected length');
    if (prev && dict.length < LZW_MAX_DICT) {
      dict.push(Buffer.concat([prev, entry.subarray(0, 1)]));
    }
    prev = entry;
    if (encNext < LZW_MAX_DICT) encNext++;
  }

  if (bytePos < data.length) throw new Error('Trailing bytes in LZW stream');
  return Buffer.concat(out);
}
