import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// A stand-in for the recovered signing material, so the server takes the signing path.
const store = fs.mkdtempSync(path.join(os.tmpdir(), 'mqtt-signing-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
  '-keyout', path.join(store, 'key.pem'), '-out', path.join(store, 'crt'),
  '-subj', '/CN=example.test', '-set_serial', '0x0123ABCDEF456078'], { stdio: 'ignore' });
fs.copyFileSync(path.join(store, 'crt'), path.join(store, 'chain.pem'));
fs.writeFileSync(path.join(store, 'crl.pem'), '-----BEGIN X509 CRL-----\nMIIB\n-----END X509 CRL-----\n');
process.env.BAMBU_SIGNING_DIR = store;

const { BambuMQTTClient } = await import('../dist/mqtt-client.js');
const { getSigningMaterial } = await import('../dist/signing.js');
assert.ok(getSigningMaterial(), 'the stand-in material should load');

function printerWith(scriptedReplies, stateAfterCommand) {
  const client = new BambuMQTTClient({ host: 'printer', port: 8883, username: 'bblp', password: 'x', deviceId: 'dev' });
  const calls = [];
  let answered = 0;                      // print commands the stand-in printer has answered
  const state = () => ({ gcode_state: answered ? stateAfterCommand : 'RUNNING' });
  client.publishAndAwait = async (family, sequenceId, payload, _wait, label) => {
    calls.push({ family, sequenceId, payload, label });
    const reply = scriptedReplies.shift();
    if (reply === undefined) throw new Error(`unexpected request ${label}`);
    if (label.startsWith('print.')) answered++;
    if (reply instanceof Error) throw reply;                // the printer did not answer in time
    return reply;
  };
  client.requestStatus = async () => state();
  client.getCachedStatus = () => state();
  return { client, calls };
}

test('the certificate is installed once, then commands go out signed', async () => {
  const { client, calls } = printerWith([{ result: 'SUCCESS' }, { result: 'SUCCESS', err_code: 0 }, { result: 'SUCCESS', err_code: 0 }], 'PAUSE');
  const result = await client.pausePrint();
  assert.equal(result.confirmed, true);
  assert.equal(result.gcode_state, 'PAUSE');
  assert.deepEqual(calls.map((c) => c.label), ['security.app_cert_install', 'print.pause']);
  const install = JSON.parse(calls[0].payload).security;
  assert.equal(install.command, 'app_cert_install');
  assert.ok(install.app_cert.includes('BEGIN CERTIFICATE'));
  assert.ok(install.crl.includes('BEGIN X509 CRL'));
  const envelope = JSON.parse(calls[1].payload);
  assert.equal(envelope.header.sign_alg, 'RSA_SHA256');
  assert.equal(envelope.header.payload_len, Buffer.byteLength(`{"print":${JSON.stringify(envelope.print)}}`));
  assert.equal(envelope.print.command, 'pause');
  assert.ok(Number(envelope.print.sequence_id) >= 2000);

  // a second command does not install the certificate again
  await client.pausePrint();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].label, 'print.pause');
  assert.ok(Number(JSON.parse(calls[2].payload).print.sequence_id) > Number(envelope.print.sequence_id), 'sequence ids increase');
});

test('when the printer no longer trusts the certificate, it is installed again and the command retried once', async () => {
  const refused = { result: 'failed', reason: 'mqtt message verify failed', err_code: 84033545 };
  const { client, calls } = printerWith([{ result: 'SUCCESS' }, refused, { result: 'SUCCESS' }, { result: 'SUCCESS', err_code: 0 }], 'PAUSE');
  const result = await client.pausePrint();
  assert.equal(result.confirmed, true);
  assert.deepEqual(calls.map((c) => c.label), ['security.app_cert_install', 'print.pause', 'security.app_cert_install', 'print.pause']);
});

test('an accepted command that the printer cannot carry out is reported at once', async () => {
  const { client, calls } = printerWith([{ result: 'SUCCESS' }, { result: 'FAIL', reason: 'ERROR STATE', err_code: 0 }], 'RUNNING');
  await assert.rejects(client.pausePrint(), /The printer refused 'print.pause': ERROR STATE/);
  assert.equal(calls.length, 2);
});

test('a printer that keeps refusing the signature gets a clear answer at once', async () => {
  const refused = { result: 'failed', reason: 'mqtt message verify failed', err_code: 84033545 };
  const { client, calls } = printerWith([{ result: 'SUCCESS' }, refused, { result: 'SUCCESS' }, refused, refused], 'RUNNING');
  const started = Date.now();
  await assert.rejects(client.pausePrint(), /The printer refused the signature on 'print.pause' \(mqtt message verify failed\)/);
  assert.ok(Date.now() - started < 5000, 'no waiting for a state that will not change');
  assert.deepEqual(calls.map((c) => c.label), ['security.app_cert_install', 'print.pause', 'security.app_cert_install', 'print.pause', 'print.pause']);
  assert.equal(calls[4].payload.includes('header'), false, 'the last attempt is the plain command');
});

test('a printer that does not take the trust message is still sent the signed command', async () => {
  const { client, calls } = printerWith([{ result: 'FAIL', reason: 'not supported' }, { result: 'SUCCESS', err_code: 0 }], 'PAUSE');
  const result = await client.pausePrint();
  assert.equal(result.confirmed, true);
  assert.deepEqual(calls.map((c) => c.label), ['security.app_cert_install', 'print.pause']);
});

test('a printer that ignores the trust message is not asked again for every command', async () => {
  const { client, calls } = printerWith([new Error('timed out'), { result: 'SUCCESS', err_code: 0 }, { result: 'SUCCESS', err_code: 0 }], 'PAUSE');
  await client.pausePrint();
  await client.pausePrint();
  assert.deepEqual(calls.map((c) => c.label), ['security.app_cert_install', 'print.pause', 'print.pause']);
});

test('a printer that wants neither the trust message nor a signature gets the plain command', async () => {
  const refused = { result: 'failed', reason: 'mqtt message verify failed', err_code: 84033545 };
  const { client, calls } = printerWith([{ result: 'FAIL' }, refused, { result: 'FAIL' }, refused, { result: 'SUCCESS', err_code: 0 }], 'PAUSE');
  const result = await client.pausePrint();
  assert.equal(result.confirmed, true);
  assert.equal(calls[4].payload.includes('header'), false, 'the accepted command is the plain one');
});

test('an alert left by an earlier attempt is not blamed on a command that worked', async () => {
  const oldAlert = [{ attr: 0x05000500, code: 0x00010007 }];
  const { client } = printerWith([{ result: 'SUCCESS' }, { result: 'SUCCESS', err_code: 0 }], 'PAUSE');
  const original = client.getCachedStatus.bind(client);
  client.getCachedStatus = () => ({ ...original(), hms: oldAlert });
  client.requestStatus = async () => ({ ...original(), hms: oldAlert });
  const result = await client.pausePrint();
  assert.equal(result.confirmed, true);
});

test('a new verification alert is still reported as a refusal', async () => {
  const { client, calls } = printerWith([{ result: 'SUCCESS' }, { result: 'SUCCESS', err_code: 0 }], 'RUNNING');
  const original = client.getCachedStatus.bind(client);
  client.getCachedStatus = () => ({ ...original(), hms: calls.length >= 2 ? [{ attr: 0x05000500, code: 0x00010007 }] : [] });
  client.requestStatus = async () => client.getCachedStatus();
  await assert.rejects(client.pausePrint(), /The printer refused 'pause'/);
});

test.after(() => fs.rmSync(store, { recursive: true, force: true }));
