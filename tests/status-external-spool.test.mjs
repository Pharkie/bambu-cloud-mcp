import assert from 'node:assert/strict';
import test from 'node:test';
import { formatExternalSpoolLines } from '../dist/tools/status.js';

const spool = (id, type, color, sub) => ({ id, tray_type: type, tray_color: color, tray_sub_brands: sub });

test('loaded external spools are listed, empty holders are not', () => {
  assert.deepEqual(formatExternalSpoolLines({ vir_slot: [spool('254', 'TPU', 'FFFFFFFF', 'TPU 95A HF'), spool('255', '', '00000000', '')] }), [
    '\n**External spool:**',
    '- External (254): TPU 95A HF, #FFFFFF',
  ]);
});

test('falls back to the material type and says when the colour is unknown', () => {
  assert.deepEqual(formatExternalSpoolLines({ vir_slot: [spool('255', 'PETG')] }).slice(1), ['- External (255): PETG, unknown colour']);
});

test('no section without a loaded external spool', () => {
  assert.deepEqual(formatExternalSpoolLines({}), []);
  assert.deepEqual(formatExternalSpoolLines({ vir_slot: [spool('254', '', '00000000')] }), []);
});
