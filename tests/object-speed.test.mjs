import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import {
  buildNextObjectSpeedWindows,
  maxSourceSeconds,
  rateToPreset,
  screenFrameForSourceSeconds,
  windowsEqual,
} from '../web/object-speed-controls.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const PUBLISHED = '111122223333';
const APPLIED_REV = '444455556666';
const SECOND_REV = '777788889999';
const CLEARED_REV = 'aaaa1111bbbb';
const EXTERNAL_REV = 'cccc2222dddd';

test('object speed helper validation, ceiling, normal trimming, and multi-window preservation', () => {
  assert.equal(maxSourceSeconds({ frames: 97, fps: 24 }), 4);
  assert.equal(maxSourceSeconds({ frames: 96, fps: 24 }), Math.round((95 / 24) * 1e9) / 1e9);
  assert.equal(
    maxSourceSeconds({ frames: 97, fps: 24, speed_windows: [{ start: 1, end: 2, rate: 0 }] }),
    3,
  );

  assert.equal(screenFrameForSourceSeconds(0, { frames: 97, fps: 24 }), 1);
  assert.equal(
    screenFrameForSourceSeconds(1.5, { frames: 97, fps: 24, speed_windows: [{ start: 0.5, end: 1.5, rate: 0 }] }),
    61,
  );

  assert.equal(rateToPreset(0), 'stop');
  assert.equal(rateToPreset(0.25), 'slow');
  assert.equal(rateToPreset(1), 'normal');
  assert.equal(rateToPreset(2), 'fast');
  assert.equal(rateToPreset(5), null);

  assert.equal(windowsEqual([{ start: 0, end: 1, rate: 0.5 }], [{ start: 0, end: 1, rate: 0.5 }]), true);
  assert.equal(windowsEqual([{ start: 0, end: 1, rate: 0.5 }], [{ start: 0, end: 1, rate: 2 }]), false);

  const ceiling = buildNextObjectSpeedWindows({
    savedWindows: [],
    editingIndex: null,
    start: 1,
    end: 3.1,
    rate: 0.5,
    fps: 24,
    maxSeconds: 3,
  });
  assert.equal(ceiling.valid, false);
  assert.match(ceiling.error, /último segundo-fonte/);

  const tooShort = buildNextObjectSpeedWindows({
    savedWindows: [],
    editingIndex: null,
    start: 1,
    end: 1.01,
    rate: 0.5,
    fps: 24,
    maxSeconds: 3,
  });
  assert.equal(tooShort.valid, false);
  assert.match(tooShort.error, /1 quadro-fonte/);

  const added = buildNextObjectSpeedWindows({
    savedWindows: [],
    editingIndex: null,
    start: 0.5,
    end: 1.5,
    rate: 0.5,
    fps: 24,
    maxSeconds: 4,
  });
  assert.equal(added.valid, true);
  assert.deepEqual(added.windows, [{ start: 0.5, end: 1.5, rate: 0.5 }]);

  // Touching boundary start == prev.end is valid and preserves the earlier window.
  const touching = buildNextObjectSpeedWindows({
    savedWindows: added.windows,
    editingIndex: null,
    start: 1.5,
    end: 2.5,
    rate: 2,
    fps: 24,
    maxSeconds: 4,
  });
  assert.equal(touching.valid, true);
  assert.deepEqual(touching.windows, [
    { start: 0.5, end: 1.5, rate: 0.5 },
    { start: 1.5, end: 2.5, rate: 2 },
  ]);

  const overlapping = buildNextObjectSpeedWindows({
    savedWindows: touching.windows,
    editingIndex: null,
    start: 1.2,
    end: 1.8,
    rate: 0,
    fps: 24,
    maxSeconds: 4,
  });
  assert.equal(overlapping.valid, false);
  assert.match(overlapping.error, /sobrepõe/);

  // Editing index 1 replaces only index 1 and keeps index 0 intact.
  const edited = buildNextObjectSpeedWindows({
    savedWindows: touching.windows,
    editingIndex: 1,
    start: 1.5,
    end: 2.5,
    rate: 0,
    fps: 24,
    maxSeconds: 4,
  });
  assert.equal(edited.valid, true);
  assert.deepEqual(edited.windows, [
    { start: 0.5, end: 1.5, rate: 0.5 },
    { start: 1.5, end: 2.5, rate: 0 },
  ]);

  // Setting rate = 1 trims/removes that segment without touching other windows.
  const trimmed = buildNextObjectSpeedWindows({
    savedWindows: edited.windows,
    editingIndex: 0,
    start: 1.0,
    end: 1.5,
    rate: 1,
    fps: 24,
    maxSeconds: 4,
  });
  assert.equal(trimmed.valid, true);
  assert.deepEqual(trimmed.windows, [
    { start: 0.5, end: 1.0, rate: 0.5 },
    { start: 1.5, end: 2.5, rate: 0 },
  ]);

  const max12 = Array.from({ length: 12 }, (_, i) => ({ start: i * 0.2, end: i * 0.2 + 0.1, rate: 0.5 }));
  const over12 = buildNextObjectSpeedWindows({
    savedWindows: max12,
    editingIndex: null,
    start: 3,
    end: 3.5,
    rate: 2,
    fps: 24,
    maxSeconds: 4,
  });
  assert.equal(over12.valid, false);
  assert.match(over12.error, /12 janelas/);

  const over16 = buildNextObjectSpeedWindows({
    savedWindows: [],
    editingIndex: null,
    start: 0,
    end: 1,
    rate: 0.5,
    fps: 24,
    maxSeconds: 4,
    otherObjectsCount: 16,
  });
  assert.equal(over16.valid, false);
  assert.match(over16.error, /16 elementos/);
});

test('object speed UI rehearses, validates freeze marks, preserves multiple windows, handles contacts/CAS, and fits 430px', async (t) => {
  let browser;
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      browser = await chromium.launch({ executablePath, headless: true });
      break;
    } catch { /* try next Chromium path */ }
  }
  if (!browser) { t.skip('Chromium indisponível'); return; }
  t.after(() => browser.close());

  const baseScene = {
    name: 'ritmo-local',
    preset: 'studio',
    width: 640,
    height: 360,
    animation: {
      frames: 97,
      fps: 24,
      speed_windows: [{ start: 1, end: 1.5, rate: 0 }],
    },
    camera: { location: [0, -14, 9], target: [0, 0, 0], lens: 35 },
    objects: [
      { id: 'carro-azul', kind: 'car', color: '#176bd4', location: [-8, -1, 0],
        keyframes: [{ frame: 97, location: [8, -1, 0], rotation_z: 0 }] },
      { id: 'pedestre', kind: 'actor', actor: { model: 'male' }, location: [-4, 2, 0],
        keyframes: [{ frame: 97, location: [4, 2, 0], rotation_z: 0 }] },
    ],
  };

  const state = {
    project: 'test',
    scene_id: 'ritmo-local',
    revision: PUBLISHED,
    scene: baseScene,
    object_speed_editable_ids: ['carro-azul', 'pedestre'],
    world_rules: {
      profile: 'studio',
      configured: false,
      overrides: {},
      rules: { vehicle_impact_response: { effective: false, source: 'profile', profile_default: false, eligible: true, reason: null, applies: false } },
    },
    references: [],
    project_location: { configured: true, has_content: true, display_folder: '/tmp/test' },
  };

  const host = `export class App {
    constructor() {
      window.mockApp = this;
      window.mockCalls = [];
      window.mockState = ${JSON.stringify(state)};
      window.mockNext = {};
    }
    connect() { setTimeout(() => this.ontoolresult({ structuredContent: mockState }), 20); return Promise.resolve(); }
    getHostCapabilities() { return {}; }
    updateModelContext() { return Promise.resolve({}); }
    async callServerTool({ name, arguments: args }) {
      if (!name.endsWith('_object_speed')) return { structuredContent: structuredClone(mockState) };
      mockCalls.push({ name, args });
      if (mockNext.error) {
        const text = mockNext.error;
        delete mockNext.error;
        return { isError: true, content: [{ type: 'text', text }] };
      }
      const nextScene = structuredClone(mockState.scene);
      const map = { ...(nextScene.object_speed_windows ?? {}) };
      if (args.windows?.length) map[args.object_id] = args.windows;
      else delete map[args.object_id];
      if (Object.keys(map).length) nextScene.object_speed_windows = map;
      else delete nextScene.object_speed_windows;

      if (name.startsWith('rehearse')) {
        return {
          structuredContent: {
            scene: nextScene,
            contacts: mockNext.contacts ?? { ok: true, contacts: [], between_frames: [], near_misses: [] },
          },
        };
      }
      mockState.scene = nextScene;
      mockState.revision = mockNext.revision ?? '${APPLIED_REV}';
      delete mockNext.revision;
      delete mockNext.contacts;
      return { structuredContent: structuredClone(mockState) };
    }
  }`;

  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({
      entryPoints: [join(root, 'web/director-app.js')],
      bundle: true,
      write: false,
      format: 'iife',
      loader: { '.glb': 'binary' },
      logLevel: 'silent',
      plugins: [{
        name: 'host-fixture',
        setup(buildPlugin) {
          buildPlugin.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'mcp', namespace: 'fixture' }));
          buildPlugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: host, loader: 'js' }));
        },
      }],
    }),
  ]);

  const page = await browser.newPage({ viewport: { width: 1280, height: 1080 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent('<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe id="app"></iframe>');
  const html = template
    .replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  await page.locator('#app').evaluate((node, content) => { node.srcdoc = content; }, html);

  const frame = page.frameLocator('#app');
  const el = (id) => frame.locator('#' + id);
  const toggle = el('object-speed-toggle');
  const panel = el('object-speed-controls');
  const objectSelect = el('object-speed-object');
  const windowSelect = el('object-speed-window');
  const startInput = el('object-speed-start');
  const endInput = el('object-speed-end');
  const markStart = el('object-speed-mark-start');
  const markEnd = el('object-speed-mark-end');
  const rateInput = el('object-speed-rate');
  const presetStop = el('object-speed-preset-stop');
  const presetFast = el('object-speed-preset-fast');
  const clearBtn = el('object-speed-clear');
  const cancelBtn = el('object-speed-cancel');
  const rehearseBtn = el('object-speed-rehearse');
  const applyBtn = el('object-speed-apply');
  const statusEl = el('object-speed-status');
  const preserveNote = el('object-speed-preserve-note');

  const calls = () => frame.locator('body').evaluate(() => mockCalls);
  const mock = (patch) => frame.locator('body').evaluate((_, p) => Object.assign(mockNext, p), patch);
  const push = (patch) => frame.locator('body').evaluate((_, p) => {
    Object.assign(mockState, p);
    mockApp.ontoolresult({ structuredContent: structuredClone(mockState) });
  }, patch);
  async function scrubTo(value) {
    if (await el('play').getAttribute('data-playing') === 'true') await el('play').click();
    await el('scrubber').evaluate((slider, val) => {
      slider.value = val;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }, String(value));
  }
  async function pixelsAt(value) {
    await scrubTo(value);
    return frame.locator('#stage > canvas:not(#path-canvas)').evaluate((node) => node.toDataURL());
  }
  const until = (locator, text) => locator.filter({ hasText: text }).waitFor();

  await el('revision').and(frame.locator(`[title="${PUBLISHED}"]`)).waitFor();
  assert.equal(await toggle.isHidden(), false);
  assert.equal(await toggle.isDisabled(), false);

  const publishedPixels = await pixelsAt(73);

  await toggle.click();
  assert.equal(await panel.isHidden(), false);
  assert.match(await panel.textContent(), /Ao sair da janela, o objeto volta ao ritmo normal a partir da posição em que ficou/);
  assert.equal(await objectSelect.inputValue(), 'carro-azul');
  assert.equal(await el('export-mp4').isDisabled(), true);

  // Marking both start and end inside global 0x freeze (screen frames 25..37 are frozen at source 1 s) warns clearly.
  await scrubTo(28);
  await markStart.click();
  await scrubTo(34);
  await markEnd.click();
  await until(statusEl, 'parada global (0×)');
  assert.equal(await rehearseBtn.isDisabled(), true);

  // Use source seconds outside the freeze: 0 to 1.5 s at 0x stop.
  await startInput.fill('0');
  await endInput.fill('1.5');
  await presetStop.click();
  assert.equal(await rateInput.inputValue(), '0');
  assert.equal(await presetStop.getAttribute('aria-pressed'), 'true');
  assert.equal(await rehearseBtn.isDisabled(), false);
  assert.equal(await applyBtn.isDisabled(), true);

  // Backend contact refusal strips MCP prefix and keeps Aplicar locked.
  await mock({ error: 'Error executing tool rehearse_low_poly_object_speed: o ritmo individual vale para trajetórias sem contato entre objetos; o motor usa um único relógio para colisões.' });
  await rehearseBtn.click();
  await until(statusEl, 'o ritmo individual vale para trajetórias sem contato');
  assert.doesNotMatch(await statusEl.textContent(), /Error executing tool/);
  assert.equal(await statusEl.getAttribute('data-error'), 'true');
  assert.equal(await applyBtn.isDisabled(), true);

  // Successful rehearsal swaps viewer to draft and changes rendered frame; Reverso works only locally in preview.
  await rehearseBtn.click();
  await until(statusEl, 'Ensaio pronto para “carro azul”');
  assert.equal(await applyBtn.isDisabled(), false);
  assert.notEqual(await pixelsAt(73), publishedPixels);
  assert.deepEqual((await calls()).at(-1), {
    name: 'rehearse_low_poly_object_speed',
    args: {
      project: 'test',
      scene_id: 'ritmo-local',
      base_revision: PUBLISHED,
      object_id: 'carro-azul',
      windows: [{ start: 0, end: 1.5, rate: 0 }],
    },
  });

  const callCountBeforeReverse = (await calls()).length;
  await el('play-reverse').click();
  assert.equal(await el('play-reverse').getAttribute('aria-pressed'), 'true');
  assert.equal((await calls()).length, callCountBeforeReverse, 'reverse toggle stays local to preview');
  await el('play-reverse').click();

  // Editing an input discards rehearsal and restores published viewer.
  await endInput.fill('1.2');
  assert.equal(await pixelsAt(73), publishedPixels);
  assert.equal(await applyBtn.isDisabled(), true);

  // Cancel restores published viewer and leaves no persisted mutations.
  await endInput.fill('1.5');
  await rehearseBtn.click();
  await until(statusEl, 'Ensaio pronto para “carro azul”');
  await cancelBtn.click();
  assert.equal(await panel.isHidden(), true);
  assert.equal(await pixelsAt(73), publishedPixels);
  assert.ok((await calls()).every((c) => c.name.startsWith('rehearse')));

  // External revision closes panel cleanly (CAS).
  await toggle.click();
  await startInput.fill('0');
  await endInput.fill('1.5');
  await presetStop.click();
  await rehearseBtn.click();
  await until(statusEl, 'Ensaio pronto para “carro azul”');
  await push({ revision: EXTERNAL_REV });
  await panel.waitFor({ state: 'hidden' });
  assert.equal(await pixelsAt(73), publishedPixels);

  // Stale base_revision error keeps panel open and retry succeeds with latest revision.
  await toggle.click();
  await startInput.fill('0');
  await endInput.fill('1.5');
  await presetStop.click();
  await rehearseBtn.click();
  await until(statusEl, 'Ensaio pronto para “carro azul”');
  await mock({ error: 'A cena recebeu outra revisão. Atualize o painel antes de alterar o ritmo.' });
  await applyBtn.click();
  await until(statusEl, 'outra revisão');
  assert.equal(await panel.isHidden(), false);
  await applyBtn.click();
  await el('revision').and(frame.locator(`[title="${APPLIED_REV}"]`)).waitFor();
  assert.equal(await panel.isHidden(), true);
  assert.deepEqual((await calls()).at(-1), {
    name: 'apply_low_poly_object_speed',
    args: {
      project: 'test',
      scene_id: 'ritmo-local',
      base_revision: EXTERNAL_REV,
      object_id: 'carro-azul',
      windows: [{ start: 0, end: 1.5, rate: 0 }],
    },
  });
  assert.notEqual(await pixelsAt(73), publishedPixels);

  // Adding a second window preserves the first saved window in the payload.
  await toggle.click();
  assert.match(await preserveNote.textContent(), /a janela salva fica preservada: 0 s – 1,5 s · 0×/);
  await startInput.fill('2');
  await endInput.fill('3');
  await presetFast.click();
  await rehearseBtn.click();
  await until(statusEl, '2 janelas');
  await mock({ revision: SECOND_REV });
  await applyBtn.click();
  await el('revision').and(frame.locator(`[title="${SECOND_REV}"]`)).waitFor();
  assert.deepEqual((await calls()).at(-1).args.windows, [
    { start: 0, end: 1.5, rate: 0 },
    { start: 2, end: 3, rate: 2 },
  ]);

  // Clear all windows sends windows: [] and restores published normal timing.
  await toggle.click();
  assert.equal(await windowSelect.locator('option').count(), 3);
  await clearBtn.click();
  await rehearseBtn.click();
  await until(statusEl, 'ritmo normal restaurado');
  await mock({ revision: CLEARED_REV });
  await applyBtn.click();
  await el('revision').and(frame.locator(`[title="${CLEARED_REV}"]`)).waitFor();
  assert.deepEqual((await calls()).at(-1).args.windows, []);

  // Realistic profile disables object speed toggle when object_speed_editable_ids is [].
  await push({
    revision: 'eeee9999ffff',
    scene: { ...baseScene, world_profile: 'realistic', object_speed_windows: undefined },
    object_speed_editable_ids: [],
  });
  await el('revision').and(frame.locator('[title="eeee9999ffff"]')).waitFor();
  assert.equal(await toggle.isDisabled(), true);
  assert.match(await toggle.getAttribute('title'), /Realista/);

  // Re-enable for 430px mobile layout overflow check.
  await push({
    revision: 'ffff00001111',
    scene: { ...baseScene, world_profile: 'studio', object_speed_windows: { 'carro-azul': [{ start: 0, end: 1.5, rate: 0 }] } },
    object_speed_editable_ids: ['carro-azul', 'pedestre'],
  });
  await el('revision').and(frame.locator('[title="ffff00001111"]')).waitFor();
  await page.setViewportSize({ width: 430, height: 1000 });
  await toggle.click();
  const size = await el('director-shell').evaluate((node) => ({ viewport: node.clientWidth, content: node.scrollWidth }));
  assert.ok(size.content <= size.viewport, JSON.stringify(size));
  assert.deepEqual(errors, []);
});
