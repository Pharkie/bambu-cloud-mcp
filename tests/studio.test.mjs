import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { caBundleEnv, resolveStudio, slicerCommand, studioResources } from '../dist/studio.js';

const home = '/home/u';
const FLAT_CFG = '/home/u/.var/app/com.bambulab.BambuStudio/config/BambuStudio';
const whichOf = (map) => (name) => map[name];
const flatpakInstalled = () => true;
const noFlatpakApp = () => false;
const resolveLinux = (env, home, which, exists) => resolveStudio(env, home, which, exists, 'linux');

test('flatpak wins when present, even if bambu-studio is on PATH', () => {
  const s = resolveLinux({}, home, whichOf({ flatpak: '/usr/bin/flatpak', 'bambu-studio': '/x/bambu-studio' }), flatpakInstalled);
  assert.deepEqual(s, { kind: 'flatpak', bin: 'flatpak', configDir: FLAT_CFG });
});

test('native when flatpak is installed but Bambu Studio is not a flatpak', () => {
  const seen = [];
  const s = resolveLinux({}, home, whichOf({ flatpak: '/usr/bin/flatpak', 'bambu-studio': '/x/bambu-studio' }), (p) => (seen.push(p), false));
  assert.equal(s.kind, 'native');
  assert.deepEqual(seen, ['/home/u/.var/app/com.bambulab.BambuStudio']);
  assert.equal(resolveLinux({}, home, whichOf({ flatpak: '/usr/bin/flatpak' }), noFlatpakApp).kind, 'flatpak');
});

test('BAMBU_STUDIO_BIN: bare name goes through which, relative path becomes absolute', () => {
  const w = whichOf({ 'bambu-studio': '/x/bambu-studio' });
  assert.equal(resolveLinux({ BAMBU_STUDIO_BIN: 'bambu-studio' }, home, w).bin, '/x/bambu-studio');
  assert.equal(resolveLinux({ BAMBU_STUDIO_BIN: 'nope' }, home, w).bin, 'nope');
  assert.equal(resolveLinux({ BAMBU_STUDIO_BIN: './bs' }, home, w).bin, path.resolve('./bs'));
});

test('native when no flatpak but bambu-studio on PATH', () => {
  const s = resolveLinux({}, home, whichOf({ 'bambu-studio': '/x/bambu-studio' }));
  assert.deepEqual(s, { kind: 'native', bin: '/x/bambu-studio', configDir: '/home/u/.config/BambuStudio' });
});

test('falls back to flatpak when nothing is found', () => {
  assert.equal(resolveLinux({}, home, whichOf({})).kind, 'flatpak');
});

test('BAMBU_STUDIO_BIN forces native; BAMBU_STUDIO_CONFIG overrides the config dir', () => {
  const s = resolveLinux({ BAMBU_STUDIO_BIN: '/opt/bs', BAMBU_STUDIO_CONFIG: '/cfg' }, home, whichOf({ flatpak: '/usr/bin/flatpak' }));
  assert.deepEqual(s, { kind: 'native', bin: '/opt/bs', configDir: '/cfg' });
  assert.equal(resolveLinux({ BAMBU_STUDIO_CONFIG: '/cfg' }, home, whichOf({})).configDir, '/cfg');
});

const MAC_BIN = '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio';
const MAC_CFG = '/home/u/Library/Application Support/BambuStudio';
const resolveMac = (env, which = whichOf({})) => resolveStudio(env, home, which, () => {
  assert.fail('macOS detection must not inspect Flatpak paths');
}, 'darwin');

test('macOS uses the installed app bundle and Application Support config by default', () => {
  assert.deepEqual(resolveMac({}, whichOf({ flatpak: '/usr/bin/flatpak' })),
    { kind: 'native', bin: MAC_BIN, configDir: MAC_CFG });
});

test('macOS discovers native executables on PATH', () => {
  assert.equal(resolveMac({}, whichOf({ 'bambu-studio': '/usr/local/bin/bambu-studio' })).bin, '/usr/local/bin/bambu-studio');
  assert.equal(resolveMac({}, whichOf({ BambuStudio: '/opt/bin/BambuStudio' })).bin, '/opt/bin/BambuStudio');
});

test('macOS respects binary and config environment overrides', () => {
  const w = whichOf({ custom: '/bin/custom', BambuStudio: MAC_BIN });
  assert.deepEqual(resolveMac({ BAMBU_STUDIO_BIN: 'custom', BAMBU_STUDIO_CONFIG: '/custom/config' }, w),
    { kind: 'native', bin: '/bin/custom', configDir: '/custom/config' });
  assert.deepEqual(resolveMac({ BAMBU_STUDIO_BIN: './bs' }, w),
    { kind: 'native', bin: path.resolve('./bs'), configDir: MAC_CFG });
  assert.equal(resolveMac({ BAMBU_STUDIO_CONFIG: '/custom/config' }).configDir, '/custom/config');
});

test('slicerCommand wraps flatpak and runs native directly', () => {
  assert.deepEqual(slicerCommand({ kind: 'flatpak', bin: 'flatpak', configDir: '' }, ['--slice', '0'], home),
    ['flatpak', ['run', '--command=bambu-studio', '--filesystem=/home/u', 'com.bambulab.BambuStudio', '--slice', '0']]);
  assert.deepEqual(slicerCommand({ kind: 'native', bin: '/x/bs', configDir: '' }, ['--slice', '0'], home), ['/x/bs', ['--slice', '0']]);
});

const tmp = () => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'studio-test-'));
const cert = (root) => {
  fs.mkdirSync(path.join(root, 'cert'), { recursive: true });
  fs.writeFileSync(path.join(root, 'cert', 'slicer_base64.cer'), 'x');
  return root;
};
const appImage = (dir) => {
  const bin = path.join(dir, 'bs.AppImage');
  fs.writeFileSync(bin, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 0x41, 0x49, 0x02]), Buffer.alloc(32)]));
  return bin;
};

test('resources: env override and flatpak sandbox path', async () => {
  const native = { kind: 'native', bin: '/x', configDir: '' };
  assert.equal(await studioResources(native, { BAMBU_STUDIO_RESOURCES: '/res' }, home), '/res');
  assert.equal(await studioResources({ kind: 'flatpak', bin: 'flatpak', configDir: '' }, {}, home), '/app/share/BambuStudio');
});

test('resources: AppImage is extracted once and reused', async () => {
  const dir = tmp(), h = tmp();
  const bin = appImage(dir);
  let calls = 0;
  const exec = async (b, args, cwd) => {
    calls++;
    assert.equal(b, bin);
    assert.deepEqual(args, ['--appimage-extract', 'resources/cert/*']);
    cert(path.join(cwd, 'squashfs-root', 'resources'));
  };
  const s = { kind: 'native', bin, configDir: '' };
  const a = await studioResources(s, {}, h, exec);
  assert.ok(a.startsWith(path.join(h, '.bambu-mcp', 'studio-res')));
  assert.ok(a.endsWith(path.join('squashfs-root', 'resources')));
  assert.ok(fs.existsSync(path.join(a, 'cert', 'slicer_base64.cer')));
  assert.equal(await studioResources(s, {}, h, exec), a);
  assert.equal(calls, 1);
  // a changed binary gets a fresh cache dir
  fs.appendFileSync(bin, 'more');
  assert.notEqual(await studioResources(s, {}, h, exec), a);
  assert.equal(calls, 2);
});

test('resources: concurrent extraction leaves one cache and no temp dirs', async () => {
  const dir = tmp(), h = tmp();
  const bin = appImage(dir);
  const exec = async (_b, _a, cwd) => { await new Promise((r) => setTimeout(r, 20)); cert(path.join(cwd, 'squashfs-root', 'resources')); };
  const s = { kind: 'native', bin, configDir: '' };
  const [a, b] = await Promise.all([studioResources(s, {}, h, exec), studioResources(s, {}, h, exec)]);
  assert.equal(a, b);
  assert.deepEqual(fs.readdirSync(path.join(h, '.bambu-mcp', 'studio-res')).filter((n) => n.includes('.tmp-')), []);
});

test('resources: failed extraction removes its temp dir', async () => {
  const dir = tmp(), h = tmp();
  const s = { kind: 'native', bin: appImage(dir), configDir: '' };
  await assert.rejects(studioResources(s, {}, h, async () => {}), /Could not extract/);
  await assert.rejects(studioResources(s, {}, h, async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(fs.readdirSync(path.join(h, '.bambu-mcp', 'studio-res')), []);
});

test('resources: a directory is not a binary', async () => {
  await assert.rejects(studioResources({ kind: 'native', bin: tmp(), configDir: '' }, {}, tmp()), /binary not found.*BAMBU_STUDIO_RESOURCES/);
});

test('resources: non-AppImage searches next to the binary', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'bin'));
  const bin = path.join(root, 'bin', 'bambu-studio');
  fs.writeFileSync(bin, '#!/bin/sh\n');
  cert(path.join(root, 'share', 'BambuStudio'));
  assert.equal(await studioResources({ kind: 'native', bin, configDir: '' }, {}, tmp()), path.join(root, 'bin', '..', 'share', 'BambuStudio'));
});

test('resources: macOS app bundle finds its certificate through the executable or a symlink', async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const contents = path.join(root, 'BambuStudio.app', 'Contents');
  const bin = path.join(contents, 'MacOS', 'BambuStudio');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, 'fake macOS binary');
  const resources = cert(path.join(contents, 'Resources'));
  const alias = path.join(root, 'bambu-studio');
  fs.symlinkSync(bin, alias);
  for (const executable of [bin, alias]) {
    assert.equal(await studioResources({ kind: 'native', bin: executable, configDir: '' }, {}, root,
      async () => assert.fail('app bundles must not be extracted')), resources);
  }
});

test('resources: tells the user what to set when nothing is found', async () => {
  const root = tmp();
  const bin = path.join(root, 'bambu-studio');
  fs.writeFileSync(bin, '#!/bin/sh\n');
  await assert.rejects(studioResources({ kind: 'native', bin, configDir: '' }, {}, tmp()), /BAMBU_STUDIO_RESOURCES/);
});

test('native agent gets the distro CA bundle unless the user chose one', () => {
  const has = (...files) => (f) => files.includes(f);
  assert.deepEqual(caBundleEnv({}, has('/etc/ssl/certs/ca-certificates.crt')), { SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt' });
  assert.deepEqual(caBundleEnv({}, has('/etc/pki/tls/certs/ca-bundle.crt')), { SSL_CERT_FILE: '/etc/pki/tls/certs/ca-bundle.crt' });
  assert.deepEqual(caBundleEnv({ SSL_CERT_FILE: '/x.pem' }, has('/etc/ssl/certs/ca-certificates.crt')), {});
  assert.deepEqual(caBundleEnv({ SSL_CERT_DIR: '/certs' }, has('/etc/ssl/certs/ca-certificates.crt')), {});
  assert.deepEqual(caBundleEnv({}, has()), {});
});

test('whichOnPath returns an absolute path for a relative PATH entry', async () => {
  const { whichOnPath } = await import('../dist/studio.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'which-'));
  fs.writeFileSync(path.join(dir, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
  const rel = path.relative(process.cwd(), dir);
  assert.equal(whichOnPath('tool', { PATH: rel }), path.join(dir, 'tool'));
});
