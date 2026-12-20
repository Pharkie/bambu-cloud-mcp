import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pythonBin } from '../dist/python.js';
import { mappingArrays, mappingObject, resolveMapping, selectionKey } from '../dist/ams-mapping.js';
import { PrintRecipes } from '../dist/print-recipes.js';
import { registerCloudTools } from '../dist/tools/cloud.js';

const none = { ams_id: 255, slot_id: 255 };

test('a two-colour job builds exactly the arrays Bambu Studio sent to an H2C', () => {
  // project with 16 filaments; filament 2 -> AMS 3 slot 2 (tray 9, C2), filament 5 -> AMS 1 slot 4 (tray 3, A4)
  const { ams_mapping, ams_mapping2 } = mappingArrays(resolveMapping({ 2: 9, 5: 3 }, [2, 5], 16), 16);
  assert.deepEqual(ams_mapping, [-1, 9, -1, -1, 3, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1]);
  assert.deepEqual(ams_mapping2, [none, { ams_id: 2, slot_id: 1 }, none, none, { ams_id: 0, slot_id: 3 }, ...Array(11).fill(none)]);
});

test('a single filament 1 mapping matches the legacy single-slot arrays', () => {
  const { ams_mapping, ams_mapping2 } = mappingArrays(resolveMapping({ 1: 6 }, [1], 1), 1);
  assert.deepEqual(ams_mapping, [6]);
  assert.deepEqual(ams_mapping2, [{ ams_id: 1, slot_id: 2 }]);
});

test('every used filament needs a tray and nothing else may have one', () => {
  assert.throws(() => resolveMapping({ 2: 9 }, [2, 5], 16), /Choose a tray for filament 5/);
  assert.throws(() => resolveMapping({ 2: 9, 5: 3, 7: 1 }, [2, 5], 16), /does not use filament 7/);
  assert.throws(() => resolveMapping({ 2: 9, 5: 3, 17: 1 }, [2, 5], 16), /there is no filament 17/);
  assert.throws(() => resolveMapping({ 2: 16, 5: 3 }, [2, 5], 16));
  assert.throws(() => resolveMapping({ 0: 1 }, [1], 1));
  assert.throws(() => resolveMapping({ a: 1 }, [1], 1));
  assert.throws(() => resolveMapping({ 2: 1.5, 5: 3 }, [2, 5], 16));
  assert.throws(() => resolveMapping({ 1: 0 }, [], 0), /does not list which filaments/);
  // two filaments may share a tray, as in Bambu Studio
  assert.deepEqual(mappingObject(resolveMapping({ 5: 3, 2: 3 }, [2, 5], 5)), { 2: 3, 5: 3 });
});

test('the preview binding ignores key order and tells the legacy tray from a mapping', () => {
  assert.equal(selectionKey(undefined, resolveMapping({ 5: 3, 2: 9 }, [2, 5], 5)), selectionKey(undefined, resolveMapping({ 2: 9, 5: 3 }, [2, 5], 5)));
  assert.notEqual(selectionKey(undefined, resolveMapping({ 2: 9, 5: 3 }, [2, 5], 5)), selectionKey(undefined, resolveMapping({ 2: 3, 5: 9 }, [2, 5], 5)));
  assert.equal(selectionKey(undefined, undefined), 'slot:0');
  assert.notEqual(selectionKey(3, undefined), selectionKey(undefined, resolveMapping({ 1: 3 }, [1], 1)));
});

test('preflight_print and print_file map every filament of a multi-colour plate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-mapping-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'two-colour.3mf');
  execFileSync(pythonBin(), ['-c', `import json, zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Metadata/plate_1.gcode', '; fixture\\nG1 X0 Y0 Z0.2\\n')
    z.writestr('Metadata/project_settings.config', json.dumps({'filament_colour': ['#FFFFFF'] * 16}))
    z.writestr('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/>'
        '<filament id="2" type="PLA" color="#D6001C" used_g="4.5"/><filament id="5" type="PLA" color="#00AE42" used_g="20"/></plate></config>')
`, file]);
  const tray = (id, color) => ({ id: String(id), tray_type: 'PLA', tray_color: `${color}FF` });
  // red in C2 (tray 9), green in A4 (tray 3)
  const status = { _ams_age_seconds: 0, ams: { ams: [
    { id: '0', tray: [tray(0, 'FFFFFF'), tray(3, '00AE42')] }, { id: '2', tray: [tray(1, 'D6001C')] }] } };
  const tools = new Map();
  const sent = [];
  const agent = { setAccessCode() {}, call: async (cmd, args) => { sent.push({ cmd, args }); return { ok: true, result: 0 }; } };
  registerCloudTools({
    tool: (name, _description, _schema, handler) => tools.set(name, handler),
    registerTool: (name, _config, handler) => tools.set(name, handler),
  }, {
    resolvePrinters: () => [{ config: { id: 'h2c', name: 'H2C', serialNumber: 'SERIAL', host: '', accessCode: '' }, mqtt: { requestStatus: async () => status } }],
  }, new PrintRecipes(join(dir, 'recipes')), undefined, () => undefined, () => agent);
  const invoke = async (name, args = {}) => { const result = await tools.get(name)(args); return { error: result.isError, text: result.content[0].text }; };
  const options = (text) => JSON.parse(text.match(/Review these print options: (\{.*\})/)[1]);

  // without a mapping: suggestions from unique material and colour matches
  const suggested = await invoke('preflight_print', { file });
  assert.match(suggested.text, /uses filament 2, 5 of 16 in the project/);
  assert.match(suggested.text, /Filament 2: PLA · #D6001C · 4\.5 g -> suggested tray C2 \(index 9\)/);
  assert.match(suggested.text, /AMS mapping \(filament -> tray\): 2 -> C2, 5 -> A4/);
  assert.match(suggested.text, /Estimated filament: 24\.5 g in total/);
  assert.deepEqual(options(suggested.text).ams_mapping, { 2: 9, 5: 3 });

  // the legacy single tray is refused for this plate, on both tools
  assert.match((await invoke('preflight_print', { file, ams_slot: 3 })).text, /uses filament 2, 5\. Pass ams_mapping/);
  assert.match((await invoke('print_file', { file, ams_slot: 3, preview_id: 'x' })).text, /Pass ams_mapping/);
  assert.match((await invoke('preflight_print', { file, ams_mapping: { 2: 9 } })).text, /Choose a tray for filament 5/);
  assert.match((await invoke('preflight_print', { file, ams_mapping: { 2: 9, 5: 3 }, ams_slot: 1 })).text, /not both/);
  assert.match((await invoke('preflight_print', { file, ams_mapping: { 2: 9, 5: 3 }, remaining_g: 50 })).text, /Omit it with ams_mapping/);
  assert.match((await invoke('save_print_recipe', { name: 'two', file, ams_slot: 0 })).text, /filament 1 only/);

  // an explicit mapping that differs from the AMS is shown with its warning and can still be sent
  const swapped = await invoke('preflight_print', { file, ams_mapping: { 2: 3, 5: 9 } });
  assert.doesNotMatch(swapped.text, /Review these print options/);
  const warned = swapped.text.match(/Only after checking the warning above with the user: preview_id ([0-9a-f-]{36})/)[1];
  assert.match((await invoke('print_file', { file, ams_mapping: { 2: 9, 5: 3 }, preview_id: warned })).text, /differ from the preview/);

  // print_file must repeat the exact mapping (any key order) and sends Studio's arrays
  const review = options((await invoke('preflight_print', { file, ams_mapping: { 5: 3, 2: 9 } })).text);
  assert.equal(sent.length, 0);
  const result = await invoke('print_file', { file, ams_mapping: { 5: 3, 2: 9 }, preview_id: review.preview_id });
  assert.notEqual(result.error, true, result.text);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].args.ams_mapping), [-1, 9, -1, -1, 3, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1]);
  assert.deepEqual(JSON.parse(sent[0].args.ams_mapping2)[1], { ams_id: 2, slot_id: 1 });
  assert.deepEqual(JSON.parse(sent[0].args.ams_mapping2)[4], { ams_id: 0, slot_id: 3 });
  assert.match((await invoke('print_file', { file, ams_mapping: { 2: 9, 5: 3 }, preview_id: review.preview_id })).text, /Run preflight_print first/, 'once only');
});

test('a single-filament plate still sends only the legacy slot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bambu-mapping-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'one.3mf');
  execFileSync(pythonBin(), ['-c', `import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Metadata/plate_1.gcode', '; fixture\\n')
    z.writestr('Metadata/slice_info.config', '<config><plate><metadata key="index" value="1"/><filament id="1" type="PLA" color="#00AE42" used_g="3"/></plate></config>')
`, file]);
  const status = { _ams_age_seconds: 0, ams: { ams: [{ id: '0', tray: [{ id: '2', tray_type: 'PLA', tray_color: '00AE42FF' }] }] } };
  const tools = new Map();
  const sent = [];
  registerCloudTools({ tool: (name, _d, _s, handler) => tools.set(name, handler), registerTool: (name, _c, handler) => tools.set(name, handler) }, {
    resolvePrinters: () => [{ config: { id: 'p', name: 'P', serialNumber: 'S', host: '', accessCode: '' }, mqtt: { requestStatus: async () => status } }],
  }, new PrintRecipes(join(dir, 'recipes')), undefined, () => undefined,
  () => ({ setAccessCode() {}, call: async (cmd, args) => { sent.push(args); return { ok: true, result: 0 }; } }));
  const preflight = (await tools.get('preflight_print')({ file })).content[0].text;
  const review = JSON.parse(preflight.match(/Review these print options: (\{.*\})/)[1]);
  assert.equal(review.ams_slot, 2);
  assert.equal(review.ams_mapping, undefined);
  assert.notEqual((await tools.get('print_file')({ file, ams_slot: 2, preview_id: review.preview_id })).isError, true);
  assert.equal(sent[0].slot, 2);
  assert.equal(sent[0].ams_mapping, undefined);
  assert.equal(sent[0].ams_mapping2, undefined);
});
