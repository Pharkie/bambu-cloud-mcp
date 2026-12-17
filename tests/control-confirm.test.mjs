import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BambuMQTTClient, isPreparing } from '../dist/mqtt-client.js';

test('isPreparing covers PREPARE and RUNNING at 0% only', () => {
  assert.equal(isPreparing({ gcode_state: 'PREPARE' }), true);
  assert.equal(isPreparing({ gcode_state: 'RUNNING', mc_percent: 0 }), true);
  assert.equal(isPreparing({ gcode_state: 'RUNNING', mc_percent: 1 }), false);
  assert.equal(isPreparing({ gcode_state: 'RUNNING' }), false);
  assert.equal(isPreparing({ gcode_state: 'PAUSE', mc_percent: 0 }), false);
  assert.equal(isPreparing({}), false);
  assert.equal(isPreparing(undefined), false);
});

function printer(statusForSends) {
  const client = new BambuMQTTClient({ host: 'printer', port: 8883, username: 'bblp', password: 'x', deviceId: 'dev' });
  let sends = 0;
  client.sendControlCommand = async () => { sends++; return { result: 'SUCCESS' }; };
  client.getCachedStatus = () => statusForSends(sends);
  client.requestStatus = async () => statusForSends(sends);
  return { client, sends: () => sends };
}

test('stop during Preparing is sent once more before giving up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // The first stop lands too early to cancel the job; the second one works.
  const { client, sends } = printer((n) =>
    n >= 2 ? { gcode_state: 'FAILED' } : { gcode_state: 'RUNNING', mc_percent: 0 });
  const result = client.stopPrint();
  for (let i = 0; i < 55; i++) { t.mock.timers.tick(1000); await new Promise((r) => setImmediate(r)); }
  assert.deepEqual(await result, { result: 'SUCCESS', confirmed: true, gcode_state: 'FAILED', retried: true });
  assert.equal(sends(), 2);
});

test('stop mid-print is not retried when unconfirmed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { client, sends } = printer(() => ({ gcode_state: 'RUNNING', mc_percent: 42 }));
  const result = client.stopPrint();
  const rejection = assert.rejects(result, /'stop' was sent but the printer did not confirm it \(state still RUNNING\)/);
  for (let i = 0; i < 30; i++) { t.mock.timers.tick(1000); await new Promise((r) => setImmediate(r)); }
  await rejection;
  assert.equal(sends(), 1);
});
