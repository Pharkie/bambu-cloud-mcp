import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CloudAgent, flatpakAgentArgs } from '../dist/cloud-agent.js';

// a stand-in agent: records each spawn, prints the ready line, then idles
function fakeAgent() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-test-'));
  const mark = path.join(dir, 'spawns');
  const bin = path.join(dir, 'agent.sh');
  fs.writeFileSync(bin, `#!/bin/sh\necho x >> ${mark}\necho '{"ready":true,"logged_in":true}'\nexec cat >/dev/null\n`, { mode: 0o755 });
  const spawns = () => (fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8').split('\n').filter(Boolean).length : 0);
  return { bin, spawns };
}
const deferred = () => { let resolve; const promise = new Promise((r) => (resolve = r)); return { promise, resolve }; };
const settle = () => new Promise((r) => setTimeout(r, 150));

process.env.BAMBU_STUDIO_BIN = '/nonexistent/bambu-studio'; // forces the native branch; resources are injected

test('stop() while resources are pending means nothing is spawned', async () => {
  const { bin, spawns } = fakeAgent();
  const d = deferred();
  const agent = new CloudAgent(bin, () => d.promise);
  const call = agent.call('x');
  agent.stop();
  d.resolve('/res');
  await assert.rejects(call, /could not start/);
  await settle();
  assert.equal(spawns(), 0);
});

test('a superseded start does not spawn or clobber the newer one', async t => {
  const { bin, spawns } = fakeAgent();
  const ds = [deferred(), deferred()];
  let n = 0;
  const agent = new CloudAgent(bin, () => ds[n++].promise);
  t.after(() => agent.stop());
  const a = agent.call('x');
  a.catch(() => {});
  agent.stop();
  const b = agent.call('x', {}, 500);
  ds[1].resolve('/res');
  await settle();
  ds[0].resolve('/res'); // the old start finishes last
  await assert.rejects(a, /could not start/);
  // The request timer starts only after the fake agent reports ready.
  assert.match((await b).error, /timed out/);
  assert.equal(spawns(), 1);
});

// the arg list main passed to flatpak, before overrides existed
const MAIN_ARGS = (bin, home, uuid, extra = []) => [
  'run', `--command=${bin}`, `--filesystem=${path.dirname(bin)}`, `--filesystem=${home}`,
  `--env=BAMBU_SLICER_UUID=${uuid}`, ...extra, 'com.bambulab.BambuStudio',
];

test('flatpak args without overrides equal main', () => {
  const o = { home: '/h', uuid: 'u1', accessCode: '' };
  assert.deepEqual(flatpakAgentArgs('/a/agent', {}, o), MAIN_ARGS('/a/agent', '/h', 'u1'));
  assert.deepEqual(flatpakAgentArgs('/a/agent', { BAMBU_AGENT_LOG: '/l' }, { ...o, accessCode: 'c' }),
    MAIN_ARGS('/a/agent', '/h', 'u1', ['--env-fd=3', '--env=BAMBU_AGENT_DEBUG=1']));
});

test('flatpak args pass config/resources overrides; access code never in args', () => {
  const a = flatpakAgentArgs('/a/agent', { BAMBU_STUDIO_CONFIG: '/c', BAMBU_STUDIO_RESOURCES: '/r' }, { home: '/h', uuid: 'u1', accessCode: 'secret' });
  assert.deepEqual(a, MAIN_ARGS('/a/agent', '/h', 'u1', ['--env-fd=3', '--filesystem=/c', '--env=BAMBU_CFG=/c', '--filesystem=/r', '--env=BAMBU_RES=/r']));
  assert.ok(!a.join(' ').includes('secret'));
});

test('Mac agent discovery requires explicit opt-in and a native plugin, and respects LAN mode', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-agent-'));
  const prior = process.env;
  t.after(() => {
    process.env = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env = { ...prior, BAMBU_AGENT_BIN: path.join(dir, 'agent'), BAMBU_STUDIO_CONFIG: dir };
  delete process.env.BAMBU_MAC_AGENT;
  fs.mkdirSync(path.join(dir, 'plugins'));
  fs.writeFileSync(process.env.BAMBU_AGENT_BIN, '');
  fs.writeFileSync(path.join(dir, 'plugins', 'libbambu_networking.so'), '');
  assert.equal(CloudAgent.available('linux'), true);
  assert.equal(CloudAgent.available('darwin'), false);
  process.env.BAMBU_MAC_AGENT = '1';
  assert.equal(CloudAgent.available('darwin'), false);
  fs.writeFileSync(path.join(dir, 'plugins', 'libbambu_networking.dylib'), '');
  assert.equal(CloudAgent.available('darwin'), true);
  delete process.env.BAMBU_MAC_AGENT;
  assert.equal(CloudAgent.available('darwin'), false);
  process.env.BAMBU_MAC_AGENT = '1';
  process.env.BAMBU_TRANSPORT = 'lan';
  const { getCloudAgent } = await import('../dist/cloud-agent.js');
  assert.equal(getCloudAgent(), undefined);
});
