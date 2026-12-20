import { open, type FileHandle } from "fs/promises";
import { inflateRawSync } from "zlib";

// Minimal zip reader (stored + deflate, ZIP64) with no external binary (Windows has none).
// Positional reads: only the tail, central directory and the one requested entry are loaded.
// ponytail: an entry is inflated in memory, so the ceiling is one entry's size (gcode can be tens of MB).
type Ent = { name: string; method: number; flags: number; csize: number; usize: number; off: number; crc: number };

// ponytail: fixed 512 MiB per-entry cap against deflate bombs; make it a parameter if a caller ever needs more.
const MAX_ENTRY = 512 * 1024 * 1024;

// Not zlib.crc32: engines is node >=18 and that needs Node 22.2 / 20.15. Table built once on first use.
let crcTable: Uint32Array | undefined;
const crc32 = (b: Buffer) => {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const num = (n: bigint) => {
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Zip: offset too large");
  return Number(n);
};

async function read(fh: FileHandle, pos: number, len: number, size: number): Promise<Buffer> {
  if (pos < 0 || len < 0 || pos + len > size) throw new Error("Zip: truncated or corrupt (offset out of bounds)");
  const b = Buffer.alloc(len);
  const { bytesRead } = await fh.read(b, 0, len, pos);
  if (bytesRead !== len) throw new Error("Zip: short read");
  return b;
}

async function directory(fh: FileHandle, size: number): Promise<Ent[]> {
  const tailLen = Math.min(size, 65535 + 22);
  const tail = await read(fh, size - tailLen, tailLen, size);
  let e = tail.length - 22;
  while (e >= 0 && !(tail.readUInt32LE(e) === 0x06054b50 && e + 22 + tail.readUInt16LE(e + 20) === tail.length)) e--;
  if (e < 0) throw new Error("Zip: end of central directory not found");
  let count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    const at = size - tailLen + e - 20;
    const loc = await read(fh, at, 20, size);
    if (loc.readUInt32LE(0) !== 0x07064b50) throw new Error("Zip: missing ZIP64 locator");
    const rec = await read(fh, num(loc.readBigUInt64LE(8)), 56, size);
    if (rec.readUInt32LE(0) !== 0x06064b50) throw new Error("Zip: bad ZIP64 end record");
    count = num(rec.readBigUInt64LE(32)); cdSize = num(rec.readBigUInt64LE(40)); cdOff = num(rec.readBigUInt64LE(48));
  }
  const cd = await read(fh, cdOff, cdSize, size);
  const out: Ent[] = [];
  for (let p = 0, i = 0; i < count; i++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new Error("Zip: bad central directory entry");
    const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
    if (p + 46 + nl + xl + cl > cd.length) throw new Error("Zip: bad central directory entry");
    const ent: Ent = {
      name: cd.toString("utf8", p + 46, p + 46 + nl), flags: cd.readUInt16LE(p + 8), method: cd.readUInt16LE(p + 10),
      csize: cd.readUInt32LE(p + 20), usize: cd.readUInt32LE(p + 24), crc: cd.readUInt32LE(p + 16), off: cd.readUInt32LE(p + 42),
    };
    // ZIP64 extra holds, in order, only the fields that were 0xFFFFFFFF.
    const need = [ent.usize, ent.csize, ent.off].map((v) => v === 0xffffffff);
    if (need.some(Boolean)) {
      const keys = ["usize", "csize", "off"] as const;
      for (let x = p + 46 + nl, end = x + xl; x + 4 <= end; x += 4 + cd.readUInt16LE(x + 2)) {
        if (cd.readUInt16LE(x) !== 1) continue;
        const sub = x + 4 + cd.readUInt16LE(x + 2);
        if (sub > end) throw new Error("Zip: ZIP64 extra field runs past the extra block");
        let q = x + 4;
        for (const [k, key] of keys.entries()) if (need[k]) {
          if (q + 8 > sub) throw new Error("Zip: short ZIP64 extra field");
          ent[key] = num(cd.readBigUInt64LE(q)); q += 8;
        }
        break;
      }
      if (keysUnset(ent)) throw new Error("Zip: missing ZIP64 extra field");
    }
    out.push(ent);
    p += 46 + nl + xl + cl;
  }
  return out;
}

const keysUnset = (e: Ent) => e.usize === 0xffffffff || e.csize === 0xffffffff || e.off === 0xffffffff;

async function withZip<T>(file: string, fn: (fh: FileHandle, size: number) => Promise<T>): Promise<T> {
  const fh = await open(file, "r");
  try { return await fn(fh, (await fh.stat()).size); } finally { await fh.close(); }
}

export const zipEntries = (file: string): Promise<string[]> =>
  withZip(file, async (fh, size) => (await directory(fh, size)).map((e) => e.name));

export const readZipEntry = (file: string, name: string): Promise<Buffer> =>
  withZip(file, async (fh, size) => {
    const e = (await directory(fh, size)).find((x) => x.name === name);
    if (!e) throw new Error(`Zip: entry not found: ${name}`);
    if (e.flags & 1) throw new Error(`Zip: encrypted entry: ${name}`);
    if (e.method !== 0 && e.method !== 8) throw new Error(`Zip: unsupported compression method ${e.method}: ${name}`);
    if (e.usize > MAX_ENTRY) throw new Error(`Zip: entry too large: ${name}`);
    const lh = await read(fh, e.off, 30, size);
    if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error(`Zip: bad local header: ${name}`);
    const data = await read(fh, e.off + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28), e.csize, size);
    let out = data;
    if (e.method === 8) try { out = inflateRawSync(data, { maxOutputLength: Math.max(e.usize, 1) }); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new Error(`Zip: entry larger than declared size: ${name}`);
      throw err;
    }
    if (out.length !== e.usize) throw new Error(`Zip: size mismatch: ${name}`);
    if (crc32(out) !== e.crc) throw new Error(`Zip: CRC mismatch: ${name}`);
    return out;
  });
