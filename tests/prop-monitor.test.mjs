import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));

test('the monitor stages an editable prop at a later frame, cancels it and applies only the rehearsed transform', async t => {
  let browser;
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      browser = await chromium.launch({ executablePath, headless: true });
      break;
    } catch { /* use another installed Chromium */ }
  }
  if (!browser) { t.skip('Chromium indisponível'); return; }
  t.after(() => browser.close());
  const scene = {
    name: 'pecas', preset: 'studio', lighting: 'golden_hour', width: 640, height: 360,
    animation: { frames: 240, fps: 24 },
    camera: { location: [0, -9, 5], target: [0, 0, 1], lens: 39 },
    objects: [
      { id: 'caixa', kind: 'cube', location: [0, 0, 0], scale: [2, 2, 2], rotation_z: 0 },
      { id: 'segunda', kind: 'cone', location: [4, 0, 0], scale: [1, 1, 2], rotation_z: 0 },
      { id: 'em-movimento', kind: 'cube', location: [-3, 0, 0], keyframes: [{ frame: 240, location: [-2, 0, 0] }] },
    ],
  };
  const state = { project: 'test', scene_id: 'pecas', revision: '123456789abc', scene,
    prop_editable_ids: ['caixa', 'segunda'], pose_editable_ids: ['caixa', 'segunda'], references: [],
    project_location: { configured: true, has_content: true, display_folder: '/tmp/test' } };
  const host = `export class App {
    constructor() { window.mockApp = this; window.mockCalls = []; window.mockState = ${JSON.stringify(state)}; }
    connect() { setTimeout(() => this.ontoolresult({ structuredContent: mockState }), 20); return Promise.resolve(); }
    getHostCapabilities() { return {}; }
    updateModelContext() { return Promise.resolve({}); }
    async callServerTool({ name, arguments: args }) {
      mockCalls.push({ name, args });
      if (name === 'apply_low_poly_prop_transform') {
        const { object_id, location, rotation_z } = args;
        mockState.scene.objects = mockState.scene.objects.map(object => object.id === object_id ? { ...object, location, rotation_z } : object);
        mockState.revision = 'abcdef012345';
        const stream = new Blob([JSON.stringify(mockState.scene)]).stream().pipeThrough(new CompressionStream('gzip'));
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { structuredContent: { ...mockState, scene: undefined, scene_gzip: btoa(String.fromCharCode(...bytes)) } };
      }
      return { structuredContent: structuredClone(mockState) };
    }
  }`;
  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({ entryPoints: [join(root, 'web/director-app.js')], bundle: true, write: false, format: 'iife',
      loader: { '.glb': 'binary' }, logLevel: 'silent', plugins: [{ name: 'host-fixture', setup(build) {
        build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'mcp', namespace: 'fixture' }));
        build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: host, loader: 'js' }));
      } }] }),
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 1080 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe id="app"></iframe>');
  const html = template.replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  await page.locator('#app').evaluate((node, content) => { node.srcdoc = content; }, html);
  const frame = page.frameLocator('#app');
  await frame.locator('#prop-toggle:enabled').waitFor();
  await frame.locator('#scrubber').evaluate(slider => {
    slider.value = '60';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const canvas = frame.locator('#stage > canvas:not(#path-canvas)');
  const pixels = () => canvas.evaluate(node => node.toDataURL());
  const original = await pixels();
  await frame.locator('#prop-toggle').click();
  await frame.locator('#prop-object').selectOption('caixa');
  await frame.locator('#step-next').click();
  assert.equal(await frame.locator('#prop-state-start').textContent(), '61');
  await frame.locator('#step-back').click();
  assert.equal(await frame.locator('#prop-state-start').textContent(), '60');
  await frame.locator('#prop-mode').selectOption('take');
  const bounds = await canvas.boundingBox();
  const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  async function dragBox() {
    await page.mouse.move(center.x, center.y);
    await page.mouse.down();
    await page.mouse.move(center.x + 44, center.y + 12, { steps: 5 });
    await page.mouse.up();
  }
  await dragBox();
  assert.equal(await frame.locator('#prop-object').inputValue(), 'caixa');
  assert.ok((await pixels()) !== original);
  assert.equal(await frame.locator('#prop-apply').isDisabled(), true);
  assert.equal(await frame.locator('#export-mp4').isDisabled(), true);
  await frame.locator('body').evaluate(() => {
    mockApp.ontoolresult({ structuredContent: { ...mockState, revision: 'aaaaabbbbbcc' } });
  });
  assert.equal(await frame.locator('#revision').getAttribute('title'), state.revision, 'an incoming revision leaves the draft undisturbed');
  await frame.locator('#prop-cancel').click();
  if (await frame.locator('#prop-controls').isVisible()) await frame.locator('#prop-toggle').click();
  assert.ok((await pixels()) === original, 'cancel restores the published transform at the paused frame');
  assert.equal(await frame.locator('#revision').getAttribute('title'), state.revision);

  if (await frame.locator('#prop-controls').isHidden()) await frame.locator('#prop-toggle').click();
  await frame.locator('#prop-mode').selectOption('take');
  await dragBox();
  await frame.locator('#prop-height').fill('1.25');
  await frame.locator('#prop-height').press('Tab');
  await frame.locator('#prop-yaw').fill('35');
  await frame.locator('#prop-yaw').press('Tab');
  await frame.locator('#prop-rehearse').click();
  assert.ok(Number(await frame.locator('#scrubber').inputValue()) >= 60, 'rehearsal starts at the paused frame');
  const staged = await frame.locator('body').evaluate(() => mockCalls.filter(call => call.name === 'apply_low_poly_prop_transform'));
  assert.deepEqual(staged, []);
  assert.equal(await frame.locator('#export-mp4').isDisabled(), true);
  if (await frame.locator('#play').getAttribute('data-playing') === 'true') await frame.locator('#play').click();
  await frame.locator('#prop-apply').click();
  await frame.locator('#revision[title="abcdef012345"]').waitFor();
  const [applied] = await frame.locator('body').evaluate(() => mockCalls.filter(call => call.name === 'apply_low_poly_prop_transform'));
  assert.equal(applied.args.base_revision, state.revision);
  assert.equal(applied.args.object_id, 'caixa');
  assert.notEqual(applied.args.location[0], 0);
  assert.equal(applied.args.location[2], 1.25);
  assert.equal(applied.args.rotation_z, 35);
  await page.setViewportSize({ width: 430, height: 1000 });
  await frame.locator('#prop-toggle').click();
  const size = await frame.locator('#director-shell').evaluate(node => ({ viewport: node.clientWidth, content: node.scrollWidth }));
  assert.ok(size.content <= size.viewport, JSON.stringify(size));
  assert.deepEqual(errors, []);
});
