import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { payloadFor, isAllowedRequest, formatRequest, parseReply } from '../dist/studio-bridge.js';

const source = readFileSync(fileURLToPath(new URL('../scripts/studio-bridge/bridge.cpp', import.meta.url)), 'utf8');

test('pause, resume, stop and the status request are the only accepted messages', () => {
  for (const command of ['pause', 'resume', 'stop']) {
    const json = payloadFor(command, '12');
    assert.equal(isAllowedRequest(json), true, json);
  }
  assert.equal(isAllowedRequest(payloadFor('status', '12')), true);
});

test('anything else is refused, including messages that merely look similar', () => {
  const refused = [
    '{"print":{"sequence_id":"1","command":"stop","param":"M104 S0"}}',   // parameter must be empty
    '{"print":{"sequence_id":"1","command":"gcode_line","param":""}}',
    '{"print":{"sequence_id":"1","command":"pause","param":"","extra":1}}',
    '{"pushing":{"sequence_id":"1","command":"pushall","version":1,"push_target":2}}',
    '{"system":{"command":"get_access_code","sequence_id":"1"}}',
    '{}',
    '',
  ];
  for (const json of refused) assert.equal(isAllowedRequest(json), false, json);
});

test('request lines have the five fields the add-on expects', () => {
  const line = formatRequest('7-1', 'SERIAL', 1, 0, payloadFor('pause', '3'));
  assert.equal(line.endsWith('\n'), true);
  const fields = line.slice(0, -1).split('\t');
  assert.deepEqual(fields, ['7-1', 'SERIAL', '1', '0', '{"print":{"sequence_id":"3","command":"pause","param":""}}']);
});

test('reply lines are parsed, and anything else is ignored', () => {
  assert.deepEqual(parseReply('7-1\tSENT rc=0'), { id: '7-1', rc: 0 });
  assert.deepEqual(parseReply('7-1\tSENT rc=-2'), { id: '7-1', rc: -2 });
  assert.equal(parseReply('7-1\tSENT rc=later'), null);
  assert.equal(parseReply('NOTICE device_cert_installed'), null);
  assert.equal(parseReply(''), null);
});

test('the add-on allows the same commands as this server sends', () => {
  const list = /kCommands\[\] = \{([^}]*)\}/.exec(source);
  assert.ok(list, 'command list not found in bridge.cpp');
  assert.deepEqual([...list[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]), ['pause', 'resume', 'stop']);
  assert.ok(source.includes('\\"command\\":\\"pushall\\"'), 'status request shape changed');
});
