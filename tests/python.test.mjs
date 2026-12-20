import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findPython } from '../dist/python.js';
import { whichOnPath } from '../dist/studio.js';

// exec stands in for running a Python: `works` lists interpreters that import PIL, `py` is what the launcher reports.
const fake = (works, py, ran = []) => (bin, args) => {
  ran.push(bin);
  if (bin === 'py' || /[\\/]py\.exe$/i.test(bin)) { if (py) return `${py}\r\n`; throw new Error('no py'); }
  if (works.includes(bin) && args.join(' ') === '-c import PIL') return '';
  throw new Error(`no ${bin}`);
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'python-test-'));

test('POSIX keeps the python3 search order', () => {
  assert.equal(findPython({}, 'linux', fake(['python3'])), 'python3');
  assert.equal(findPython({}, 'darwin', fake(['/opt/homebrew/bin/python3'])), '/opt/homebrew/bin/python3');
  assert.equal(findPython({ BAMBU_PYTHON: '/my/py' }, 'linux', fake(['/my/py', 'python3'])), '/my/py');
  assert.equal(findPython({}, 'linux', fake([])), 'python3');
});

test('Windows asks the py launcher, found by absolute path, for the real interpreter', () => {
  const dir = tmp();
  const launcher = path.join(dir, 'py.exe');
  fs.writeFileSync(launcher, '');
  const real = path.join(dir, 'Python313', 'python.exe');
  fs.mkdirSync(path.dirname(real));
  fs.writeFileSync(real, '');
  const env = { PATH: dir, PATHEXT: '.exe', LOCALAPPDATA: tmp(), SystemRoot: tmp() };
  const ran = [];
  assert.equal(findPython(env, 'win32', fake([real], real, ran)), real);
  assert.equal(ran[0], launcher);
  assert.equal(findPython({ ...env, BAMBU_PYTHON: 'D:\\py\\python.exe' }, 'win32', fake([real, 'D:\\py\\python.exe'], real)), 'D:\\py\\python.exe');
});

test('Windows never runs a bare py, and ignores a launcher answer that is not a real python.exe', () => {
  const ran = [];
  assert.throws(() => findPython({ PATH: '', LOCALAPPDATA: tmp(), SystemRoot: tmp() }, 'win32', fake([], 'C:\\x\\python.exe', ran)), /not found/);
  assert.ok(!ran.includes('py'), 'bare py would be looked up in the current directory first');
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'py.exe'), '');
  const env = { PATH: dir, PATHEXT: '.exe', LOCALAPPDATA: tmp(), SystemRoot: tmp() };
  for (const answer of ['python.exe', path.join(dir, 'missing', 'python.exe'), path.join(dir, 'py.exe')]) {
    assert.throws(() => findPython(env, 'win32', fake([answer], answer)), /Python 3 not found/);
  }
});

test('whichOnPath skips relative PATH entries', () => {
  const cwd = process.cwd();
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'tool.exe'), '');
  process.chdir(dir);
  try {
    assert.equal(whichOnPath('tool', { PATH: '.', PATHEXT: '.exe' }, 'win32'), undefined);
    assert.equal(whichOnPath('tool', { PATH: `.;${dir}`, PATHEXT: '.exe' }, 'win32'), path.join(dir, 'tool.exe'));
  } finally { process.chdir(cwd); }
});

test('Windows skips the Store stub on PATH and falls back to LOCALAPPDATA installs', async () => {
  const stubDir = path.join(tmp(), 'Microsoft', 'WindowsApps');
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'python.exe'), '');
  fs.writeFileSync(path.join(stubDir, 'python3.exe'), '');
  const local = tmp();
  for (const v of ['Python39', 'Python313']) {
    fs.mkdirSync(path.join(local, 'Programs', 'Python', v), { recursive: true });
    fs.writeFileSync(path.join(local, 'Programs', 'Python', v, 'python.exe'), '');
  }
  const newest = path.join(local, 'Programs', 'Python', 'Python313', 'python.exe');
  const env = { PATH: stubDir, PATHEXT: '.exe', LOCALAPPDATA: local };
  // the stub "works" too, so picking it would be visible; make sure PATH really finds it
  assert.equal(whichOnPath('python', env, 'win32'), path.join(stubDir, 'python.exe'));
  const all = [path.join(stubDir, 'python.exe'), path.join(stubDir, 'python3.exe'), newest, path.join(local, 'Programs', 'Python', 'Python39', 'python.exe')];
  assert.equal(findPython(env, 'win32', fake(all)), newest);
  // nothing imports PIL: still a real interpreter, never the stub
  assert.equal(findPython(env, 'win32', fake([])), newest);
});

test('Windows uses python on PATH when there is no launcher', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'python.exe'), '');
  assert.equal(findPython({ PATH: dir, PATHEXT: '.exe', LOCALAPPDATA: tmp() }, 'win32', fake([path.join(dir, 'python.exe')])), path.join(dir, 'python.exe'));
  assert.throws(() => findPython({ PATH: '', LOCALAPPDATA: tmp() }, 'win32', fake([])), /Python 3 not found.*BAMBU_PYTHON/);
});

test('a working BAMBU_PYTHON never pays for the py launcher', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'py.exe'), '');
  const ran = [];
  const env = { PATH: dir, PATHEXT: '.exe', LOCALAPPDATA: tmp(), SystemRoot: tmp(), BAMBU_PYTHON: 'D:\\py\\python.exe' };
  assert.equal(findPython(env, 'win32', fake(['D:\\py\\python.exe'], undefined, ran)), 'D:\\py\\python.exe');
  assert.deepEqual(ran, ['D:\\py\\python.exe']);
});
