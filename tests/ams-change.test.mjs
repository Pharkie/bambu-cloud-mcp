import assert from 'node:assert/strict';
import test from 'node:test';
import { amsChangeTarget, MAX_AMS_SLOT } from '../dist/tools/ams.js';

test('change_filament reaches every tray on four AMS units', () => {
  assert.equal(MAX_AMS_SLOT, 15);
  for (const slot of [0, 3, 4, 7, 8, 11, 12, 15]) assert.deepEqual(amsChangeTarget(slot), { target: slot });
});

test('change_filament rejects slots that do not exist', () => {
  for (const slot of [-1, 16, 254, 1.5, Number.NaN]) assert.ok('error' in amsChangeTarget(slot), String(slot));
});
