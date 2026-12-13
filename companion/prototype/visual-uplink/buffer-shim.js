// PROTOTYPE (#20): the slice of Node's Buffer that grid.js/codec.js use, so
// the REAL decoder runs unmodified in the browser workbench.
class Buffer extends Uint8Array {
  static from(x) {
    if (typeof x === 'string') return Buffer.from(Array.from(x, (c) => c.charCodeAt(0) & 0xff));
    const b = new Buffer(x.length);
    b.set(x);
    return b;
  }
  static alloc(n) { return new Buffer(n); }
  static isBuffer(x) { return x instanceof Buffer; }
  static concat(list) {
    const out = new Buffer(list.reduce((a, b) => a + b.length, 0));
    let o = 0;
    for (const b of list) { out.set(b, o); o += b.length; }
    return out;
  }
  toString(enc = 'utf8', start = 0, end = this.length) {
    const s = this.subarray(start, end);
    if (enc === 'latin1') return String.fromCharCode(...s);
    return new TextDecoder().decode(s);
  }
  readUInt32BE(o) { return ((this[o] << 24) >>> 0) + (this[o + 1] << 16) + (this[o + 2] << 8) + this[o + 3]; }
}
export { Buffer };
