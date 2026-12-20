import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pythonBin } from '../dist/python.js';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { BambuMQTTClient } from '../dist/mqtt-client.js';
import { registerPrintControlTools, resolveSdPrint } from '../dist/tools/print-control.js';

const file = 'print.3mf';
const colors = ['#123456', '#654321'];
const meta = (color, id = 0) => JSON.stringify({ filament_colors: [color], filament_ids: [id] });
const archive = (plates = {}) => async (_host, _code, _remote, local) => {
  execFileSync(pythonBin(), ['-c', `import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    for plate, metadata in json.loads(sys.argv[2]).items():
        z.writestr(f'Metadata/plate_{plate}.gcode', '; fixture')
        if metadata is not None:
            z.writestr(f'Metadata/plate_{plate}.json', metadata)
`, local, JSON.stringify(plates)]);
};
function printer(model = 'X1C', trayColors = colors) {
  const config = { host: `${model}.invalid`, accessCode: 'fixture', model };
  const mqtt = new BambuMQTTClient({ ...config, port: 8883, username: 'fixture', password: 'fixture', deviceId: 'fixture' });
  mqtt.getCachedStatus = () => ({ ams: { ams: [{ id: '0', tray: trayColors.map((color, id) => ({ id: String(id), tray_color: `${color.slice(1)}FF` })) }] } });
  return { config, mqtt };
}

test('rejects missing, invalid and incomplete metadata without returning a tray', async () => {
  for (const data of [null, '{', '{}', '{"filament_colors":["#123456"],"filament_ids":[]}']) {
    await assert.rejects(resolveSdPrint(printer(), { file }, archive({ 1: data })), /Set ams_mapping explicitly/);
  }
});

test('rejects colours that match no tray or more than one tray', async () => {
  for (const trays of [[], [colors[0], colors[0]]]) {
    await assert.rejects(resolveSdPrint(printer('X1C', trays), { file }, archive({ 1: meta(colors[0]) })), /Set ams_mapping explicitly/);
  }
});

test('maps the requested plate, not the first plate, and checks that it exists', async () => {
  const conn = printer();
  const download = archive({ 1: meta(colors[0]), 2: meta(colors[1]) });
  assert.deepEqual(await resolveSdPrint(conn, { file, plate: 2 }, download), { plate: 2, ams_mapping: [1] });
  await assert.rejects(resolveSdPrint(conn, { file, plate: 3 }, download), /Check the SD path and plate number/);
});

test('parallel printers with the same filename use independent downloads and their own default paths', async () => {
  const paths = new Map();
  const download = async (host, code, remote, local) => {
    paths.set(host, { remote, local });
    await archive({ 1: meta(host === 'X1C.invalid' ? colors[0] : colors[1]) })(host, code, remote, local);
  };
  const results = await Promise.all([printer(), printer('H2S')].map((conn) => resolveSdPrint(conn, { file }, download)));
  assert.deepEqual(results.map((result) => result.ams_mapping), [[0], [1]]);
  assert.equal(paths.get('X1C.invalid').remote, `/cache/${file}`);
  assert.equal(paths.get('H2S.invalid').remote, `/${file}`);
  assert.notEqual(paths.get('X1C.invalid').local, paths.get('H2S.invalid').local);
  for (const { local } of paths.values()) await assert.rejects(access(local), { code: 'ENOENT' });
});

test('a corrected or replaced file on the same printer is read on the next attempt', async () => {
  const conn = printer();
  const job = { file };
  await assert.rejects(resolveSdPrint(conn, job, archive({ 1: '{' })), /Set ams_mapping explicitly/);
  assert.deepEqual((await resolveSdPrint(conn, job, archive({ 1: meta(colors[0]) }))).ams_mapping, [0]);
  assert.deepEqual((await resolveSdPrint(conn, job, archive({ 1: meta(colors[1]) }))).ams_mapping, [1]);
});

test('an explicit mapping or external spool does not need filament metadata', async () => {
  const conn = printer();
  const download = archive({ 2: null });
  assert.deepEqual(await resolveSdPrint(conn, { file, ams_mapping: [2] }, download), { plate: 2, ams_mapping: [2] });
  assert.deepEqual(await resolveSdPrint(conn, { file, use_ams: false }, download), { plate: 2, ams_mapping: undefined });
});

test('both SD print tools reject an invalid override without submitting a print', async () => {
  const handlers = new Map();
  const conn = printer();
  let submissions = 0;
  conn.mqtt.printFile = async () => { submissions++; };
  registerPrintControlTools({ tool: (name, _desc, _schema, handler) => handlers.set(name, handler) }, {
    executeOnPrinters: (_printer, handler) => handler(conn), getPrinter: () => conn,
  });
  const job = { printer: 'test', file, plate: 1, ams_mapping: [] };
  await assert.rejects(handlers.get('start_print')(job), /non-empty array/);
  assert.match((await handlers.get('start_prints')({ jobs: [job] })).content[0].text, /non-empty array/);
  assert.equal(submissions, 0);
});

test('both SD print tools forward a resolved second plate and a non-default AMS tray', async () => {
  const handlers = new Map();
  const conn = printer();
  const submissions = [];
  conn.mqtt.printFile = async (options) => { submissions.push(options); return { result: 'SUCCESS' }; };
  registerPrintControlTools({ tool: (name, _desc, _schema, handler) => handlers.set(name, handler) }, {
    executeOnPrinters: (_printer, handler) => handler(conn), getPrinter: () => conn,
  }, archive({ 2: meta(colors[1]) }));

  const job = { printer: 'test', file };
  await handlers.get('start_print')(job);
  await handlers.get('start_prints')({ jobs: [job] });
  await handlers.get('start_print')({ ...job, plate: 2, use_ams: false, ams_mapping: [-1] });
  assert.deepEqual(submissions.map(({ plate, ams_mapping, use_ams }) => ({ plate, ams_mapping, use_ams })), [
    { plate: 2, ams_mapping: [1], use_ams: undefined },
    { plate: 2, ams_mapping: [1], use_ams: undefined },
    { plate: 2, ams_mapping: [-1], use_ams: false },
  ]);
});

test('direct SD 3MF submission cannot fall back to tray zero with AMS enabled', async () => {
  const { mqtt } = printer();
  let sends = 0;
  mqtt.sendCommand = async () => { sends++; };
  await assert.rejects(mqtt.printFile({ file, plate: 1 }), /Set ams_mapping/);
  await assert.rejects(mqtt.printFile({ file, plate: 1, ams_mapping: [] }), /Set ams_mapping/);
  assert.equal(sends, 0);
});
