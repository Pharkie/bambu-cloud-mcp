import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerCloudTools } from '../dist/tools/cloud.js';
import { inspectionProfile } from '../dist/bed-inspection-models.js';

async function withTool(t, capture, mqtt, prefix = '00W') {
  const server = new McpServer({ name: 'fixture', version: '1.0.0' });
  const client = new Client({ name: 'fixture-client', version: '1.0.0' });
  const config = { id: 'fixture-x1', serialNumber: prefix + '0'.repeat(12), model: 'X1' };
  registerCloudTools(server, { resolvePrinters: id => id === 'fixture-x1' ? [{ config, mqtt }] : [] }, {}, capture);
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b);
  await client.connect(a);
  return client;
}

test('bed preflight publishes a read-only tool and returns image evidence, not clearance', async t => {
  const image = { type: 'image', mimeType: 'image/jpeg', data: '/9j/2Q==' };
  const client = await withTool(t, async config => { assert.equal(config.id, 'fixture-x1'); return image; });
  assert.equal((await client.listTools()).tools.find(x => x.name === 'check_bed_clear').annotations.readOnlyHint, true);
  const r = await client.callTool({ name: 'check_bed_clear', arguments: { printer: 'fixture-x1' } });
  assert.deepEqual(r.structuredContent, { bed_clearance: 'unknown', evidence: 'live_frame' });
  assert.deepEqual(r.content[1], image);
  assert.match(r.content[0].text, /not authorization to print/);
});

for (const capture of [async () => null, async () => { throw new Error('private decoder details'); }]) {
  test(`missing or failed stream returns unknown, without old frames or decoder details (${capture.toString()})`, async t => {
    const client = await withTool(t, capture);
    const r = await client.callTool({ name: 'check_bed_clear', arguments: { printer: 'fixture-x1' } });
    assert.deepEqual(r.structuredContent, { bed_clearance: 'unknown', evidence: 'unavailable' });
    assert.equal(r.content.length, 1);
    assert.match(r.content[0].text, /Ask for physical confirmation/);
    assert.doesNotMatch(r.content[0].text, /private decoder details/);
  });
}

test('an unresolved printer never reaches the capture operation', async t => {
  let calls = 0;
  const client = await withTool(t, async () => { calls++; return null; });
  const r = await client.callTool({ name: 'check_bed_clear', arguments: { printer: 'other' } });
  assert.equal(r.isError, true);
  assert.equal(calls, 0);
});

test('real MCP capture uses configured executable and discards output on failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-camera-test-'));
  const exe = join(dir, 'live-adapter');
  const vars = ['BAMBU_STUDIO_CAMERA_CAPTURE', 'BAMBU_STUDIO_CAMERA_PRINTER'];
  const previous = vars.map(k => process.env[k]);
  t.after(async () => {
    vars.forEach((k, i) => previous[i] === undefined ? delete process.env[k] : process.env[k] = previous[i]);
    await rm(dir, { recursive: true, force: true });
  });
  const jpeg = Buffer.concat([Buffer.from('ffd8', 'hex'), Buffer.alloc(128), Buffer.from('ffd9', 'hex')]);
  const script = `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.argv[2],Buffer.from('${jpeg.toString('hex')}','hex'));`;
  await writeFile(exe, script, { mode: 0o700 });
  process.env.BAMBU_STUDIO_CAMERA_CAPTURE = exe;
  process.env.BAMBU_STUDIO_CAMERA_PRINTER = 'fixture-x1';
  const client = await withTool(t);
  const call = () => client.callTool({ name: 'check_bed_clear', arguments: { printer: 'fixture-x1' } });
  const r = await call();
  assert.equal(r.structuredContent.evidence, 'live_frame');
  assert.equal(r.content[1].data, jpeg.toString('base64'));
  await writeFile(exe, `${script}\nprocess.exit(1);`);
  const failed = await call();
  assert.deepEqual(failed.structuredContent, { bed_clearance: 'unknown', evidence: 'unavailable' });
  assert.equal(failed.content.length, 1);
});

test('supervised MCP inspection verifies printer telemetry, not adapter stdout', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-home-test-'));
  const exe = join(dir, 'home-adapter');
  const audit = join(dir, 'dispatch');
  const vars = { BAMBU_STUDIO_HOME_INSPECT: exe, BAMBU_STUDIO_CAMERA_CAPTURE: exe, BAMBU_STUDIO_CAMERA_PRINTER: 'fixture-x1' };
  const old = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  t.after(async () => {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(exe, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(audit)}, process.argv[2]+'\\n'); console.log('HOME_REQUESTED');`, {mode: 0o700});
  const {readFile} = await import('node:fs/promises');
  const image = {type:'image',mimeType:'image/jpeg',data:'/9j/2Q=='};
  let captures = 0;
  let seq = [];
  const client = await withTool(t, async () => { captures++; return image; }, {requestInspectionStatus: async () => ({
    _cached_at: new Date().toISOString(), gcode_state:'FINISH', print_error:0, nozzle_target_temper:0, bed_target_temper:0, home_flag: 8, ...seq.shift(),
  })});
  const call = (confirmed = true) => client.callTool({name:'home_and_inspect_bed',arguments:{printer:'fixture-x1',operator_confirmed_safe_to_home:confirmed}});
  assert.ok((await call(false)).isError);
  seq = [{gcode_state:'RUNNING'}];
  assert.equal((await call()).structuredContent.home, 'not_requested');
  seq = [{home_flag:12}];
  assert.equal((await call()).structuredContent.home, 'already_homed');
  await assert.rejects(readFile(audit), {code:'ENOENT'});
  seq = [{}, {}, {home_flag:12}];
  const verified = await call();
  assert.deepEqual(verified.structuredContent, {home:'verified',bed_clearance:'unknown',evidence:'live_frame'});
  assert.deepEqual(verified.content[1], image);
  assert.equal(captures, 3);
  seq = [];
  assert.equal((await call()).structuredContent.home, 'unverified');
  assert.equal((await call()).structuredContent.home, 'blocked');
  assert.equal(await readFile(audit,'utf8'), 'fixture-x1\nfixture-x1\n');
});

test('all published model profiles select their physical axis without implying motion support', () => {
  const groups = {bed_slinger: ['030','039','26A'], core_xy: ['00M','00W','03W','01S','01P','22E','331','094','239','093','31B','20P','32X']};
  const ids = new Set();
  for (const [architecture, prefixes] of Object.entries(groups)) for (const prefix of prefixes) {
    const p = inspectionProfile(prefix + '0'.repeat(12));
    assert.equal(p.architecture, architecture);
    assert.equal(p.inspection_axis_candidate, architecture === 'bed_slinger' ? 'Y' : 'Z');
    assert.equal(p.supervised_home_candidate, prefix === '00W');
    ids.add(p.model_id);
  }
  assert.equal(ids.size, 16);
  for (const serial of [undefined, '00W', '35F'+'0'.repeat(12), 'ZZZ'+'0'.repeat(12)]) {
    assert.equal(inspectionProfile(serial).architecture, 'unknown');
    assert.equal(inspectionProfile(serial).inspection_axis_candidate, null);
  }
});

test('bed-slingers, other CoreXY and unknown models expose capability/read-only tools, never homing', async t => {
  for (const [prefix, axis] of [['039','Y'], ['01P','Z'], ['20P','Z'], ['ZZZ',null]]) {
    let telemetryCalls = 0;
    const image = {type:'image',mimeType:'image/jpeg',data:'/9j/2Q=='};
    const client = await withTool(t, async () => image, {requestInspectionStatus: async () => { telemetryCalls++; }}, prefix);
    const call = (name, args = {}) => client.callTool({name,arguments:{printer:'fixture-x1', ...args}});
    const caps = (await call('bed_inspection_capabilities')).structuredContent;
    assert.equal(caps.inspection_axis_candidate, axis);
    assert.equal(caps.supervised_home, 'unsupported');
    assert.ok(['native','external_adapter','lan_liveview_only'].includes(caps.camera_source));
    assert.equal((await call('home_and_inspect_bed',{operator_confirmed_safe_to_home:true})).structuredContent.home, 'not_requested');
    assert.equal(telemetryCalls, 0);
    assert.equal((await call('check_bed_clear')).structuredContent.evidence, 'live_frame');
  }
});
