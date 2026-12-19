// Real stdio host + unchanged app iframe. Only UI inputs and rendered pixels
// cross the browser boundary. No asset mocks or access to a viewer instance.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const python = process.env.LOW_POLY_PYTHON || 'python3';
const executablePath = [process.env.LOW_POLY_CHROMIUM_PATH, chromium.executablePath(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(p => p && existsSync(p));
const marks = [1, 36, 37, 48, 69, 72, 73, 84, 85, 95, 96, 97, 105, 119, 144, 145, 168, 169, 180, 210, 236, 240];

async function monitor(context, client, dir, html, scene_id, calls) {
  const page = await context.newPage();
  page.on('pageerror', err => console.error(err.message));
  await page.exposeFunction('invoke', req => {
    calls.push(req.name === 'get_low_poly_universal_asset' ? req.arguments.name : req.name);
    return client.callTool(req);
  });
  const result = await client.callTool({ name: 'open_low_poly_director', arguments: { project: 'default', scene_id } });
  assert.ok(!result.isError, result.isError && result.content[0].text);
  await page.goto(pathToFileURL(join(dir, 'host.html')).href);
  await page.evaluate(({ html, result }) => {
    const iframe = document.querySelector('iframe');
    window.onmessage = async ({ data, source }) => {
      if (source !== iframe.contentWindow) return;
      if (data.method === 'ui/notifications/initialized') {
        source.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: result }, '*');
      }
      if (data.id == null) return;
      let answer = {};
      if (data.method === 'ui/initialize') answer = { protocolVersion: data.params.protocolVersion,
        hostInfo: { name: 'local', version: '1' }, hostCapabilities: { serverTools: {} }, hostContext: {} };
      if (data.method === 'tools/call') answer = await window.invoke(data.params);
      source.postMessage({ jsonrpc: '2.0', id: data.id, result: answer }, '*');
    };
    iframe.srcdoc = html;
  }, { html, result });
  const frame = page.frames()[1];
  await frame.waitForFunction(name => document.querySelector('canvas[aria-label="Cena 3D ' + name + '"]')
    || document.querySelector('#scene-error')?.textContent.trim(), scene_id);
  assert.equal(await frame.locator('#scene-error').textContent(), '');
  return frame;
}

async function pixels(frame, panel, q) {
  const image = await frame.evaluate(({ panel, q }) => {
    const slider = document.querySelector(panel ? '#scrubber' : '#seek');
    if (slider.disabled || slider.max !== '240') throw Error('Controle indisponível');
    slider.value = q;
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const value = panel ? document.querySelector('#frame-value').value : document.querySelector('#counter').textContent;
    if (parseInt(value) !== q) throw Error('Quadro errado ' + value);
    const canvas = document.querySelector(panel ? 'canvas[aria-label^="Cena 3D "]' : '#viewport');
    if (canvas.width !== 960 || canvas.height !== 540) throw Error('Tamanho de ensaio divergente');
    return canvas.toDataURL('image/png').split(',')[1];
  }, { panel, q });
  return Buffer.from(image, 'base64');
}

test('platform • MCP monitor and exported offline HTML render the same frames via transport controls', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'platform-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = process.env.PLATFORM_EVIDENCE || dir;
  await mkdir(out, { recursive: true });
  const workspace = join(dir, 'workspace');
  const env = { PATH: process.env.PATH, LOW_POLY_UPDATE_CHECK: '0', LOW_POLY_WORKSPACE_DIR: workspace,
    LOW_POLY_PROJECT_ROOTS: '[]', LOW_POLY_LIBRARY_DIR: join(dir, 'absent'), LOW_POLY_COMPACT_HISTORY: '0' };
  await writeFile(join(dir, 'host.html'), '<iframe width="1220" height="850"></iframe>');
  const client = new Client({ name: 'platform-acting', version: '1' });
  const browser = await chromium.launch({ executablePath, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  t.after(async () => { await browser.close(); await client.close(); });
  await mkdir(workspace);
  await client.connect(new StdioClientTransport({ command: python, args: ['server.py'], env, cwd: root }));
  const { contents } = await client.readResource({ uri: 'ui://low-poly-director/director.html' });
  const html = contents[0].text;
  const report = { browser: browser.version(), panel: hash(html), variants: {} };
  for (const variant of ['yes', 'no']) {
    const name = 'plataforma-' + variant;
    const fixture = join(root, 'tests/fixtures/platform-' + variant + '.json');
    const revision = hash(await readFile(fixture)).slice(0, 12);
    // Read-only rehearsal using a private legacy fixture, never a publication.
    const saved = join(workspace, 'default', name, 'revisions', revision);
    await mkdir(saved, { recursive: true });
    const spec = join(saved, 'scene.json');
    const compiled = execFileSync(python, ['-c', [
      'import sys', 'from scene_spec import SceneSpec', 'from choreography import prepare_choreography',
      'scene = SceneSpec.model_validate_json(open(sys.argv[1]).read())',
      'print(prepare_choreography(scene).model_dump_json())',
    ].join('\n'), fixture], { cwd: root });
    await writeFile(spec, compiled);
    await writeFile(join(saved, 'revision.json'), JSON.stringify({ project: 'default', scene_id: name, name,
      revision, created_at: '2026-12-18T12:00:00Z', width: 960, height: 540, fps: 24, frames: 240 }));
    const folder = join(out, variant);
    execFileSync(process.execPath, ['scripts/build-preview.mjs', '--spec', spec, '--out', folder], { env, cwd: root });
    const file = join(folder, 'scene.html');
    const context = await browser.newContext({ offline: true });
    const requests = [], calls = [], frames = {};
    context.on('request', req => requests.push(new URL(req.url()).protocol));
    const panel = await monitor(context, client, dir, html, name, calls);
    const page = await context.newPage();
    await page.goto(pathToFileURL(file).href);
    await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
    assert.equal(await page.evaluate(() => window.lowPolyError), undefined);
    const sequence = process.env.PLATFORM_ALL_FRAMES ? Array.from({ length: 240 }, (_, i) => i + 1) : marks;
    for (const q of sequence) {
      const [monitor, exported] = await Promise.all([pixels(panel, true, q), pixels(page, false, q)]);
      const key = String(q).padStart(3, '0');
      if (marks.includes(q)) await writeFile(join(folder, 'panel-' + key + '.png'), monitor);
      await writeFile(join(folder, key + '.png'), exported);
      frames[q] = { panel: hash(monitor), html: hash(exported) };
      assert.equal(frames[q].panel, frames[q].html, name + ' Q' + q);
      if (q % 60 === 0) t.diagnostic(name + ' Q' + q);
    }
    if (process.env.PLATFORM_ALL_FRAMES) {
      // Also run uninterrupted playback. It can skip presentation frames under
      // load, so the exact comparison above uses the two public scrubbers.
      const play = async (frame, selector, control) => frame.evaluate(async ([selector, control]) => {
        const slider = document.querySelector(selector);
        const started = performance.now();
        document.querySelector(control).click();
        const samples = new Set();
        do {
          await new Promise(resolve => requestAnimationFrame(resolve));
          samples.add(slider.valueAsNumber);
          if (performance.now() - started > 30000) throw Error('Transporte não chegou ao fim.');
        } while (slider.valueAsNumber < 240);
        return { first: Math.min(...samples), last: Math.max(...samples), observed: samples.size, ms: performance.now() - started };
      }, [selector, control]);
      const playback = [await play(panel, '#scrubber', '#play'), await play(page, '#seek', '#toggle')];
      await writeFile(join(folder, 'playback.json'), JSON.stringify(playback));
      for (const run of playback) assert.ok(run.first < 37 && run.observed > 10 && run.last === 240);
    }
    assert.ok(requests.every(p => p === 'file:'));
    for (const key of ['mannequin', 'female', 'motions', 'pilot']) assert.equal(calls.filter(c => c === key).length, 1);
    assert.ok(new Set(Object.values(frames).map(f => f.html)).size > 12);
    report.variants[variant] = { fixture: hash(await readFile(fixture)), compiled: hash(compiled),
      html: hash(await readFile(file)), requests, calls, frames };
    await context.close();
  }
  const { yes, no } = report.variants;
  for (const q of [1, 69, 73, 84, 168, 169, 236, 240]) assert.equal(yes.frames[q].html, no.frames[q].html);
  for (const q of [95, 105, 119]) assert.notEqual(yes.frames[q].html, no.frames[q].html);
  await writeFile(join(out, 'browser.json'), JSON.stringify(report, null, 2));
});
