import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findHiddenStudioPid, findXvfbPid, BRIDGE_LIB } from '../dist/studio-bridge.js';

// These tests use a made-up process table and a temporary bridge folder, so they need neither
// Bambu Studio nor a printer. The real thing was exercised on a printer in cloud mode.

function fakeProc(entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-proc-'));
  for (const [pid, comm, withAddon, display] of entries) {
    const dir = path.join(root, pid);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'comm'), comm + '\n');
    fs.writeFileSync(path.join(dir, 'maps'), withAddon ? `7f0000-7f1000 r-xp 00000000 00:00 0 ${BRIDGE_LIB}\n` : '7f0000-7f1000 r-xp 00000000 00:00 0 /usr/bin/other.so\n');
    fs.writeFileSync(path.join(dir, 'environ'), `HOME=/home/someone\0DISPLAY=${display}\0\0`);
  }
  return root;
}

const entries = [
  ['101', 'bambustu_main', true, ':99'],     // the hidden copy, as Bambu Studio names its main thread
  ['102', 'bambu-studio', true, ':100'],     // same thing under the program's own name
  ['103', 'bambustu_main', false, ':1'],     // the user's own Bambu Studio: never ours to close
  ['104', 'bash', true, ':99'],              // another program that happens to load the add-on
  ['105', 'bambustu_main', true, ':1'],      // add-on loaded, but on the user's own screen
];

test('only the hidden copies are found, by either process name, never the user\'s own Studio', () => {
  const root = fakeProc(entries);
  try {
    // the server only ever searches for its own screen numbers, or over all of them
    assert.equal(findHiddenStudioPid(':99', root), 101);      // not 104: another program on the same screen
    assert.equal(findHiddenStudioPid(':100', root), 102);
    assert.equal(findHiddenStudioPid(':101', root), null);    // nothing on that screen
    assert.ok([101, 102].includes(findHiddenStudioPid(null, root)), 'search over all hidden screens found no copy');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a missing or empty process table means no copy was found', () => {
  assert.equal(findHiddenStudioPid(null, path.join(os.tmpdir(), 'no-such-proc-dir')), null);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-proc-empty-'));
  try {
    fs.mkdirSync(path.join(root, '7'));
    for (const f of ['comm', 'maps', 'environ']) fs.writeFileSync(path.join(root, '7', f), '');
    assert.equal(findHiddenStudioPid(null, root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function bridgeWithTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dir-'));
  process.env.BAMBU_BRIDGE_DIR = dir;
  const mod = await import(`../dist/studio-bridge.js?bridgetest=${Date.now()}-${Math.random()}`);
  return { dir, mod };
}

test('without a pipe there is no running bridge to talk to', async () => {
  const { dir, mod } = await bridgeWithTempDir();
  try {
    assert.equal(await mod.sendThroughBridge('SERIAL', mod.payloadFor('status', '1')), 'no-bridge');
  } finally {
    delete process.env.BAMBU_BRIDGE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a request is written for the add-on and its reply is matched to it', async () => {
  const { dir, mod } = await bridgeWithTempDir();
  // A stand-in for the add-on's listener: it reads the request and appends a reply for that id.
  const pipe = path.join(dir, 'bridge.in');
  const replies = path.join(dir, 'bridge.replies');
  fs.writeFileSync(pipe, '');
  fs.writeFileSync(replies, 'older-1\tSENT rc=0\nolder-2\tSENT rc=-2\n');
  let seen = '';
  const listener = setInterval(() => {
    const line = fs.readFileSync(pipe, 'utf8').split('\n')[0];
    if (!line || seen) return;
    seen = line;
    fs.appendFileSync(replies, `${line.split('\t')[0]}\tSENT rc=0\n`);
  }, 50);
  try {
    const rc = await mod.sendThroughBridge('SERIAL', mod.payloadFor('pause', '44'), 1, 4000);
    assert.equal(rc, 0);
    assert.deepEqual(seen.split('\t').map((f, i) => (i === 4 ? JSON.parse(f) : f)),
      [seen.split('\t')[0], 'SERIAL', '1', '0', { print: { sequence_id: '44', command: 'pause', param: '' } }]);
  } finally {
    clearInterval(listener);
    delete process.env.BAMBU_BRIDGE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a request nobody answers is reported as a timeout', async () => {
  const { dir, mod } = await bridgeWithTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'bridge.in'), '');
    const rc = await mod.sendThroughBridge('SERIAL', mod.payloadFor('stop', '45'), 1, 700);
    assert.equal(rc, 'timeout');
  } finally {
    delete process.env.BAMBU_BRIDGE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an oversized replies file is trimmed and the new reply is still found', async () => {
  const { dir, mod } = await bridgeWithTempDir();
  const pipe = path.join(dir, 'bridge.in');
  const replies = path.join(dir, 'bridge.replies');
  fs.writeFileSync(pipe, '');
  fs.writeFileSync(replies, 'old\tSENT rc=0\n'.repeat(80000));   // well over the 1 MB limit
  assert.ok(fs.statSync(replies).size > 1_000_000);
  const listener = setInterval(() => {
    const line = fs.readFileSync(pipe, 'utf8').split('\n')[0];
    if (line && !fs.readFileSync(replies, 'utf8').includes(line.split('\t')[0])) {
      fs.appendFileSync(replies, `${line.split('\t')[0]}\tSENT rc=-2\n`);
    }
  }, 50);
  try {
    const rc = await mod.sendThroughBridge('SERIAL', mod.payloadFor('resume', '46'), 1, 4000);
    assert.equal(rc, -2);
    assert.ok(fs.statSync(replies).size < 1000, 'old replies were not removed');
  } finally {
    clearInterval(listener);
    delete process.env.BAMBU_BRIDGE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the screen server is found by its display, and other programs are ignored', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-xvfb-'));
  try {
    const add = (pid, args) => {
      fs.mkdirSync(path.join(root, pid));
      fs.writeFileSync(path.join(root, pid, 'cmdline'), args.join('\0') + '\0');
    };
    add('201', ['Xvfb', ':99', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp']);
    add('202', ['Xvfb', ':100', '-screen', '0', '800x680x24']);
    add('203', ['Xvfb']);                        // no display given
    add('204', ['/usr/bin/Xvfb', ':99']);        // different program name
    add('205', ['bash', '-c', 'Xvfb :99']);      // merely mentions it
    fs.mkdirSync(path.join(root, '206'));        // nothing readable
    assert.equal(findXvfbPid(':99', root), 201);
    assert.equal(findXvfbPid(':100', root), 202);
    assert.equal(findXvfbPid(':101', root), null);
    assert.equal(findXvfbPid(':99', path.join(root, 'no-such-dir')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
