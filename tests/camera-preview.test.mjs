import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerCloudTools } from '../dist/tools/cloud.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { helperPath, previewEnv, previewPaths, previewTarget, readPreview, validPreview } from '../dist/camera-preview.js';

const printer = { id: 'fixture', host: '192.168.1.2', serialNumber: '20P000000000000', accessCode: 'test1234' };

test('direct reads require an X2D serial, private IPv4 and a LAN code', () => {
  assert.ok(previewTarget(printer));
  for (const invalid of [{ serialNumber: '20P' }, { serialNumber: '00M000000000000' },
    { host: '127.0.0.1' }, { host: '172.32.0.1' }, { host: 'printer.local' }, { host: '10.0.0.1?port=80' },
    { accessCode: undefined }, { accessCode: '' }, { accessCode: 'bad&key=value' }]) {
    assert.equal(previewTarget({ ...printer, ...invalid }), false);
  }
});

test('empty, truncated, oversized and non-JPEG replies are discarded', () => {
  const data = Buffer.concat([Buffer.from([255, 216]), Buffer.alloc(128), Buffer.from([255, 217])]);
  assert.ok(validPreview(data));
  for (const bad of [null, Buffer.alloc(0), Buffer.alloc(1024), data.subarray(1), data.subarray(0, -1),
    Buffer.concat([data, Buffer.alloc(8 * 1024 * 1024), data])]) assert.equal(validPreview(bad), false);
});

async function tools(t, live, preview) {
  const server = new McpServer({ name: 'fixture', version: '1' });
  const client = new Client({ name: 'client', version: '1' });
  const fleet = { resolvePrinters: id => id === printer.id ? [{ config: printer }] : [] };
  registerCloudTools(server, fleet, {}, live, undefined, undefined, preview);
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b);
  await client.connect(a);
  return (name, source) => client.callTool({ name, arguments: { printer: printer.id, source } });
}

test('preview is labelled and isolated from live snapshots and bed checks', async t => {
  let previews = 0, live = 0;
  const call = await tools(t, async () => {
    live++;
    return { type: 'image', mimeType: 'image/jpeg', data: 'YWJj' };
  }, async config => {
    assert.equal(config, printer);
    previews++;
    return Buffer.from('preview');
  });
  const r = await call('camera_snapshot', 'preview');
  assert.match(r.content[0].text, /preview.*age unknown.*bed clearance/i);
  assert.deepEqual(r.content[1], { type: 'image', mimeType: 'image/jpeg', data: 'cHJldmlldw==' });
  assert.equal(live, 0);
  assert.match((await call('camera_snapshot')).content[0].text, /Live frame/);
  assert.equal((await call('check_bed_clear')).structuredContent.evidence, 'live_frame');
  assert.equal(previews, 1);
  assert.equal(live, 2);
});

test('a failed preview never substitutes another source or exposes plugin errors', async t => {
  let live = 0;
  const call = await tools(t, async () => { live++; }, async () => { throw Error('private'); });
  const r = await call('camera_snapshot', 'preview');
  assert.equal(r.isError, true);
  assert.equal(r.content.length, 1);
  assert.match(r.content[0].text, /preview unavailable/);
  assert.doesNotMatch(r.content[0].text, /private/);
  assert.equal(live, 0);
});

const HOME = '/home/u';
test('POSIX plugin and CA defaults are unchanged; a colon would split LD_LIBRARY_PATH', () => {
  assert.deepEqual(previewPaths({}, 'linux', HOME), null); // no Linux CA default
  const so = `${HOME}/.var/app/com.bambulab.BambuStudio/config/BambuStudio/plugins/libbambu_networking.so`;
  assert.deepEqual(previewPaths({ BAMBU_PREVIEW_CA: '/ca.cer' }, 'linux', HOME), { plugin: so, ca: '/ca.cer' });
  assert.deepEqual(previewPaths({}, 'darwin', HOME), {
    plugin: `${HOME}/Library/Application Support/BambuStudio/plugins/libbambu_networking.dylib`,
    ca: '/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer' });
  for (const plugin of ['/a:b/lib.so', 'lib.so', 'C:\\x\\bambu_networking.dll'])
    assert.equal(previewPaths({ BAMBU_PREVIEW_PLUGIN: plugin, BAMBU_PREVIEW_CA: '/ca' }, 'linux', HOME), null);
  assert.equal(previewPaths({ BAMBU_PREVIEW_CA: 'ca.cer' }, 'darwin', HOME), null);
  assert.equal(previewPaths({ BAMBU_PREVIEW_CA: '/ca' }, 'freebsd', HOME), null);
  assert.deepEqual(previewEnv('/p/lib.so', '/tmp/prof', 'linux'), { HOME: '/tmp/prof', LD_LIBRARY_PATH: '/p' });
});

const WIN = { APPDATA: 'C:\\Users\\J\u00f6rg\\AppData\\Roaming', ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\WINDOWS' };
test('Windows defaults: the networking DLL in APPDATA and the printer CA beside Studio', () => {
  assert.deepEqual(previewPaths(WIN, 'win32', 'C:\\Users\\J\u00f6rg'), {
    plugin: 'C:\\Users\\J\u00f6rg\\AppData\\Roaming\\BambuStudio\\plugins\\bambu_networking.dll',
    ca: 'C:\\Program Files\\Bambu Studio\\resources\\cert\\printer.cer' });
  assert.equal(previewPaths({ ...WIN, BAMBU_PREVIEW_CA: 'D:\\ca.cer' }, 'win32', 'C:\\h').ca, 'D:\\ca.cer');
});

test('Windows plugin paths: drive and UNC are fine, relative and ; are not', () => {
  const ok = (plugin) => previewPaths({ ...WIN, BAMBU_PREVIEW_PLUGIN: plugin }, 'win32', 'C:\\h')?.plugin;
  for (const p of ['D:\\x\\bambu_networking.dll', 'd:/x/bambu_networking.dll', '\\\\srv\\share\\bambu_networking.dll'])
    assert.equal(ok(p), p);
  for (const p of ['bambu_networking.dll', '\\x\\bambu_networking.dll', 'C:x.dll', 'C:\\a;b\\bambu_networking.dll', '/x/lib.so'])
    assert.equal(ok(p), undefined, p);
  assert.equal(previewPaths({ ...WIN, BAMBU_PREVIEW_CA: 'ca.cer' }, 'win32', 'C:\\h'), null);
});

test('Windows helper is bambu_preview.exe and its env is PATH-based', () => {
  assert.equal(path.basename(helperPath('win32')), 'bambu_preview.exe');
  assert.equal(path.basename(helperPath('linux')), 'bambu_preview');
  const prof = 'C:\\Users\\J\u00f6rg\\AppData\\Local\\Temp\\bambu-preview-x';
  assert.deepEqual(previewEnv('C:\\Users\\J\u00f6rg\\AppData\\Roaming\\BambuStudio\\plugins\\bambu_networking.dll', prof, 'win32', WIN), {
    USERPROFILE: prof, HOME: prof, TEMP: prof, TMP: prof, SystemRoot: 'C:\\WINDOWS',
    PATH: 'C:\\Users\\J\u00f6rg\\AppData\\Roaming\\BambuStudio\\plugins;C:\\WINDOWS\\System32' });
  assert.equal(previewEnv('C:\\p\\x.dll', prof, 'win32', {}).PATH, 'C:\\p;C:\\Windows\\System32');
});

test('a binary preview with CR and LF bytes comes back intact', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jpeg = Buffer.concat([Buffer.from([255, 216, 13, 10, 10, 13, 26, 0]), Buffer.alloc(120, 10), Buffer.from([13, 10, 255, 217])]);
  // the helper gets [plugin, profile]: with node as the helper, the "plugin" is the fake script
  const script = path.join(dir, 'fake.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
let input = '';
process.stdin.on('data', (d) => { input += d; }).on('end', () => {
  if (input !== '192.168.1.2\\ntest1234\\n') process.exit(1);
  fs.writeSync(1, Buffer.from(${JSON.stringify([...jpeg])}));
});
`);
  const data = await readPreview(printer, script, dir, process.execPath);
  assert.ok(data.equals(jpeg));
  assert.ok(validPreview(data));
});
