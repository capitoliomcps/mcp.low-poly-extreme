import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { describeTransportClock, roundSourceFrame } from '../web/transport-clock.js';
import { sourceFrameAt } from '../web/motion-offsets.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const PUBLISHED = '123456789abc';

test('describeTransportClock matches engine sourceFrameAt oracle and freeze boundaries across fps', () => {
  const anim = {
    frames: 97,
    fps: 24,
    speed_windows: [
      { start: 0.5, end: 1.0, rate: 0.5 },
      { start: 1.5, end: 2.5, rate: 0 },
      { start: 3.0, end: 3.5, rate: 2 },
    ],
  };

  const oracle = [
    [1, 1, false, 'normal', 1],
    [13, 13, false, 'normal', 1],
    [14, 13.5, false, 'slow', 0.5],
    [25, 19, false, 'slow', 0.5],
    [26, 20, false, 'normal', 1],
    [37, 31, false, 'normal', 1],
    [37.5, 31, true, 'frozen', 0],
    [38, 31, true, 'frozen', 0],
    [50.5, 31, true, 'frozen', 0],
    [61, 31, true, 'frozen', 0],
    [61.5, 31.5, false, 'normal', 1],
    [62, 32, false, 'normal', 1],
    [73, 43, false, 'normal', 1],
    [74, 45, false, 'fast', 2],
    [85, 67, false, 'fast', 2],
    [86, 68, false, 'normal', 1],
    [97, 79, false, 'normal', 1],
  ];

  for (const [frame, expectedSource, expectedFrozen, expectedKind, expectedRate] of oracle) {
    const got = describeTransportClock(frame, anim);
    assert.equal(got.sourceFrame, expectedSource, `frame ${frame} source`);
    assert.equal(got.worldFrozen, expectedFrozen, `frame ${frame} frozen`);
    assert.equal(got.rateKind, expectedKind, `frame ${frame} kind`);
    assert.equal(got.rate, expectedRate, `frame ${frame} rate`);
  }

  // Every frame inside 1.5 < t <= 2.5 shares the exact canonical source frame 31, even if raw floats drift ~1e-15.
  for (let frame = 38; frame <= 61; frame++) {
    const clock = describeTransportClock(frame, anim);
    assert.equal(clock.worldFrozen, true, `frame ${frame} frozen`);
    assert.equal(clock.sourceFrame, 31, `frame ${frame} canonical source`);
  }

  // Freeze starting at t = 0 covers frame 1 through end.
  const freezeAtStart = { frames: 48, fps: 24, speed_windows: [{ start: 0, end: 0.5, rate: 0 }] };
  assert.equal(describeTransportClock(1, freezeAtStart).worldFrozen, true);
  assert.equal(describeTransportClock(13, freezeAtStart).worldFrozen, true);
  assert.equal(describeTransportClock(13, freezeAtStart).sourceFrame, 1);
  assert.equal(describeTransportClock(14, freezeAtStart).worldFrozen, false);
  assert.equal(describeTransportClock(14, freezeAtStart).sourceFrame, 2);

  // Random sweep across fps 24/25/30/60: canonical rounding keeps freeze frames monotonic and constant inside 0x.
  for (const fps of [24, 25, 30, 60]) {
    const frames = fps * 4;
    const windows = [{ start: 1.0, end: 2.0, rate: 0 }];
    let prev = 0;
    for (let f = 1; f <= frames; f++) {
      const clock = describeTransportClock(f, { frames, fps, speed_windows: windows });
      assert.equal(clock.sourceFrame, roundSourceFrame(sourceFrameAt(f, fps, windows)));
      assert.ok(clock.sourceFrame >= prev, `monotonic at fps ${fps} frame ${f}`);
      if (f > fps + 1 && f <= 2 * fps + 1) {
        assert.equal(clock.worldFrozen, true);
        assert.equal(clock.sourceFrame, 1 + fps);
      }
      prev = clock.sourceFrame;
    }
  }
});

test('monitor transport UI: Tela/Fonte clock, Monitor Pause vs World Freeze 0x, reverse preview, drafts, and 430px layout', async t => {
  let browser;
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      browser = await chromium.launch({ executablePath, headless: true });
      break;
    } catch { /* try next */ }
  }
  if (!browser) { t.skip('Chromium indisponível'); return; }
  t.after(() => browser.close());

  const speedWindows = [
    { start: 0.5, end: 1.0, rate: 0.5 },
    { start: 1.5, end: 2.5, rate: 0 },
    { start: 3.0, end: 3.5, rate: 2 },
  ];
  const baseScene = {
    name: 'tempo-continuidade',
    preset: 'studio',
    width: 640,
    height: 360,
    animation: { frames: 97, fps: 24, speed_windows: speedWindows },
    camera: { location: [0, -14, 9], target: [0, 0, 0], lens: 35 },
    objects: [
      { id: 'cubo', kind: 'cube', location: [3, 0, 0] },
      { id: 'carro', kind: 'car', location: [-6, 0, 0], keyframes: [{ frame: 97, location: [6, 0, 0] }] },
    ],
    pose_events: { cubo: [{ at: 8, location: [2, 0, 0], rotation_z: 0 }] },
  };
  const draftWindows = [{ start: 0.5, end: 1.5, rate: 0 }];
  const state = {
    project: 'test',
    scene_id: 'tempo',
    revision: PUBLISHED,
    scene: baseScene,
    vehicle_response_available: true,
    world_rules: {
      profile: 'studio',
      configured: false,
      overrides: {},
      rules: {
        vehicle_impact_response: {
          effective: false,
          source: 'profile',
          profile_default: false,
          eligible: true,
          reason: null,
          applies: false,
        },
      },
    },
    prop_editable_ids: ['cubo'],
    motion_editable_ids: ['carro', 'cubo'],
    pose_editable_ids: ['cubo'],
    references: [],
    project_location: { configured: true, has_content: true, display_folder: '/tmp/test' },
  };

  const host = `export class App {
    constructor() {
      window.mockApp = this;
      window.mockCalls = [];
      window.mockState = ${JSON.stringify(state)};
    }
    connect() { setTimeout(() => this.ontoolresult({ structuredContent: mockState }), 20); return Promise.resolve(); }
    getHostCapabilities() { return {}; }
    updateModelContext() { return Promise.resolve({}); }
    async callServerTool({ name, arguments: args }) {
      if (name !== 'get_low_poly_director_state') mockCalls.push({ name, args });
      if (name === 'rehearse_low_poly_world_profile') {
        const draftScene = structuredClone(mockState.scene);
        draftScene.world_profile = args.profile ?? 'realistic';
        draftScene.vehicle_impact_response = true;
        draftScene.animation.speed_windows = ${JSON.stringify(draftWindows)};
        draftScene.impact_poses = { schema: 1, engine: 'mock', hz: 240, tracks: {}, vehicle_tracks: {} };
        return {
          structuredContent: {
            scene: draftScene,
            contacts: { contacts: [] },
            world_rules: {
              profile: draftScene.world_profile,
              configured: true,
              overrides: {},
              rules: {
                vehicle_impact_response: {
                  effective: true, source: 'profile', profile_default: true, eligible: true, reason: null, applies: true,
                },
              },
            },
            rule_changes: { vehicle_impact_response: [false, true] },
          },
        };
      }
      if (name === 'rehearse_low_poly_pose_event') {
        return {
          structuredContent: {
            at: args.frame,
            contacts: { contacts: [] },
            impact_poses: null,
          },
        };
      }
      if (name === 'apply_low_poly_editorial_reverse') {
        mockState.revision = args.interval ? 'fedcba987654' : 'aabbccddeeff';
        mockState.scene.animation.editorial_reverse = args.interval;
        return { structuredContent: structuredClone(mockState) };
      }
      if (name === 'export_low_poly_scene') {
        return {
          structuredContent: {
            artifacts: { video: { path: '/tmp/test.mp4' }, prompt: { path: '/tmp/prompt.txt' } },
            contacts: { ok: true, summary: [] },
          },
        };
      }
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
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><iframe id="app"></iframe>');
  const html = template
    .replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  await page.locator('#app').evaluate((node, content) => { node.srcdoc = content; }, html);

  const frame = page.frameLocator('#app');
  const el = id => frame.locator('#' + id);
  const calls = () => frame.locator('body').evaluate(() => mockCalls);

  async function scrubTo(value) {
    if (await el('play').getAttribute('data-playing') === 'true') await el('play').click();
    await el('scrubber').evaluate((slider, val) => {
      slider.value = val;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }, String(value));
  }

  async function canvasDataUrl() {
    return frame.locator('#stage > canvas:not(#path-canvas)').evaluate(node => node.toDataURL());
  }

  await el('revision').and(frame.locator(`[title="${PUBLISHED}"]`)).waitFor();

  // 1. Pausa do monitor vs Parada do mundo (0x) + leitura simultânea Tela/Fonte
  assert.equal(await el('monitor-state').textContent(), 'Pausa do monitor');
  assert.equal(await el('monitor-state').getAttribute('data-state'), 'paused');
  assert.equal(await el('world-clock-state').textContent(), 'Mundo em 1× · no vídeo');
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'normal');
  assert.equal(await el('screen-frame').getAttribute('data-screen-frame'), '1');
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '1');

  // Slow window at frame 14 -> source 13.5
  await scrubTo(14);
  assert.equal(await el('screen-frame').getAttribute('data-screen-frame'), '14');
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '13.5');
  assert.match(await el('screen-frame').textContent(), /q14 \/ 97/);
  assert.match(await el('source-frame').textContent(), /q13,5/);
  assert.match(await el('world-clock-state').textContent(), /Câmera lenta · 0,5× no vídeo/);
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'slow');

  // Frame 37 (start boundary t = 1.5): still advances to source 31, not frozen yet.
  await scrubTo(37);
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '31');
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'normal');

  // Frames 38 and 61 (inside 0x window): monitor is paused AND world is frozen at source 31, identical canvas.
  await scrubTo(38);
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '31');
  assert.equal(await el('monitor-state').textContent(), 'Pausa do monitor');
  assert.equal(await el('world-clock-state').textContent(), 'Parada do mundo · 0× no vídeo');
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'frozen');
  const freezePixelsStart = await canvasDataUrl();

  await scrubTo(61);
  assert.equal(await el('screen-frame').getAttribute('data-screen-frame'), '61');
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '31');
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'frozen');
  assert.equal(await canvasDataUrl(), freezePixelsStart, '0x window keeps identical rendered frame from q38 to q61');

  // Frame 62 resumes normal speed -> source 32.
  await scrubTo(62);
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '32');
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'normal');
  assert.notEqual(await canvasDataUrl(), freezePixelsStart);

  // Frame 80 (fast 2x window) & Frame 97 (last frame -> source 79).
  await scrubTo(80);
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'fast');
  assert.match(await el('world-clock-state').textContent(), /Acelerado · 2× no vídeo/);
  await scrubTo(97);
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '79');

  // 2. Reverso de reprodução: toggle keeps pause when paused, plays backwards without MCP calls, respects step/scrub.
  await scrubTo(45);
  assert.equal(await el('play-reverse').getAttribute('aria-pressed'), 'false');
  assert.equal(await el('reverse-badge').isHidden(), true);

  await el('play-reverse').click();
  assert.equal(await el('play-reverse').getAttribute('aria-pressed'), 'true');
  assert.equal(await el('reverse-badge').isHidden(), false);
  assert.match(await el('reverse-badge').textContent(), /Reverso · só prévia/);
  // Must stay paused on frame 45 and still distinguish Monitor Pause vs World Freeze 0x.
  assert.equal(await el('play').getAttribute('data-playing'), 'false');
  assert.equal(await el('monitor-state').textContent(), 'Pausa do monitor');
  assert.equal(await el('world-clock-state').textContent(), 'Parada do mundo · 0× no vídeo');
  assert.equal(await el('screen-frame').getAttribute('data-screen-frame'), '45');
  assert.deepEqual(await calls(), [], 'toggling reverse never persists or re-simulates');

  // Play backwards from frame 97 -> moves down across frames without MCP calls.
  await scrubTo(97);
  await el('play').click();
  assert.equal(await el('play').getAttribute('data-playing'), 'true');
  assert.equal(await el('monitor-state').textContent(), 'Reproduzindo em reverso');
  assert.equal(await el('monitor-state').getAttribute('data-state'), 'playing-reverse');
  await page.waitForTimeout(180);
  const movedBack = Number(await el('screen-frame').getAttribute('data-screen-frame'));
  assert.ok(movedBack < 97, `reverse playback decreased frame from 97 to ${movedBack}`);

  // Pause (if still playing) and verify step-back / step-next / scrub keep working and keep reverse mode ready.
  if (await el('play').getAttribute('data-playing') === 'true') await el('play').click();
  assert.equal(await el('play').getAttribute('data-playing'), 'false');
  assert.equal(await el('monitor-state').textContent(), 'Pausa do monitor');
  await scrubTo(50);
  await el('step-back').click();
  assert.equal(Number(await el('scrubber').inputValue()), 49);
  await el('step-next').click();
  assert.equal(Number(await el('scrubber').inputValue()), 50);
  assert.equal(await el('play-reverse').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await calls(), [], 'reverse playback, pause, scrub, and step never call MCP');

  // Starting reverse play from frame 1 wraps to last frame (97) and plays backwards.
  await scrubTo(1);
  await el('play').click();
  await page.waitForTimeout(180);
  const fromEnd = Number(await el('screen-frame').getAttribute('data-screen-frame'));
  assert.ok(fromEnd > 1 && fromEnd < 97, `reverse play from frame 1 started from 97 and moved to ${fromEnd}`);
  await el('play').click();

  // Export sends no reverse field.
  await el('export-mp4').click();
  await el('export-status').filter({ hasText: 'MP4 e prompt.txt prontos' }).waitFor();
  assert.deepEqual((await calls()).at(-1), {
    name: 'export_low_poly_scene',
    args: { project: 'test', scene_id: 'tempo', revision: PUBLISHED, video: true },
  });

  // 3. Draft via swapViewer (worldProfile): readout follows the active draft's speed_windows, not stale sceneSpec.
  await el('world-profile-toggle').click();
  await el('world-profile-select').selectOption('realistic');
  await el('world-profile-rehearse').click();
  await el('world-profile-status').filter({ hasText: 'No ensaio,' }).waitFor();
  await scrubTo(20); // t = 19/24 = 0.7916s -> frozen in draftWindows [0.5, 1.5], whereas published had 0.5x!
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'frozen');
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '13');
  // Play reverse on draft works without calling any tool.
  const callsBeforeDraftPlay = (await calls()).length;
  await el('play').click();
  await page.waitForTimeout(160);
  await el('play').click();
  assert.equal((await calls()).length, callsBeforeDraftPlay, 'reverse preview over draft never re-simulates');
  await el('world-profile-cancel').click();
  // After cancel, published clock returns at frame 20 (0.5x slow window -> source 16.5).
  await scrubTo(20);
  assert.equal(await el('world-clock-state').getAttribute('data-rate-kind'), 'slow');
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '16.5');

  // 4. Draft via propEditor (estado mode) with reverse active: works and does not re-simulate.
  await scrubTo(30);
  await el('prop-toggle').click();
  await el('prop-object').selectOption('cubo');
  await el('prop-height').fill('1.5');
  await el('prop-rehearse').click();
  await el('prop-apply').waitFor({ state: 'visible' });
  await page.waitForTimeout(150);
  if (await el('play').getAttribute('data-playing') === 'true') await el('play').click();
  await el('prop-cancel').click();
  await el('prop-toggle').click();

  // The authored clock freezes/slows before the editorial permutation is applied.
  await scrubTo(25);
  const original25 = await canvasDataUrl();
  await el('editorial-controls').locator('summary').click();
  await el('editorial-start').fill('14');
  await el('editorial-end').fill('25');
  await el('editorial-save').click();
  await el('editorial-status').filter({ hasText: 'Reverso aplicado ao MP4' }).waitFor();
  assert.deepEqual((await calls()).at(-1), {
    name: 'apply_low_poly_editorial_reverse',
    args: { project: 'test', scene_id: 'tempo', base_revision: PUBLISHED, interval: { start_frame: 14, end_frame: 25 } },
  });
  assert.equal(await el('screen-frame').getAttribute('data-screen-frame'), '14');
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '19');
  assert.equal(await canvasDataUrl(), original25);
  await el('editorial-preview').click();
  assert.equal(await el('source-frame').getAttribute('data-source-frame'), '13.5');
  await el('editorial-clear').click();
  await el('editorial-status').filter({ hasText: 'Ordem original restaurada' }).waitFor();
  assert.equal(await el('editorial-preview').isDisabled(), true);

  // Mobile responsive layout at 430px and 360px: no horizontal overflow.
  for (const width of [430, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await scrubTo(45);
    const size = await el('director-shell').evaluate(node => ({ viewport: node.clientWidth, content: node.scrollWidth }));
    assert.ok(size.content <= size.viewport, `overflow at ${width}px: ${JSON.stringify(size)}`);
  }

  assert.deepEqual(errors, []);
});
