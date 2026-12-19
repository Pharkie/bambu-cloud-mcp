import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const enabled = process.env.BAMBU_STUDIO_SLICE_SMOKE === '1';

// A closed, outward-facing 10 x 10 x 3 mm box, generated without CAD dependencies.
function boxStl() {
  const corners = [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0],
    [0, 0, 3], [10, 0, 3], [10, 10, 3], [0, 10, 3]];
  const faces = [
    [[0, 0, -1], 0, 3, 2, 1], [[0, 0, 1], 4, 5, 6, 7],
    [[0, -1, 0], 0, 1, 5, 4], [[1, 0, 0], 1, 2, 6, 5],
    [[0, 1, 0], 2, 3, 7, 6], [[-1, 0, 0], 3, 0, 4, 7],
  ];
  const facets = faces.flatMap(([normal, a, b, c, d]) => [[a, b, c], [a, c, d]].map(triangle =>
    `facet normal ${normal.join(' ')}\nouter loop\n${triangle.map(i => `vertex ${corners[i].join(' ')}`).join('\n')}\nendloop\nendfacet`));
  return `solid fixture\n${facets.join('\n')}\nendsolid fixture\n`;
}

// Explicit opt-in: run against a native Studio installation with network access denied.
// No printer connections, cloud clients or personal Studio presets are involved.
test('native Studio slices an X1 Carbon PLA part and renders the toolpaths via MCP', {
  skip: !enabled && 'Set BAMBU_STUDIO_SLICE_SMOKE=1 to run the offline native slicer smoke test',
  timeout: 25 * 60 * 1000,
}, async () => {
  assert.equal(process.platform, 'darwin', 'This test needs the macOS Bambu Studio bundle');
  const previous = process.env;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bambu-studio-slice-'));
  const client = new Client({ name: 'slice-smoke-client', version: '1.0.0' });
  const server = new McpServer({ name: 'slice-smoke-server', version: '1.0.0' });
  try {
    const { resolveStudio, studioResources } = await import('../dist/studio.js');
    const env = { PATH: previous.PATH || '/usr/bin:/bin' };
    if (previous.BAMBU_STUDIO_BIN) env.BAMBU_STUDIO_BIN = previous.BAMBU_STUDIO_BIN;
    if (previous.BAMBU_STUDIO_RESOURCES) env.BAMBU_STUDIO_RESOURCES = previous.BAMBU_STUDIO_RESOURCES;
    const installation = resolveStudio(env, os.homedir());
    assert.equal(installation.kind, 'native');
    const studio = installation.bin;
    assert.ok(path.isAbsolute(studio), 'BAMBU_STUDIO_BIN must be an absolute native executable path');
    await fs.access(studio);
    const resources = await studioResources(installation, env, home);
    const config = resolveStudio(env, home).configDir;
    const system = path.join(config, 'system', 'BBL');
    const presets = path.join(home, 'presets');
    const work = path.join(home, 'work');
    const tmp = path.join(home, 'tmp');
    await fs.mkdir(system, { recursive: true });
    await fs.mkdir(tmp);
    for (const kind of ['machine', 'process', 'filament']) {
      await fs.cp(path.join(resources, 'profiles', 'BBL', kind), path.join(system, kind), { recursive: true });
    }
    // This test's own Node process uses an allow-listed environment before the production module
    // is imported, so both the module's cached paths and the slicer subprocess stay isolated.
    process.env = {
      HOME: home, CFFIXED_USER_HOME: home, TMPDIR: tmp,
      XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      ...env, BAMBU_STUDIO_BIN: studio, BAMBU_STUDIO_DATA_DIR: config,
      BAMBU_PRESET_DIR: presets, BAMBU_WORK_DIR: work,
      ...(previous.BAMBU_PYTHON ? { BAMBU_PYTHON: previous.BAMBU_PYTHON } : {}),
    };
    const { pythonBin } = await import('../dist/python.js');
    const python = pythonBin();
    execFileSync(python, [path.join(root, 'scripts', 'export-presets.py'),
      '--machine', 'Bambu Lab X1 Carbon 0.4 nozzle', '--process', '0.20mm Standard @BBL X1C',
      '--filament', 'Bambu PLA Basic @BBL X1C', '--out', presets], { timeout: 30000 });
    const fixture = path.join(home, 'box.stl');
    await fs.writeFile(fixture, boxStl());

    const unexpected = () => assert.fail('Offline slice attempted to use a printer or cloud agent');
    const { registerCloudTools } = await import('../dist/tools/cloud.js');
    registerCloudTools(server, { resolvePrinters: unexpected }, {}, unexpected, unexpected, unexpected, unexpected);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const response = await client.callTool({ name: 'slice_for_print', arguments: { files: [fixture], brim_width_mm: 0 } },
      undefined, { timeout: 23 * 60 * 1000 });
    const file = path.join(work, 'box', 'box.3mf');
    const summary = response.content.find(item => item.type === 'text')?.text;
    assert.ok(!response.isError && summary?.startsWith(`Sliced: ${file}\n`), summary || 'Missing slice summary');
    const result = JSON.parse(await fs.readFile(path.join(work, 'box', 'result.json'), 'utf8'));
    assert.equal(result.return_code, 0);
    assert.equal(result.sliced_plates.length, 1);
    assert.ok(result.sliced_plates[0].main_predication > 0);
    assert.ok(result.sliced_plates[0].filaments[0].total_used_g > 0);
    const checked = JSON.parse(execFileSync(python, [path.join(root, 'scripts', 'check_print.py'), file, '1'], { timeout: 15000 }));
    assert.equal(checked.filament_type, 'PLA');
    assert.ok(checked.estimated_g > 0);
    // render_plate.py reads real extrusion moves from Metadata/plate_1.gcode; the tool must
    // return its actual PNG, not just a successful slicer exit or a thumbnail from the archive.
    const preview = response.content.find(item => item.type === 'image');
    assert.equal(preview?.mimeType, 'image/png');
    const png = Buffer.from(preview.data, 'base64');
    assert.ok(png.length > 1000);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.deepEqual(png, await fs.readFile(path.join(work, 'box', 'box_preview.png')));
  } finally {
    try {
      await client.close();
      await server.close();
    } finally {
      process.env = previous;
      await fs.rm(home, { recursive: true, force: true });
    }
  }
});
