import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describePrintResult } from '../dist/print-result.js';

test('a successful submission does not assert that the printer started', () => {
  const r = describePrintResult('test', { ok: true, result: 0, route: 'local_with_record' });
  assert.equal(r.failed, false);
  assert.match(r.message, /has not confirmed it started/);
});
test('a signing refusal gets an actionable message', () => {
  const r = describePrintResult('test', { ok: false, result: -26 });
  assert.equal(r.failed, true);
  assert.match(r.message, /not signed/);
});
test('a timeout is reported without implying that it is safe to resend', () => {
  const r = describePrintResult('test', { ok: false, error: "bambu_agent 'print' timed out" });
  assert.equal(r.failed, true);
  assert.match(r.message, /timed out.*before retrying/);
});

test('ambiguous and malformed responses do not claim failure to start or success', () => {
  for (const reply of [{ ok: false }, { ok: false, result: -1 }, { ok: true }]) {
    const r = describePrintResult('test', reply);
    assert.equal(r.failed, true);
    assert.match(r.message, /before retrying/);
  }
});
