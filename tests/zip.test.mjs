import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { readZipEntry, zipEntries } from "../dist/zip.js";

const dir = mkdtempSync(join(tmpdir(), "zip-test-"));
const real = fileURLToPath(new URL("./fixtures/x2d-cube20.3mf", import.meta.url));
const put = (name, buf) => { const f = join(dir, name); writeFileSync(f, buf); return f; };

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

/** Hand-built archive. opts: method, flags, zip64, comment, usize (lie about the size), localExtra. */
function build(files, o = {}) {
  const method = o.method ?? 0, flags = o.flags ?? 0;
  const parts = [], cd = [];
  let off = 0;
  for (const [name, data] of files) {
    const body = method === 8 ? deflateRawSync(data) : data;
    const n = Buffer.from(name), lx = o.localExtra ?? Buffer.alloc(0);
    const dd = flags & 8;
    const lh = Buffer.concat([u32(0x04034b50), u16(20), u16(flags), u16(method), u32(0), u32(dd ? 0 : o.crc ?? crc32(data)),
      u32(dd ? 0 : body.length), u32(dd ? 0 : data.length), u16(n.length), u16(lx.length), n, lx]);
    const usize = o.usize ?? data.length, crc = o.crc ?? crc32(data);
    const x = o.extra ?? (o.zip64 ? Buffer.concat([u16(1), u16(24), u64(usize), u64(body.length), u64(off)]) : o.offOnly ? Buffer.concat([u16(1), u16(8), u64(off)]) : Buffer.alloc(0));
    const F = 0xffffffff;
    cd.push(Buffer.concat([u32(0x02014b50), u16(45), u16(45), u16(flags), u16(method), u32(0), u32(crc),
      u32(o.zip64 ? F : body.length), u32(o.zip64 ? F : usize), u16(n.length), u16(x.length), u16(0), u16(0), u16(0), u32(0),
      u32(o.zip64 || o.offOnly ? F : off), n, x]));
    parts.push(lh, body);
    off += lh.length + body.length;
  }
  const cdBuf = Buffer.concat(cd), cdOff = off, comment = Buffer.from(o.comment ?? "");
  const tail = [];
  if (o.zip64) {
    const rec = Buffer.concat([u32(0x06064b50), u64(44), u16(45), u16(45), u32(0), u32(0), u64(files.length), u64(files.length), u64(cdBuf.length), u64(cdOff)]);
    tail.push(rec, u32(0x07064b50), u32(0), u64(cdOff + cdBuf.length), u32(1));
  }
  const z = o.zip64;
  tail.push(Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(z ? 0xffff : files.length), u16(z ? 0xffff : files.length),
    u32(z ? 0xffffffff : cdBuf.length), u32(z ? 0xffffffff : cdOff), u16(comment.length), comment]));
  return Buffer.concat([...parts, cdBuf, ...tail]);
}

test("real X2D 3MF: entries and content match Python zipfile's hashes", async () => {
  const names = await zipEntries(real);
  assert.ok(names.includes("Metadata/plate_1.gcode"));
  assert.ok(names.includes("Metadata/plate_1.json"));
  assert.ok(Array.isArray(JSON.parse((await readZipEntry(real, "Metadata/plate_1.json")).toString()).filament_ids));
  // sha256 of every entry, as read by Python's zipfile from this fixture
  const py = {
    "[Content_Types].xml": "4acce1f577c7f0af6d9d5923faac96a76aeb1c06f0eef1762b2c8905cc0c846b",
    "Metadata/plate_1.json": "825b9787dace6fa04b073f27883dbd9d6998d94257fa27c66d118e4bf2dfe113",
    "3D/3dmodel.model": "a1c43d1ae5b412272934290809810c984d172595d282391623c05a8ae4ebb47c",
    "3D/_rels/3dmodel.model.rels": "fdca43987492239cce3dac91de57b6a115cc25eff200ce7cf89262e44d1d03db",
    "3D/Objects/object_1.model": "aba0c85996f4951ef82ccc873a68cf96a832d458936abe9275660632eebb9ed1",
    "Metadata/project_settings.config": "b8d8d5a9bf8cf4501303ea075b4542d884d0a44b5dd02b8f127923f383f658e1",
    "Metadata/plate_1.gcode.md5": "7c0fbd50ba1a5b775da6c7fabc5daac9ac36f3038c22182eaf28e08ec3a1b705",
    "Metadata/plate_1.gcode": "1cd94433bd0a786402edc0ad1c71fa7135d748a532d26a1a95686b0290713fcd",
    "Metadata/_rels/model_settings.config.rels": "5ea2c0f459aec4d25341abd431edee7890c8d2fd02efbaed4b073d04cfa11440",
    "Metadata/model_settings.config": "9526e0e298b7344584fc5ba748bc50140ed336eb0a5e18e2c40f18e85d499b7c",
    "Metadata/cut_information.xml": "f3d74f9df0e65dcb21f3392b309896fac8d83fd6abccf270b134ee25bb98287e",
    "Metadata/slice_info.config": "d5a9cf10be81403bac9867e6bf7d50e73ce0b5404df6410ea36652aba3eafed6",
    "Metadata/filament_sequence.json": "9e457664577459536d7512bf553066895dba22502a17ad79789ee272d2d569ba",
    "_rels/.rels": "eba9728f3f5482ecaee5c07f78ab85ac1b537747f60035da471f79678f858aa9",
  };
  const { createHash } = await import("node:crypto");
  for (const [name, sha] of Object.entries(py)) {
    assert.equal(createHash("sha256").update(await readZipEntry(real, name)).digest("hex"), sha, name);
  }
  assert.ok(Object.keys(py).every((n) => names.includes(n)));
});

test("stored and deflated entries, trailing comment, differing local extra", async () => {
  const files = [["a.txt", Buffer.from("hello")], ["dir/b.bin", Buffer.alloc(5000, 7)]];
  for (const method of [0, 8]) {
    const f = put(`m${method}.zip`, build(files, { method, comment: "trailing comment", localExtra: Buffer.from("xyz") }));
    assert.deepEqual(await zipEntries(f), ["a.txt", "dir/b.bin"]);
    assert.deepEqual(await readZipEntry(f, "a.txt"), files[0][1]);
    assert.deepEqual(await readZipEntry(f, "dir/b.bin"), files[1][1]);
  }
});

test("ZIP64 EOCD and extra fields", async () => {
  const files = [["one", Buffer.from("first")], ["two", Buffer.from("second entry")]];
  for (const method of [0, 8]) {
    const f = put(`z64-${method}.zip`, build(files, { method, zip64: true, comment: "c" }));
    assert.deepEqual(await zipEntries(f), ["one", "two"]);
    assert.deepEqual(await readZipEntry(f, "two"), files[1][1]);
  }
});

test("failures reject with an Error", async () => {
  const ok = build([["a", Buffer.from("hello")]]);
  const data = readFileSync(real);
  const cases = {
    truncated: [put("trunc.3mf", data.subarray(0, data.length >> 1)), "Metadata/plate_1.json"],
    "not a zip": [put("junk", Buffer.from("nope")), "a"],
    "bad local signature": [put("badsig.zip", Buffer.concat([Buffer.from("XXXX"), ok.subarray(4)])), "a"],
    "unsupported method": [put("m12.zip", build([["a", Buffer.from("hello")]], { method: 12 })), "a"],
    encrypted: [put("enc.zip", build([["a", Buffer.from("hello")]], { flags: 1 })), "a"],
    "size mismatch": [put("size.zip", build([["a", Buffer.from("hello")]], { method: 8, usize: 99 })), "a"],
    missing: [put("ok.zip", ok), "nope"],
  };
  for (const [label, [f, name]] of Object.entries(cases)) {
    await assert.rejects(readZipEntry(f, name), Error, label);
  }
  await assert.rejects(zipEntries(cases.truncated[0]), Error);
  await assert.rejects(zipEntries(cases["not a zip"][0]), Error);
});

test("bad CRC, bombs and ZIP64 bounds are rejected", async () => {
  const big = Buffer.alloc(100000, 1);
  for (const method of [0, 8]) {
    await assert.rejects(readZipEntry(put(`crc${method}.zip`, build([["a", Buffer.from("hello")]], { method, crc: 1 })), "a"), /CRC/, `crc ${method}`);
  }
  // declared usize smaller than the real inflated size: must stop at the cap, not return data
  await assert.rejects(readZipEntry(put("bomb.zip", build([["a", big]], { method: 8, usize: 10 })), "a"), /larger than declared/);
  // declared usize above the cap
  await assert.rejects(readZipEntry(put("cap.zip", build([["a", Buffer.from("hi")]], { method: 8, zip64: true, usize: 2 ** 30 })), "a"), /too large/);
  // ZIP64 subfield length runs past the extra block (into the next record)
  const lie = Buffer.concat([u16(1), u16(24), u64(5), u64(5)]);
  await assert.rejects(readZipEntry(put("z64over.zip", build([["a", Buffer.from("hello")], ["b", Buffer.alloc(40)]], { zip64: true, extra: lie })), "a"), /ZIP64/);
});

test("ZIP64 extra holding only the local header offset", async () => {
  const files = [["one", Buffer.from("first")], ["two", Buffer.from("second entry")]];
  for (const method of [0, 8]) {
    const f = put(`off-${method}.zip`, build(files, { method, offOnly: true }));
    assert.deepEqual(await readZipEntry(f, "two"), files[1][1]);
  }
});

test("data descriptor entry: zero local sizes, central directory wins", async () => {
  for (const method of [0, 8]) {
    const f = put(`dd-${method}.zip`, build([["a", Buffer.from("hello world")]], { method, flags: 8 }));
    assert.deepEqual(await readZipEntry(f, "a"), Buffer.from("hello world"));
  }
});

test("crc32 known vector: '123456789' is 0xCBF43926", async () => {
  const d = Buffer.from("123456789");
  assert.equal(crc32(d), 0xcbf43926);
  assert.deepEqual(await readZipEntry(put("kv.zip", build([["a", d]], { crc: 0xcbf43926 })), "a"), d);
  const bad = build([["a", d]], { crc: 0xcbf43926 });
  bad[bad.indexOf(d) + 3] ^= 1;
  await assert.rejects(readZipEntry(put("kv-bad.zip", bad), "a"), /CRC/);
});
