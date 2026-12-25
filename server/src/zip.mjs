// A small zip writer and reader for the export. Plain code, no imports, so it runs
// on Node and in a Cloudflare Worker. Entries are stored, not compressed: the export is built in memory within
// Worker limits, most of it is text, and the file attachments (PNG, JPG, PDF, XLSX) are compressed already.
// Names are UTF-8 (flag bit 11). No zip64: the export caps itself far below 4 GB and 65,535 entries.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const te = new TextEncoder();
// MS-DOS time and date, in UTC (a zip has no time zone).
function dosTime(ms) {
  const d = new Date(ms);
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  const date = (Math.max(0, d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return { time, date };
}
export const ZIP_MAX_ENTRIES = 60_000;

// entries: [{ path, data }] where data is a string (written as UTF-8) or a Uint8Array. Returns one Uint8Array.
export function zipFiles(entries, now = Date.now()) {
  if (entries.length > ZIP_MAX_ENTRIES) throw new Error(`A zip of ${entries.length} files is too many (max ${ZIP_MAX_ENTRIES}).`);
  const { time, date } = dosTime(now);
  const files = entries.map((e) => {
    const name = te.encode(String(e.path).replace(/\\/g, "/").replace(/^\/+/, ""));
    const data = typeof e.data === "string" ? te.encode(e.data) : e.data;
    return { name, data, crc: crc32(data) };
  });
  const size = files.reduce((n, f) => n + 30 + f.name.length + f.data.length + 46 + f.name.length, 0) + 22;
  const out = new Uint8Array(size), v = new DataView(out.buffer);
  let at = 0;
  const u16 = (x) => { v.setUint16(at, x, true); at += 2; }, u32 = (x) => { v.setUint32(at, x >>> 0, true); at += 4; };
  const put = (b) => { out.set(b, at); at += b.length; };
  const offsets = [];
  for (const f of files) {
    offsets.push(at);
    u32(0x04034b50); u16(20); u16(0x0800); u16(0); u16(time); u16(date); u32(f.crc); u32(f.data.length); u32(f.data.length);
    u16(f.name.length); u16(0); put(f.name); put(f.data);
  }
  const cdStart = at;
  files.forEach((f, i) => {
    u32(0x02014b50); u16(20); u16(20); u16(0x0800); u16(0); u16(time); u16(date); u32(f.crc); u32(f.data.length); u32(f.data.length);
    u16(f.name.length); u16(0); u16(0); u16(0); u16(0); u32(0); u32(offsets[i]); put(f.name);
  });
  const cdSize = at - cdStart;
  u32(0x06054b50); u16(0); u16(0); u16(files.length); u16(files.length); u32(cdSize); u32(cdStart); u16(0);
  return out;
}

// Reads a stored (uncompressed) zip, such as one zipFiles made. Returns a Map of path to Uint8Array.
// For the tests now, and for re-import later. Refuses compressed entries and bad checksums.
export function unzipFiles(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("Not a zip file.");
  const count = v.getUint16(end + 10, true);
  let at = v.getUint32(end + 16, true);
  const out = new Map(), td = new TextDecoder();
  for (let i = 0; i < count; i++) {
    if (v.getUint32(at, true) !== 0x02014b50) throw new Error("Bad zip directory.");
    const method = v.getUint16(at + 10, true), crc = v.getUint32(at + 16, true), csize = v.getUint32(at + 20, true);
    const nlen = v.getUint16(at + 28, true), xlen = v.getUint16(at + 30, true), clen = v.getUint16(at + 32, true), off = v.getUint32(at + 42, true);
    const name = td.decode(bytes.subarray(at + 46, at + 46 + nlen));
    if (method !== 0) throw new Error(`${name} is compressed; only stored entries are read.`);
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    const data = bytes.slice(start, start + csize);
    if (crc32(data) !== crc) throw new Error(`${name} failed its checksum.`);
    out.set(name, data);
    at += 46 + nlen + xlen + clen;
  }
  return out;
}
