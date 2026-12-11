import { gzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { build } from 'esbuild';
import { attachDepthControls } from '../web/depth-controls.js';

const root = fileURLToPath(new URL('../', import.meta.url));
let browserPromise;
after(async () => { await (await browserPromise)?.close(); });

// The controller contract also runs without a browser, so a missing Chromium cannot hide export guards.
function controllerFixture() {
  class Field extends EventTarget {
    constructor() { super(); this.dataset = {}; this.style = { setProperty() {} }; this.attributes = {}; }
    setAttribute(name, value) { this.attributes[name] = value; }
    get valueAsNumber() { return Number(this.value); }
  }
  const names = ['view-color', 'view-clay', 'view-depth', 'depth-status', 'depth-near', 'depth-far', 'depth-invert',
    'depth-glass', 'depth-fields', 'depth-export', 'depth-download', 'depth-location', 'depth-mode-note',
    'depth-scale', 'depth-scale-near', 'depth-scale-far'];
  const panel = Object.fromEntries(names.map(name => [name, new Field()]));
  const ctx = { project: 'test', scene_id: 'a', revision: 'one' };
  const previews = [], calls = [], busy = [];
  const view = { setViewMode(mode) { previews.push({ mode }); }, setDepthSettings(settings) { previews.push({ settings }); } };
  let reply = () => ({ artifacts: { preview: { path: '/tmp/depth.png' }, raw: { path: '/tmp/depth-16.png' } } });
  const controls = attachDepthControls({ panel, context: () => ctx, getViewer: () => view,
    call(name, args) { calls.push({ name, args }); return reply(args); }, onBusy(value) { busy.push(value); } });
  const update = (depth = { near: .5, far: 120 }) => controls.update({ ...ctx, scene: { depth } });
  update(); controls.refresh(true);
  return { panel, ctx, previews, calls, busy, controls, update,
    reply(callback) { reply = callback; }, event(name, type = 'click') { panel[name].dispatchEvent(new Event(type)); } };
}

test('controller preserves temporary settings across revisions and resets them for a new scene', () => {
  const f = controllerFixture();
  f.event('view-depth');
  f.panel['depth-near'].value = 1;
  f.panel['depth-far'].value = 60;
  f.event('depth-far', 'input');
  f.ctx.revision = 'two'; f.update();
  assert.equal(f.panel['view-depth'].attributes['aria-pressed'], 'true');
  assert.equal(f.panel['depth-near'].value, 1);
  f.ctx.scene_id = 'b'; f.update({ near: 2, far: 80 });
  assert.equal(f.panel['view-color'].attributes['aria-pressed'], 'true');
  assert.equal(f.panel['depth-near'].value, 2);
  assert.deepEqual(f.calls, [], 'local view changes never publish revisions or appearance');
  f.controls.dispose();
});

test('controller validates range and connection, revision and draft guards before exporting', () => {
  const f = controllerFixture();
  const count = f.previews.length;
  f.panel['depth-near'].value = 150; f.event('depth-near', 'input');
  assert.equal(f.panel['depth-export'].disabled, true);
  assert.equal(f.previews.length, count);
  f.event('depth-export'); assert.equal(f.calls.length, 0);
  f.panel['depth-near'].value = .5; f.event('depth-near', 'input');
  for (const flag of ['pathEditing', 'exporting']) {
    f.ctx[flag] = true; f.controls.refresh(true); f.event('depth-export');
    assert.equal(f.calls.length, 0); f.ctx[flag] = false;
  }
  f.controls.refresh(false); f.event('depth-export'); assert.equal(f.calls.length, 0);
  f.ctx.revision = 'unknown'; f.controls.refresh(true); f.event('depth-export'); assert.equal(f.calls.length, 0);
  f.controls.dispose();
});

test('controller ignores stale exports and prefers the actual 16-bit artifact for saved-path feedback', async () => {
  const f = controllerFixture();
  let resolveOld, resolveNew;
  f.reply(() => new Promise(resolve => { resolveOld = resolve; }));
  f.event('depth-export');
  assert.deepEqual(f.calls[0].args, { project: 'test', scene_id: 'a', revision: 'one', video: false, frame: 1,
    near: .5, far: 120, invert: false, glass: 'surface' });
  f.ctx.revision = 'two'; f.update();
  f.reply(() => new Promise(resolve => { resolveNew = resolve; }));
  f.event('depth-export');
  resolveOld({ artifacts: { raw: { path: '/tmp/OLD.png' } } }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.controls.busy, true);
  assert.equal(f.panel['depth-location'].hidden, true);
  resolveNew({ artifacts: { preview: { path: '/tmp/depth.png' }, raw: { path: '/tmp/depth-16.png' } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.controls.busy, false);
  assert.match(f.panel['depth-location'].textContent, /depth-16\.png/);
  f.controls.dispose();
  f.event('view-clay');
  assert.equal(f.panel['view-depth'].attributes['aria-pressed'], 'false');
});

async function browser() {
  const { chromium } = await import('playwright');
  for (const candidate of [process.env.LOW_POLY_CHROMIUM_PATH, 'playwright',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean)) {
    if (candidate !== 'playwright') { try { await access(candidate); } catch { continue; } }
    try { return await chromium.launch({ headless: true, ...(candidate === 'playwright' ? {} : { executablePath: candidate }) }); }
    catch { /* try the installed browser used by the other UI tests */ }
  }
  return null;
}

async function fixture(t) {
  const chrome = await (browserPromise ??= browser());
  if (!chrome) { t.skip('Chromium indisponível'); return null; }
  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({ stdin: { contents: "import { attachDepthControls } from './web/depth-controls.js'; window.attachDepthControls=attachDepthControls;", resolveDir: root },
      bundle: true, write: false, format: 'iife', logLevel: 'silent' }),
  ]);
  const page = await chrome.newPage({ viewport: { width: 1280, height: 900 } });
  t.after(() => page.close());
  await page.setContent(template.replace(/<script\b[\s\S]*?<\/script>/g, '').replace('<!-- DIRECTOR_CSS -->', css));
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => {
    window.ctx = { project: 'test', scene_id: 'scene-a', revision: '000000000001', pathEditing: false, exporting: false };
    window.calls = []; window.previews = []; window.downloads = []; window.busyStates = [];
    window.viewer = { setViewMode(mode) { previews.push({ mode }); }, setDepthSettings(settings) { previews.push({ settings }); } };
    window.originalScene = { appearance: 'clay', objects: [{ id: 'car', appearance: 'color' }], ground_paths: { camera: { points: [1, 2] } },
      depth: { near: .5, far: 120, invert: false, glass: 'surface' } };
    window.state = (changes = {}) => ({ project: ctx.project, scene_id: ctx.scene_id, revision: ctx.revision, scene: structuredClone(originalScene), ...changes });
    window.reply = () => ({ project: ctx.project, scene_id: ctx.scene_id, revision: ctx.revision,
      artifacts: { depth_png: { path: '/tmp/depth-preview.png', mimeType: 'image/png' } },
      download: { uri: 'low-poly://depth/test/depth.png', name: 'depth.png', mimeType: 'image/png' } });
    const panel = Object.fromEntries([...document.querySelectorAll('[id]')].map(node => [node.id, node]));
    window.controls = window.attachDepthControls({ panel, context: () => ctx, getViewer: () => viewer,
      async call(name, args) { calls.push({ name, args }); return window.reply(args); },
      async download(file) { downloads.push(file); }, canDownload: () => true, onBusy(value) { busyStates.push(value); },
    });
    controls.update(state()); controls.refresh(true);
  });
  return page;
}

test('view modes are temporary, preserve authored appearance and apply again to a replacement viewer', async t => {
  const page = await fixture(t); if (!page) return;
  await page.locator('#view-depth').click();
  await page.locator('#view-clay').click();
  await page.locator('#view-color').click();
  assert.deepEqual(await page.evaluate(() => previews.filter(entry => entry.mode).map(entry => entry.mode)), ['color', 'depth', 'clay', 'color']);
  assert.deepEqual(await page.evaluate(() => calls), [], 'preview never invokes appearance or publication tools');
  assert.deepEqual(await page.evaluate(() => originalScene), { appearance: 'clay', objects: [{ id: 'car', appearance: 'color' }],
    ground_paths: { camera: { points: [1, 2] } }, depth: { near: .5, far: 120, invert: false, glass: 'surface' } });
  await page.locator('#view-depth').click();
  await page.locator('#depth-settings summary').click();
  await page.locator('#depth-near').fill('1');
  await page.locator('#depth-far').fill('60');
  await page.locator('#depth-invert').check();
  await page.locator('#depth-glass').selectOption('ignore');
  assert.deepEqual(await page.evaluate(() => previews.filter(entry => entry.settings).at(-1).settings), { near: 1, far: 60, invert: true, glass: 'ignore' });
  await page.evaluate(() => { viewer = { setViewMode(mode) { previews.push({ mode, replacement: true }); },
    setDepthSettings(settings) { previews.push({ settings, replacement: true }); } }; controls.apply(); });
  assert.equal(await page.evaluate(() => previews.at(-1).mode), 'depth');
  await page.evaluate(() => { ctx.revision = '000000000002'; controls.update(state()); });
  assert.equal(await page.locator('#view-depth').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#depth-near').inputValue(), '1', 'same-scene revision preserves local range');
  await page.evaluate(() => { ctx.scene_id = 'scene-b'; ctx.revision = '000000000003'; controls.update(state()); });
  assert.equal(await page.locator('#view-color').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#depth-near').inputValue(), '0.5', 'new scene initializes its saved depth range');
  await page.evaluate(() => { controls.reset(); controls.update(state()); controls.refresh(true); });
  assert.equal(await page.locator('#view-color').getAttribute('aria-pressed'), 'true');
});

test('invalid ranges never reach the viewer or exporter; draft and connection guards affect export only', async t => {
  const page = await fixture(t); if (!page) return;
  await page.locator('#depth-settings summary').click();
  const before = await page.evaluate(() => previews.length);
  await page.locator('#depth-near').fill('150');
  assert.equal(await page.locator('#depth-export').isDisabled(), true);
  assert.match(await page.locator('#depth-status').textContent(), /Perto menor que Longe/);
  assert.equal(await page.evaluate(() => previews.length), before);
  await page.locator('#depth-near').fill('0.5');
  assert.equal(await page.locator('#depth-export').isEnabled(), true);
  await page.evaluate(() => { ctx.pathEditing = true; controls.refresh(true); });
  assert.equal(await page.locator('#depth-export').isDisabled(), true);
  await page.locator('#view-depth').click();
  assert.equal(await page.locator('#view-depth').getAttribute('aria-pressed'), 'true', 'mode changes preserve the current draft');
  await page.evaluate(() => { ctx.pathEditing = false; ctx.exporting = true; controls.refresh(true); });
  assert.equal(await page.locator('#depth-export').isDisabled(), true);
  await page.evaluate(() => { ctx.exporting = false; controls.refresh(false); });
  assert.equal(await page.locator('#depth-export').isDisabled(), true);
  assert.equal(await page.locator('#view-color').isEnabled(), true, 'cached scene can still be inspected');
});

test('depth export is scoped, rejects stale replies and confirms actual PNG output before offering download', async t => {
  const page = await fixture(t); if (!page) return;
  await page.evaluate(() => { window.reply = () => new Promise(resolve => { window.resolveOld = resolve; }); });
  await page.locator('#depth-export').click();
  assert.deepEqual(await page.evaluate(() => calls[0]), { name: 'export_low_poly_depth', args: {
    project: 'test', scene_id: 'scene-a', revision: '000000000001', video: false, frame: 1, near: .5, far: 120, invert: false, glass: 'surface',
  } });
  await page.evaluate(() => { ctx.revision = '000000000002'; controls.update(state());
    window.reply = () => new Promise(resolve => { window.resolveNew = resolve; }); });
  await page.locator('#depth-export').click();
  await page.evaluate(() => resolveOld({ artifacts: { png: { path: '/tmp/OLD.png' } } }));
  await page.waitForTimeout(30);
  assert.equal(await page.locator('#depth-export').isDisabled(), true, 'old finally cannot unlock the newer export');
  assert.equal(await page.locator('#depth-location').isVisible(), false);
  await page.evaluate(() => resolveNew({ project: ctx.project, scene_id: ctx.scene_id, revision: ctx.revision,
    artifacts: { image: { path: '/tmp/confirmed-depth.png', mimeType: 'image/png' } },
    download: { uri: 'low-poly://depth/new.png', name: 'new.png', mimeType: 'image/png' } }));
  await page.waitForFunction(() => document.getElementById('depth-location').textContent.includes('confirmed-depth'));
  await page.locator('#depth-download').click();
  assert.equal(await page.evaluate(() => downloads[0].name), 'new.png');
  assert.equal(await page.evaluate(() => calls.length), 2, 'download is not a scene edit');
  await page.evaluate(() => { window.reply = () => ({ artifacts: { metadata: { path: '/tmp/depth.json' } } }); });
  await page.locator('#depth-export').click();
  await page.waitForFunction(() => document.getElementById('depth-status').dataset.error === 'true');
  assert.match(await page.locator('#depth-status').textContent(), /PNG.*não foi confirmado/);
  assert.equal(await page.locator('#depth-download').isVisible(), false);
  await page.evaluate(() => { window.reply = () => { throw new Error('Renderização indisponível.'); }; });
  await page.locator('#depth-export').click();
  await page.waitForFunction(() => document.getElementById('depth-status').textContent.includes('Renderização indisponível'));
  assert.equal(await page.locator('#depth-export').isEnabled(), true);
});

test('depth settings and the compact viewing selector remain legible at 430 px', async t => {
  const page = await fixture(t); if (!page) return;
  await page.locator('#view-depth').click();
  await page.locator('#depth-settings summary').click();
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-depth-controls-'));
  await page.locator('.view-strip').screenshot({ path: join(folder, 'desktop.png') });
  await page.setViewportSize({ width: 430, height: 1000 });
  await page.locator('.view-strip').screenshot({ path: join(folder, 'narrow.png') });
  const size = await page.locator('.view-strip').evaluate(node => ({ width: node.clientWidth, scroll: node.scrollWidth,
    inputs: [...node.querySelectorAll('input,select')].map(input => ({ width: input.clientWidth, scroll: input.scrollWidth })) }));
  assert.ok(size.width <= 430 && size.scroll <= size.width);
  assert.ok(size.inputs.every(input => input.scroll <= input.width));
  t.diagnostic('Visual evidence: ' + folder);
});

test('full director panel mounts a real scene, changes depth live and restores the exact authored frame', async t => {
  const chrome = await (browserPromise ??= browser());
  if (!chrome) { t.skip('Chromium indisponível'); return; }
  const scene = { name: 'Volumes', preset: 'studio', lighting: 'golden_hour', appearance: 'color', width: 640, height: 360,
    camera: { location: [-12, -16, 9], target: [0, 0, 3], lens: 35 }, animation: { frames: 25, fps: 24 },
    depth: { near: .06, far: 60, invert: false, glass: 'surface' }, objects: [
      { id: 'near', kind: 'cube', location: [-5, 1, 0], scale: [3, 4, 5], color: '#c96c4d' },
      { id: 'far', kind: 'cube', location: [5, 10, 0], scale: [5, 4, 9], color: '#699ba0' },
    ] };
  const state = { project: 'test', scene_id: 'volumes', revision: '123456789abc', scene_gzip: gzipSync(JSON.stringify(scene)).toString('base64'), references: [],
    project_location: { configured: true, has_content: true, display_folder: '/tmp/test' } };
  const host = `export class App {
    constructor(){window.mockApp=this;window.mockCalls=[];}
    connect(){setTimeout(()=>this.ontoolresult({structuredContent:${JSON.stringify(state)}}),20);return Promise.resolve();}
    getHostCapabilities(){return {};}
    updateModelContext(){return Promise.resolve({});}
    callServerTool({name,arguments:args}){window.mockCalls.push({name,args});return Promise.resolve({structuredContent:${JSON.stringify(state)}});}
  }`;
  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({ entryPoints: [join(root, 'web/director-app.js')], bundle: true, write: false, format: 'iife',
      loader: { '.glb': 'binary' }, logLevel: 'silent', plugins: [{ name: 'mock-mcp-host', setup(bundler) {
        bundler.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'host', namespace: 'test-host' }));
        bundler.onLoad({ filter: /.*/, namespace: 'test-host' }, () => ({ contents: host, loader: 'js' }));
      } }] }),
  ]);
  const html = template.replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  const page = await chrome.newPage({ viewport: { width: 1280, height: 1000 } });
  t.after(() => page.close());
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe id="app"></iframe>');
  await page.locator('#app').evaluate((node, content) => { node.srcdoc = content; }, html);
  const frame = page.frameLocator('#app');
  await frame.locator('#view-depth:enabled').waitFor();
  const canvas = frame.locator('#stage > canvas:not(#path-canvas)');
  const pixels = () => canvas.evaluate(node => node.toDataURL());
  const color = await pixels();
  await frame.locator('#view-depth').click(); const depth = await pixels();
  assert.notEqual(depth, color, 'the real rendered image changes to depth');
  await frame.locator('#depth-settings summary').click();
  await frame.locator('#depth-far').fill('40');
  assert.notEqual(await pixels(), depth, 'the real rendered depth responds to its fixed metric range');
  await frame.locator('#view-clay').click(); assert.notEqual(await pixels(), color);
  await frame.locator('#view-color').click(); assert.equal(await pixels(), color, 'Color restores the exact authored frame');
  await page.setViewportSize({ width: 430, height: 1000 });
  const metrics = await frame.locator('#director-shell').evaluate(node => ({ width: node.scrollWidth, body: document.body.scrollWidth }));
  assert.ok(metrics.width <= 430 && metrics.body <= 430, JSON.stringify(metrics));
  const calls = await frame.locator('body').evaluate(() => window.mockCalls);
  assert.equal(calls.some(call => /appearance|revise/.test(call.name)), false, 'inspection never publishes edits');
  assert.deepEqual(errors, []);
});
