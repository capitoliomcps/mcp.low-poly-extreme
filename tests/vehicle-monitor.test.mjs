import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const PUBLISHED = '123456789abc';
const APPLIED = 'abcdef012345';
const SWITCHED_OFF = 'fedcba987654';

test('the car reaction panel rehearses before saving, restores on cancel and shows server refusals', async t => {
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
    name: 'reacao', preset: 'studio', width: 640, height: 360, animation: { frames: 96, fps: 24 },
    camera: { location: [0, -14, 9], target: [0, 0, 0], lens: 35 },
    objects: [
      { id: 'cubo', kind: 'cube', location: [3, 0, 0] },
      { id: 'carro', kind: 'car', location: [-5, 0, 0], keyframes: [{ frame: 96, location: [5, 0, 0] }] },
    ],
    pose_events: { cubo: [{ at: 8, location: [2, 0, 0], rotation_z: 0 }] },
  };
  const state = { project: 'test', scene_id: 'reacao', revision: PUBLISHED, scene, vehicle_response_available: false,
    references: [], project_location: { configured: true, has_content: true, display_folder: '/tmp/test' } };
  // The mock car is parked far from its authored route from frame 12 on, so a rehearsal is unmistakable on screen.
  const impacts = { schema: 1, engine: 'mock', hz: 240,
    tracks: { cubo: [{ at: 8, hz: 240, impact_at: 40, car_id: 'carro', poses: [[2, 0, 0, 0, 0, 0, 1]] }] },
    vehicle_tracks: { carro: { at: 12, hz: 240, poses: [[-4, 0, 4, 0, 0, 0, 1]] } } };
  const host = `export class App {
    constructor() { window.mockApp = this; window.mockCalls = []; window.mockState = ${JSON.stringify(state)}; window.mockNext = {}; }
    connect() { setTimeout(() => this.ontoolresult({ structuredContent: mockState }), 20); return Promise.resolve(); }
    getHostCapabilities() { return {}; }
    updateModelContext() { return Promise.resolve({}); }
    async callServerTool({ name, arguments: args }) {
      if (!name.endsWith('_vehicle_response')) return { structuredContent: structuredClone(mockState) };
      mockCalls.push({ name, args });
      if (mockNext.error) { const text = mockNext.error; delete mockNext.error; return { isError: true, content: [{ type: 'text', text }] }; }
      const scene = structuredClone(mockState.scene);
      delete scene.impact_poses;
      if (args.enabled) scene.vehicle_impact_response = true; else delete scene.vehicle_impact_response;
      const poses = ${JSON.stringify(impacts)};
      if (!args.enabled || mockNext.noHandover) delete poses.vehicle_tracks;
      scene.impact_poses = poses;
      if (name.startsWith('rehearse')) return { structuredContent: { scene, contacts: { contacts: [] } } };
      mockState.scene = scene;
      mockState.revision = args.enabled ? '${APPLIED}' : '${SWITCHED_OFF}';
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
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe id="app"></iframe>');
  const html = template.replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  await page.locator('#app').evaluate((node, content) => { node.srcdoc = content; }, html);
  const frame = page.frameLocator('#app');
  const el = id => frame.locator('#' + id);
  const toggle = el('vehicle-response-toggle'), box = el('vehicle-response-enabled'), status = el('vehicle-response-status');
  const rehearse = el('vehicle-response-rehearse'), apply = el('vehicle-response-apply'), panel = el('vehicle-response-controls');
  const calls = () => frame.locator('body').evaluate(() => mockCalls);
  const mock = patch => frame.locator('body').evaluate((_, patch) => Object.assign(mockNext, patch), patch);
  const push = patch => frame.locator('body').evaluate((_, patch) => {
    Object.assign(mockState, patch);
    mockApp.ontoolresult({ structuredContent: structuredClone(mockState) });
  }, patch);
  async function pixelsAt(value) {
    if (await el('play').getAttribute('data-playing') === 'true') await el('play').click();
    await el('scrubber').evaluate((slider, value) => {
      slider.value = value;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }, String(value));
    return frame.locator('#stage > canvas:not(#path-canvas)').evaluate(node => node.toDataURL());
  }
  const until = (locator, text) => locator.filter({ hasText: text }).waitFor();

  await el('revision').and(frame.locator(`[title="${PUBLISHED}"]`)).waitFor();
  assert.equal(await toggle.isHidden(), true, 'hidden while the server says the reaction is not applicable');
  await push({ vehicle_response_available: true });
  await toggle.waitFor();
  const published = await pixelsAt(60);

  await toggle.click();
  assert.equal(await box.isChecked(), false);
  assert.equal(await rehearse.isDisabled(), true, 'nothing to rehearse while the box matches the revision');
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await el('export-mp4').isDisabled(), true);
  assert.equal(await el('prop-toggle').isDisabled(), true);

  await box.check();
  assert.equal(await rehearse.isDisabled(), false);
  assert.equal(await apply.isDisabled(), true, 'cannot save before rehearsing');

  await mock({ error: 'Não é possível ligar a reação do carro: motivo do servidor.' });
  await rehearse.click();
  await until(status, 'motivo do servidor');
  assert.equal(await status.getAttribute('data-error'), 'true');
  assert.equal(await apply.isDisabled(), true);

  await mock({ noHandover: true });
  await rehearse.click();
  await until(status, 'não teve impacto');
  await mock({ noHandover: false });

  await rehearse.click();
  await until(status, 'passa a reagir');
  assert.notEqual(await pixelsAt(60), published, 'the rehearsal is on screen');
  assert.equal(await apply.isDisabled(), false);
  assert.deepEqual((await calls()).at(-1), { name: 'rehearse_low_poly_vehicle_response',
    args: { project: 'test', scene_id: 'reacao', base_revision: PUBLISHED, enabled: true } });

  await box.uncheck();
  assert.equal(await pixelsAt(60), published, 'changing the box discards the rehearsal');
  assert.equal(await apply.isDisabled(), true);
  await box.check();
  await rehearse.click();
  await until(status, 'passa a reagir');
  await el('vehicle-response-cancel').click();
  assert.equal(await panel.isHidden(), true);
  assert.equal(await pixelsAt(60), published, 'cancel restores the published scene');
  assert.equal(await el('export-mp4').isDisabled(), false);
  assert.ok((await calls()).every(call => call.name.startsWith('rehearse')), 'nothing was saved so far');

  // A revision saved elsewhere while a rehearsal is open closes the panel instead of keeping a stale draft.
  await toggle.click();
  await box.check();
  await rehearse.click();
  await until(status, 'passa a reagir');
  await push({ revision: 'aaaabbbbcccc' });
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await pixelsAt(60), published);

  await toggle.click();
  await box.check();
  await rehearse.click();
  await until(status, 'passa a reagir');
  await mock({ error: 'A cena recebeu outra revisão. Atualize o painel antes de mudar a reação do carro.' });
  await apply.click();
  await until(status, 'outra revisão');
  assert.equal(await panel.isHidden(), false);
  await apply.click();
  await el('revision').and(frame.locator(`[title="${APPLIED}"]`)).waitFor();
  assert.equal(await panel.isHidden(), true);
  assert.deepEqual((await calls()).at(-1), { name: 'apply_low_poly_vehicle_response',
    args: { project: 'test', scene_id: 'reacao', base_revision: 'aaaabbbbcccc', enabled: true } });
  assert.notEqual(await pixelsAt(60), published, 'the saved reaction stays on screen');

  await toggle.click();
  assert.equal(await box.isChecked(), true, 'the box starts from the saved revision');
  await box.uncheck();
  await rehearse.click();
  await until(status, 'continua na rota');
  assert.equal(await pixelsAt(60), published);
  await apply.click();
  await el('revision').and(frame.locator(`[title="${SWITCHED_OFF}"]`)).waitFor();
  assert.equal((await calls()).at(-1).args.enabled, false);

  await page.setViewportSize({ width: 430, height: 1000 });
  await toggle.click();
  const size = await el('director-shell').evaluate(node => ({ viewport: node.clientWidth, content: node.scrollWidth }));
  assert.ok(size.content <= size.viewport, JSON.stringify(size));
  assert.deepEqual(errors, []);
});
