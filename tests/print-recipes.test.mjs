import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pythonBin } from '../dist/python.js';
import { assessFilament, sameColour } from '../dist/print-preflight.js';
import { PrintRecipes } from '../dist/print-recipes.js';
import { registerCloudTools } from '../dist/tools/cloud.js';

const slice = { filament_type: 'ABS', filament_color: '#00AE42', estimated_g: 12.5 };
const tray = (id, type = 'ABS', color = '00AE42FF') => ({ id, tray_type: type, tray_color: color });
const report = (trays, age = 0) => ({ _ams_age_seconds: age, ams: { ams: [{ id: '0', tray: trays }] } });

test('matching requires one recent, unambiguous material AND colour match', () => {
  const valid = tray('2');
  assert.equal(assessFilament(slice, report([tray('0', 'PLA'), tray('1', 'ABS', '111111FF'), valid])).slot, 2);
  assert.equal(assessFilament(slice, report([valid, tray('1')])).slot, undefined);
  assert.equal(assessFilament(slice, report([valid], 6)).slot, undefined);
  assert.equal(assessFilament(slice, report([valid, valid])).slot, undefined);
  assert.equal(assessFilament({ filament_type: 'ABS' }, report([valid])).slot, undefined);
  assert.equal(assessFilament(slice, report([tray('0', 'PLA')]), 0).mismatch, true);
});

test('colours a shade apart count as the same filament, real differences do not', () => {
  assert.equal(sameColour('#151515', '#161616'), true);
  assert.equal(sameColour('#00AE42', '#00AE42'), true);
  assert.equal(sameColour('#151515', '#FFFFFF'), false);
  assert.equal(sameColour('#00AE42', '#00C442'), false);
  assert.equal(sameColour(undefined, '#000000'), false);
  const black = { filament_type: 'ABS', filament_color: '#151515', estimated_g: 60 };
  assert.equal(assessFilament(black, report([tray('0', 'ABS', '161616FF')])).slot, 0);
  assert.equal(assessFilament(black, report([tray('0', 'ABS', '161616FF')]), 0).mismatch, false);
});

test('weight check uses supplied net grams, including a known-empty spool', () => {
  assert.equal(assessFilament(slice, undefined, 0, 0).shortage, true);
  assert.equal(assessFilament(slice, undefined, 0, 12).shortage, true);
  assert.equal(assessFilament(slice, undefined, 0, 13).shortage, false);
  assert.equal(assessFilament({ ...slice, estimated_g: NaN }, undefined, 0, 0).estimate, undefined);
});

test('registered tools save the exact selected plate, recheck the spool, and reject changes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-recipes-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'job.3mf');
  execFileSync(pythonBin(), ['-c', `import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Metadata/plate_2.gcode', '; fixture\\nG1 X0 Y0 Z0.2\\nG1 X5 Y5 E1\\n')
    z.writestr('Metadata/slice_info.config', '<config><plate><metadata key="index" value="2"/><filament id="1" type="ABS" color="#00AE42" used_g="12.5"/></plate></config>')
`, file]);
  const store = new PrintRecipes(join(dir, 'recipes'));
  const tools = new Map();
  let status = report([tray('0')]);
  registerCloudTools({
    tool: (name, _description, _schema, handler) => tools.set(name, handler),
    registerTool: (name, _config, handler) => tools.set(name, handler),
  }, {
    resolvePrinters: (id) => {
      assert.ok(id === undefined || id === 'printer-1');
      return [{ config: { id: 'printer-1', name: 'Test printer' }, mqtt: { requestStatus: async () => status } }];
    },
  }, store);
  const invoke = async (name, args = {}) => { const result = await tools.get(name)(args); return { error: result.isError, text: result.content[0].text }; };
  const save = await invoke('save_print_recipe', { name: 'hook-v1', file, plate: 2, ams_slot: 0 });
  assert.match(save.text, /Saved hook-v1/);
  assert.equal((await invoke('list_print_recipes')).text, 'hook-v1');
  assert.match((await invoke('save_print_recipe', { name: 'hook-v1', file, plate: 2, ams_slot: 0 })).text, /already exists/);
  const saved = await store.load('hook-v1');
  await writeFile(file, 'changed original');
  status = report([tray('3')]);
  const next = await invoke('prepare_reprint', { name: 'hook-v1' });
  assert.match(next.text, /plate 2/);
  assert.match(next.text, /previous tray: A1/);
  assert.match(next.text, /Suggested tray: A4/);
  assert.match(next.text, /Estimated filament: 12\.5 g/);
  assert.match(next.text, /Nothing was uploaded or started/);
  assert.match(next.text, new RegExp(saved.sha256));
  // print_file only takes a preview_id issued for these exact options, once
  const issued = JSON.parse(next.text.match(/Review these print options: (\{.*\})/)[1]);
  assert.match(issued.preview_id, /^[0-9a-f-]{36}$/);
  const send = (extra) => invoke('print_file', { file: issued.file, plate: 2, ams_slot: 3, ...extra });
  assert.match((await send({})).text, /Run preflight_print first/);
  assert.match((await send({ preview_id: 'made-up' })).text, /Run preflight_print first/);
  assert.match((await send({ preview_id: issued.preview_id, ams_slot: 0 })).text, /differ from the preview/);
  assert.match((await send({ preview_id: issued.preview_id })).text, /Run preflight_print first/, 'a preview_id works once');
  const again = JSON.parse((await invoke('prepare_reprint', { name: 'hook-v1' })).text.match(/Review these print options: (\{.*\})/)[1]);
  assert.notEqual(again.preview_id, issued.preview_id);
  const original = await readFile(again.file);
  await writeFile(again.file, 'edited after preview');
  assert.equal((await send({ preview_id: again.preview_id })).error, true, 'a file edited after the preview is refused');
  await writeFile(again.file, original);
  const short = await invoke('prepare_reprint', { name: 'hook-v1', ams_slot: 3, remaining_g: 5 });
  assert.match(short.text, /Estimated shortage/);
  assert.doesNotMatch(short.text, /Review these print options/);
  assert.match(short.text, /Only after checking the warning above with the user: preview_id [0-9a-f-]{36}/, 'an explicitly chosen tray can still be sent after the warning');
  status = report([tray('1'), tray('3')]);
  const ambiguous = await invoke('prepare_reprint', { name: 'hook-v1' });
  assert.match(ambiguous.text, /Several trays match/);
  assert.doesNotMatch(ambiguous.text, /Review these print options/);
  assert.doesNotMatch(ambiguous.text, /preview_id/, 'no tray chosen, nothing to send');
  assert.equal((await invoke('prepare_reprint', { name: 'hook-v1', remaining_g: 8 })).error, true);
  assert.match((await invoke('print_file', { file: saved.file, plate: 2, ams_slot: 3, expected_sha256: '0'.repeat(64) })).text, /Nothing was submitted/);
  await writeFile(saved.file, 'changed archived copy');
  assert.match((await invoke('prepare_reprint', { name: 'hook-v1' })).text, /no longer matches/);
  assert.equal((await invoke('prepare_reprint', { name: '../outside' })).error, true);
});
