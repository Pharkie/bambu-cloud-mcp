import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAmsLines, registerStatusTools } from '../dist/tools/status.js';

function report(info = '00000102') {
  return {
    gcode_state: 'IDLE',
    ams: { ams: [{ id: '0', info, tray: [{ id: '2', tray_type: 'PETG' }] }] },
    device: { nozzle: { info: [{ id: 0, diameter: 0.6 }, { id: 1, diameter: 0.4 }] } },
  };
}

async function getStatus(status, model = 'X2D', format = 'markdown') {
  let handler;
  const server = { tool(name, description, schema, callback) {
    if (name === 'get_status') handler = callback;
  } };
  const printer = { config: { id: 'test', model }, mqtt: { getCachedStatus: () => status } };
  registerStatusTools(server, { resolvePrinters: () => [printer] });
  const result = await handler({ format });
  return result.content[0].text;
}

test('X2D status associates each direct AMS with the mounted nozzle by ID', async () => {
  const status = report('0xABCDEF01234567890102');
  status.ams.ams.push({ id: '1', info: '00000002', tray: [] });
  status.device.nozzle.info.reverse();
  const text = await getStatus(status);
  assert.match(text, /AMS 1.*Left nozzle 0\.4 mm\)\n- A3 .*PETG/);
  assert.match(text, /AMS 2.*Right nozzle 0\.6 mm/);
});

test('no route inferred for a switch, short or malformed info, or ambiguous hardware', () => {
  const unlabelled = status => assert.doesNotMatch(formatAmsLines(status, true).join('\n'), /nozzle/);
  for (const info of ['00000e02', '00000f02', '02', '0x02', 'bad!102', 102, null]) unlabelled(report(info));
  const duplicate = report();
  duplicate.ams.ams.push({ ...duplicate.ams.ams[0] });
  unlabelled(duplicate);
  const status = report();
  for (const nozzles of [[], [{ id: 1 }], [{ id: 1, diameter: 0 }], [{ id: 1, diameter: 0.4 }, { id: 1, diameter: 0.4 }]]) {
    status.device.nozzle.info = nozzles;
    unlabelled(status);
  }
});

test('X2D reports eMMC capability only for valid flags and preserves raw JSON and other models', async () => {
  const status = { ...report(), fun2: ' 0xFFFFFFFFFFFFFFFFF1 ' };
  assert.match(await getStatus(status), /eMMC printing:\*\* supported/);
  assert.doesNotMatch(await getStatus(status, 'H2C'), /eMMC printing|Left nozzle/);
  assert.deepEqual(JSON.parse(await getStatus(status, 'X2D', 'json')), status);
  assert.match(await getStatus({ ...status, fun2: 'fe' }), /eMMC printing:\*\* unsupported/);
  for (const fun2 of [undefined, null, 1, '0x', 'invalid1']) {
    assert.doesNotMatch(await getStatus({ ...status, fun2 }), /eMMC printing/);
  }
});
