import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { caBundleEnv, resolveStudio as platformStudio, slicerCommand, studioResources } from '../dist/studio.js';

const resolveStudio = (env, home, which, exists) => platformStudio(env, home, which, exists, 'linux');

const home = '/home/u';
const FLAT_CFG = '/home/u/.var/app/com.bambulab.BambuStudio/config/BambuStudio';
const whichOf = (map) => (name) => map[name];
const flatpakInstalled = () => true;
const noFlatpakApp = () => false;

test('flatpak wins when present, even if bambu-studio is on PATH', () => {
  const s = resolveStudio({}, home, whichOf({ flatpak: '/usr/bin/flatpak', 'bambu-studio': '/x/bambu-studio' }), flatpakInstalled);
  assert.deepEqual(s, { kind: 'flatpak', bin: 'flatpak', configDir: FLAT_CFG });
});

test('native when flatpak is installed but Bambu Studio is not a flatpak', () => {
  const seen = [];
  const s = resolveStudio({}, home, whichOf({ flatpak: '/usr/bin/flatpak', 'bambu-studio': '/x/bambu-studio' }), (p) => (seen.push(p), false));
  assert.equal(s.kind, 'native');
  assert.deepEqual(seen, ['/home/u/.var/app/com.bambulab.BambuStudio']);
  assert.equal(resolveStudio({}, home, whichOf({ flatpak: '/usr/bin/flatpak' }), noFlatpakApp).kind, 'flatpak');
});

test('BAMBU_STUDIO_BIN: bare name goes through which, relative path becomes absolute', () => {
  const w = whichOf({ 'bambu-studio': '/x/bambu-studio' });
  assert.equal(resolveStudio({ BAMBU_STUDIO_BIN: 'bambu-studio' }, home, w).bin, '/x/bambu-studio');
  assert.equal(resolveStudio({ BAMBU_STUDIO_BIN: 'nope' }, home, w).bin, 'nope');
  assert.equal(resolveStudio({ BAMBU_STUDIO_BIN: './bs' }, home, w).bin, path.posix.resolve('./bs'));
});

test('native when no flatpak but bambu-studio on PATH', () => {
  const s = resolveStudio({}, home, whichOf({ 'bambu-studio': '/x/bambu-studio' }));
  assert.deepEqual(s, { kind: 'native', bin: '/x/bambu-studio', configDir: '/home/u/.config/BambuStudio' });
});

test('falls back to flatpak when nothing is found', () => {
  assert.equal(resolveStudio({}, home, whichOf({})).kind, 'flatpak');
});

test('BAMBU_STUDIO_BIN forces native; BAMBU_STUDIO_CONFIG overrides the config dir', () => {
  const s = resolveStudio({ BAMBU_STUDIO_BIN: '/opt/bs', BAMBU_STUDIO_CONFIG: '/cfg' }, home, whichOf({ flatpak: '/usr/bin/flatpak' }));
  assert.deepEqual(s, { kind: 'native', bin: '/opt/bs', configDir: '/cfg' });
  assert.equal(resolveStudio({ BAMBU_STUDIO_CONFIG: '/cfg' }, home, whichOf({})).configDir, '/cfg');
});

test('slicerCommand wraps flatpak and runs native directly', () => {
  assert.deepEqual(slicerCommand({ kind: 'flatpak', bin: 'flatpak', configDir: '' }, ['--slice', '0'], home),
    ['flatpak', ['run', '--command=bambu-studio', '--filesystem=/home/u', 'com.bambulab.BambuStudio', '--slice', '0']]);
  assert.deepEqual(slicerCommand({ kind: 'native', bin: '/x/bs', configDir: '' }, ['--slice', '0'], home, {}), ['/x/bs', ['--slice', '0']]);
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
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
  assert.equal(await studioResources({ kind: 'native', bin, configDir: '' }, {}, tmp()), fs.realpathSync(path.join(root, 'share', 'BambuStudio')));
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

test('whichOnPath returns an absolute path for a relative PATH entry', { skip: process.platform === 'win32' && 'POSIX lookup: needs the execute bit and no PATHEXT' }, async () => {
  const { whichOnPath } = await import('../dist/studio.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'which-'));
  fs.writeFileSync(path.join(dir, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
  const rel = path.relative(process.cwd(), dir);
  assert.equal(whichOnPath('tool', { PATH: rel }), path.join(dir, 'tool'));
});

test('macOS detects the app bundle, prefers /Applications, and does not default to Flatpak', () => {
  const system = '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio';
  const local = '/home/u/Applications/BambuStudio.app/Contents/MacOS/BambuStudio';
  const cfg = '/home/u/Library/Application Support/BambuStudio';
  const which = whichOf({flatpak: '/usr/bin/flatpak'});
  assert.deepEqual(platformStudio({}, home, which, () => true, 'darwin'), {kind:'native', bin:system, configDir:cfg});
  assert.equal(platformStudio({}, home, which, f => f === local, 'darwin').bin, local);
  assert.equal(platformStudio({}, home, which, () => false, 'darwin').bin, system);
  const onPath = whichOf({ 'bambu-studio': '/bin/bambu-studio' });
  assert.equal(platformStudio({}, home, onPath, () => false, 'darwin').bin, '/bin/bambu-studio');
  assert.deepEqual(platformStudio({BAMBU_STUDIO_BIN:'/custom/Studio', BAMBU_STUDIO_CONFIG:'/cfg'}, home, which, () => true, 'darwin'), {kind:'native', bin:'/custom/Studio', configDir:'/cfg'});
});

test('macOS resources resolve beside the bundle executable', async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const contents = path.join(root, 'BambuStudio.app', 'Contents');
  const macos = path.join(contents, 'MacOS');
  fs.mkdirSync(macos, {recursive:true});
  const bin = path.join(macos, 'BambuStudio');
  fs.writeFileSync(bin, 'fake-binary');
  const res = cert(path.join(contents, 'Resources'));
  assert.equal(await studioResources({kind:'native', bin, configDir:''}, {}, home), fs.realpathSync(res));
});

test('native slicing passes a separate data directory as a single argument', () => {
  const native = {kind:'native', bin:'/Applications/BambuStudio.app/Contents/MacOS/BambuStudio',configDir:''};
  assert.deepEqual(slicerCommand(native, ['--slice','0'], home, {BAMBU_STUDIO_DATA_DIR:'/isolated data'}),
    [native.bin, ['--datadir','/isolated data','--slice','0']]);
});

const WIN_HOME = 'C:\\Users\\Jörg';
const WIN_ENV = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  LOCALAPPDATA: 'C:\\Users\\Jörg\\AppData\\Local', APPDATA: 'C:\\Users\\Jörg\\AppData\\Roaming' };
const WIN_PF = 'C:\\Program Files\\Bambu Studio\\bambu-studio.exe';
const WIN_CFG = 'C:\\Users\\Jörg\\AppData\\Roaming\\BambuStudio';

test('Windows finds Studio under Program Files, x86, then the per-user install', () => {
  const which = whichOf({ flatpak: 'C:\\x\\flatpak.exe' });
  assert.deepEqual(platformStudio(WIN_ENV, WIN_HOME, which, (f) => f === WIN_PF, 'win32'), { kind: 'native', bin: WIN_PF, configDir: WIN_CFG });
  const x86 = 'C:\\Program Files (x86)\\Bambu Studio\\bambu-studio.exe';
  assert.equal(platformStudio(WIN_ENV, WIN_HOME, which, (f) => f === x86, 'win32').bin, x86);
  const user = 'C:\\Users\\Jörg\\AppData\\Local\\Programs\\Bambu Studio\\bambu-studio.exe';
  assert.equal(platformStudio(WIN_ENV, WIN_HOME, which, (f) => f === user, 'win32').bin, user);
  // nothing installed: PATH, then the first candidate
  assert.equal(platformStudio(WIN_ENV, WIN_HOME, whichOf({ 'bambu-studio.exe': 'D:\\bs\\bambu-studio.exe' }), () => false, 'win32').bin, 'D:\\bs\\bambu-studio.exe');
  assert.equal(platformStudio(WIN_ENV, WIN_HOME, which, () => false, 'win32').bin, WIN_PF);
});

test('Windows defaults Program Files and APPDATA when unset; BAMBU_STUDIO_CONFIG still wins', () => {
  const s = platformStudio({}, WIN_HOME, whichOf({}), () => false, 'win32');
  assert.deepEqual(s, { kind: 'native', bin: WIN_PF, configDir: WIN_CFG });
  assert.equal(platformStudio({ ...WIN_ENV, BAMBU_STUDIO_CONFIG: 'D:\\cfg' }, WIN_HOME, whichOf({}), () => false, 'win32').configDir, 'D:\\cfg');
});

test('Windows BAMBU_STUDIO_BIN: backslash, forward-slash and drive paths are paths, a bare name goes through which', () => {
  const w = whichOf({ 'bambu-studio': 'C:\\bin\\bambu-studio.exe' });
  const run = (v) => platformStudio({ ...WIN_ENV, BAMBU_STUDIO_BIN: v }, WIN_HOME, w, () => false, 'win32').bin;
  assert.equal(run('D:\\Apps\\Bambu Studio\\bambu-studio.exe'), 'D:\\Apps\\Bambu Studio\\bambu-studio.exe');
  assert.equal(run('D:/Apps/Bambu Studio/bambu-studio.exe'), 'D:\\Apps\\Bambu Studio\\bambu-studio.exe');
  assert.equal(run('bambu-studio'), 'C:\\bin\\bambu-studio.exe');
  assert.equal(run('nope'), 'nope');
});

test('whichOnPath on Windows splits PATH on ; and tries PATHEXT', async () => {
  const { whichOnPath } = await import('../dist/studio.js');
  const a = tmp(), b = tmp();
  fs.writeFileSync(path.join(b, 'tool.EXE'), 'MZ'); // not executable: an existing file is enough on Windows
  fs.writeFileSync(path.join(b, 'Python.exe'), 'MZ');
  assert.equal(whichOnPath('tool', { PATH: `${a};${b}`, PATHEXT: '.COM;.EXE' }, 'win32'), path.join(b, 'tool.EXE'));
  assert.equal(whichOnPath('tool', { PATH: `${a};${b}`, PATHEXT: '.COM;.BAT' }, 'win32'), undefined);
  // a name that already has a PATHEXT extension is tried as-is, whatever the casing
  assert.equal(whichOnPath('Python.exe', { PATH: `${a};${b}`, PATHEXT: '.com;.exe' }, 'win32'), path.join(b, 'Python.exe'));
  // default PATHEXT
  assert.equal(whichOnPath('tool', { PATH: b }, 'win32'), path.join(b, 'tool.EXE'));
  // POSIX still needs the execute bit (a Windows host has no X_OK to check)
  if (process.platform !== 'win32') assert.equal(whichOnPath('tool.EXE', { PATH: b }, 'linux'), undefined);
});

test('Windows resources sit next to the exe; a PE binary is not an AppImage', async () => {
  const root = path.join(tmp(), 'Bambu Studio');
  fs.mkdirSync(root);
  const bin = path.join(root, 'bambu-studio.exe');
  fs.writeFileSync(bin, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]));
  const res = cert(path.join(root, 'resources'));
  const s = { kind: 'native', bin, configDir: '' };
  assert.equal(await studioResources(s, {}, tmp(), undefined, 'win32'), fs.realpathSync(res));
  await assert.rejects(studioResources(s, {}, tmp(), undefined, 'linux'), /BAMBU_STUDIO_RESOURCES/);
});
