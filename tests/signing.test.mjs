import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  certificateId, firstCertificate, firstSignedSequenceId, keyMatchesCertificate, loadSigningMaterial,
  signedEnvelope, signedText, trustInstallBody,
} from '../dist/signing.js';

// A throw-away key and certificate stand in for the ones recovered from Bambu Studio.
function makeCertificate(dir, name) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-keyout', path.join(dir, `${name}.key`), '-out', path.join(dir, `${name}.crt`),
    '-subj', '/O=Example/CN=example.test', '-set_serial', name === 'other' ? '0x00123456' : '0x0123ABCDEF456078'],
    { stdio: 'ignore' });
  return {
    keyPem: fs.readFileSync(path.join(dir, `${name}.key`), 'utf8'),
    certPem: fs.readFileSync(path.join(dir, `${name}.crt`), 'utf8'),
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signing-test-'));
const good = makeCertificate(dir, 'good');
const other = makeCertificate(dir, 'other');
const material = { keyPem: good.keyPem, chainPem: good.certPem, crlPem: 'not needed here', certId: certificateId(good.certPem) };

test('the certificate id is the serial number followed by the issuer', () => {
  // the issuer's parts are joined with commas, in the order the certificate holds them
  // the parts of the issuer are listed last to first, the way the printer and the recovery tool do
  assert.equal(material.certId, '0123abcdef456078CN=example.test,O=Example');
  assert.equal(certificateId(other.certPem), '123456CN=example.test,O=Example');
  assert.equal(certificateId(firstCertificate(good.certPem + good.certPem)), material.certId);
  assert.throws(() => firstCertificate('not a certificate'), /no certificate/);
});

test('the signature covers exactly the text the printer receives', () => {
  const body = { sequence_id: '21500', command: 'pause', param: '' };
  const envelope = signedEnvelope(material, 'print', body);
  const { header, print } = JSON.parse(envelope);
  assert.deepEqual(print, body);
  assert.equal(header.sign_ver, 'v1.0');
  assert.equal(header.sign_alg, 'RSA_SHA256');
  assert.equal(header.cert_id, material.certId);
  const text = signedText('print', body);
  assert.equal(text, '{"print":{"sequence_id":"21500","command":"pause","param":""}}');
  assert.equal(header.payload_len, Buffer.byteLength(text, 'utf8'));
  assert.ok(envelope.endsWith(`,"print":${JSON.stringify(body)}}`), 'the signed bytes are not the bytes on the wire');
  const certificate = new crypto.X509Certificate(good.certPem);
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(text, 'utf8'),
    { key: certificate.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(header.sign_string, 'base64')), true);
  // a command with other content does not pass with this signature
  assert.equal(crypto.verify('RSA-SHA256', Buffer.from(signedText('print', { ...body, command: 'stop' }), 'utf8'),
    { key: certificate.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(header.sign_string, 'base64')), false);
});

test('non-ASCII content is measured in bytes, not characters', () => {
  const body = { sequence_id: '21501', command: 'pause', param: 'üü' };
  const { header } = JSON.parse(signedEnvelope(material, 'print', body));
  assert.equal(header.payload_len, Buffer.byteLength(signedText('print', body), 'utf8'));
  assert.notEqual(header.payload_len, signedText('print', body).length);
});

test('a key is accepted only together with the certificate it belongs to', () => {
  assert.equal(keyMatchesCertificate(material), true);
  assert.equal(keyMatchesCertificate({ ...material, keyPem: other.keyPem }), false);
  assert.equal(keyMatchesCertificate({ ...material, keyPem: 'not a key' }), false);
});

test('signing material is loaded only when the files are complete and belong together', () => {
  const store = path.join(dir, 'store');
  assert.equal(loadSigningMaterial(store), null, 'nothing is set up yet');
  fs.mkdirSync(store);
  const write = (name, text) => fs.writeFileSync(path.join(store, name), text);
  write('key.pem', good.keyPem);
  write('chain.pem', good.certPem);
  write('crl.pem', '-----BEGIN X509 CRL-----\nMIIB\n-----END X509 CRL-----\n');
  assert.equal(loadSigningMaterial(store)?.certId, material.certId, 'without a stored id the certificate gives it');
  write('cert_id.txt', 'stored-by-the-setup-tool\n');
  assert.equal(loadSigningMaterial(store)?.certId, 'stored-by-the-setup-tool', 'the id written by the setup is preferred');
  write('cert_id.txt', '\n');
  assert.equal(loadSigningMaterial(store)?.certId, material.certId, 'an empty stored id falls back to the certificate');
  write('key.pem', other.keyPem);
  assert.equal(loadSigningMaterial(store), null, 'the key does not match the certificate');
  write('key.pem', good.keyPem);
  write('crl.pem', '');
  assert.equal(loadSigningMaterial(store), null, 'the revocation list is missing');
});

test('signed command ids stay above the floor the printer insists on', () => {
  for (let i = 0; i < 200; i++) {
    const id = firstSignedSequenceId();
    assert.ok(id >= 2000 && id <= 29999, String(id));
  }
});

test('the trust message carries the whole chain and the revocation list', () => {
  const body = trustInstallBody({ ...material, chainPem: good.certPem + other.certPem, crlPem: 'CRL' }, '25001');
  assert.equal(body.command, 'app_cert_install');
  assert.equal(body.sequence_id, '25001');
  assert.equal(body.app_cert, good.certPem + other.certPem);
  assert.equal(body.crl, 'CRL');
  assert.equal(body.c_type, 'studio');
  assert.equal(body.c_capability, 1);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
