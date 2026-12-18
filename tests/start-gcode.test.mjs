import assert from 'node:assert/strict';
import test from 'node:test';
import { isBambuStartGcode } from '../dist/start-gcode.js';

test('old machine marker', () => assert.ok(isBambuStartGcode(';===== machine: X1 =========================\nG28\n')));
test('X2D banner with a real M620', () => assert.ok(isBambuStartGcode(';M1002 set_flag a=1\n\n;======== X2D start gcode==========\nG28\n  M620 S1\n')));
test('banner without M620', () => assert.ok(!isBambuStartGcode(';======== X2D start gcode==========\nG28\n')));
test('M620 only in a comment', () => assert.ok(!isBambuStartGcode(';======== X2D start gcode==========\nG28\n; M620 disabled\n')));
test('generic G-code', () => assert.ok(!isBambuStartGcode('G28\nG1 Z5')));
