import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAmsLines } from '../dist/tools/status.js';

const tray = (id, type, color, sub, remain) => ({ id, tray_type: type, tray_color: color, tray_sub_brands: sub, remain });
const unit = (id, trays, extra = {}) => ({ id, temp: '25.0', humidity: '2', humidity_raw: '40', tray: trays, ...extra });

test('each AMS unit gets its own heading and A1-D4 slot names', () => {
  const lines = formatAmsLines({
    ams: {
      tray_now: '5',
      ams: [
        unit('0', [tray('0', 'PLA', 'FEC600FF', 'PLA Basic', 100), tray('1', 'PLA', '482960FF', 'PLA Basic', 100)]),
        unit('1', [tray('0', 'PETG', '000000FF', 'PETG Basic', 16), tray('1', 'PLA', '9B9EA0FF', 'PLA Matte', 8)], { temp: '24.6', humidity_raw: '36' }),
      ],
    },
  });
  assert.deepEqual(lines, [
    '\n**AMS 1** (25.0 °C, humidity 40%)',
    '- A1 [slot 0]: PLA Basic, #FEC600, 100% left',
    '- A2 [slot 1]: PLA Basic, #482960, 100% left',
    '\n**AMS 2** (24.6 °C, humidity 36%)',
    '- B1 [slot 4]: PETG Basic, #000000, 16% left',
    '- B2 [slot 5]: PLA Matte, #9B9EA0, 8% left (loaded)',
  ]);
});

test('empty trays, unknown colours and unknown remaining are said plainly', () => {
  const lines = formatAmsLines({ ams: { ams: [unit('0', [tray('0'), tray('1', 'PLA', undefined, undefined, -1)])] } });
  assert.deepEqual(lines.slice(1), ['- A1 [slot 0]: empty', '- A2 [slot 1]: PLA, unknown colour']);
});

test('untagged spools report remain 0 because nothing is measured, so no percentage is shown', () => {
  const lines = formatAmsLines({ ams: { ams: [unit('0', [
    { ...tray('0', 'ABS', '161616FF', undefined, 0), tag_uid: '0000000000000000' },
    { ...tray('1', 'PLA', 'FFFFFFFF', 'PLA Basic', 0), tag_uid: '5A1B2C3D00000000' },
  ])] } });
  assert.deepEqual(lines.slice(1), ['- A1 [slot 0]: ABS, #161616', '- A2 [slot 1]: PLA Basic, #FFFFFF, 0% left']);
});

test('AMS HT units get their own names', () => {
  const lines = formatAmsLines({ ams: { ams: [unit('128', [tray('0', 'ABS', '00AE42FF', 'ABS', 50)])] } });
  assert.deepEqual(lines, ['\n**AMS HT 1** (25.0 °C, humidity 40%)', '- HT1 [slot 128]: ABS, #00AE42, 50% left']);
});

test('no AMS means no section', () => {
  assert.deepEqual(formatAmsLines({}), []);
});
