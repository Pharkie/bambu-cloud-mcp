// npm test: node tests, then python tests. An explicit file list because cmd.exe doesn't expand
// tests/*.test.mjs and Node < 21 won't either; pythonBin() because Windows has no python3.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { pythonBin } from '../dist/python.js';

const run = (bin, args) => spawnSync(bin, args, { stdio: 'inherit' }).status ?? 1;
const files = readdirSync('tests').filter((f) => f.endsWith('.test.mjs')).map((f) => `tests/${f}`);
process.exit(run(process.execPath, ['--test', ...files]) || run(pythonBin(), ['-m', 'unittest', 'discover', '-s', 'tests']));
