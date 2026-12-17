import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveModel } from '../dist/bed-inspection-models.js';

test('the configured model wins over the serial', () => {
  assert.equal(effectiveModel({ model: 'X1C', serialNumber: '31B00A000000000' }), 'X1C');
});

test('an unset model comes from a full serial number', () => {
  assert.equal(effectiveModel({ serialNumber: '31B00A000000000' }), 'H2C');
  assert.equal(effectiveModel({ model: '  ', serialNumber: '094000000000000' }), 'H2D');
});

test('unknown or partial serials stay unknown', () => {
  assert.equal(effectiveModel({ serialNumber: '31B' }), undefined);
  assert.equal(effectiveModel({}), undefined);
});
