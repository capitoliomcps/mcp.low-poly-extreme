// Camera markers in a real browser with the real engine: every anchor of a camera route is a numbered, directed
// marker; its inspector edits local look and height Y with live preview, one undo step per release, and the
// selection alone never touches the published route. Skipped when no Chromium is available.
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));

async function browser() {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return null; }
  const args = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'];
  const candidates = [process.env.LOW_POLY_CHROMIUM_PATH, 'playwright',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate !== 'playwright') { try { await access(candidate); } catch { continue; } }
    try { return await chromium.launch({ headless: true, args, ...(candidate === 'playwright' ? {} : { executablePath: candidate }) }); } catch { /* next */ }
  }
  return null;
}

// A published drone shot: high approach looking down, under the lintel, level inside, out with a turn.
const ROUTE = { interpolation: 'linear', aim: 'path', keyframes: [
  { frame: 1, position: [-14, 0], look_pitch: -38, height_offset: 4 },
  { frame: 50, position: [0, 0], look_pitch: -6, height_offset: -4.7 },
  { frame: 68, position: [5, 1], height_offset: -4.4 },
  { frame: 97, position: [10, 6], look_yaw: 35, look_pitch: 12, height_offset: -3.2 },
] };
const SPEC = {
  name: 'rasante', preset: 'studio', lighting: 'clay', width: 640, height: 360, animation: { frames: 97, fps: 24 },
  camera: { location: [-14, 0, 6], target: [0, 0, 6], lens: 27 },
  objects: [{ id: 'casa', kind: 'house', location: [2, 0, 0] }], ground_paths: { camera: ROUTE },
};

test('camera markers: labels, inspector, live Y and look, undo per release, untouched selection, keep mode', async (t) => {
  const chrome = await browser();
  if (!chrome) { t.skip('Chromium indisponível'); return; }
  t.after(() => chrome.close());
  const bundle = await build({
    stdin: {
      contents: `import { attachPathEditor } from './web/path-editor.js'; import { createScene } from './web/scene.js';
        import { sampleGroundPath } from './web/ground-path.js';
        Object.assign(window, { attachPathEditor, createScene, sampleGroundPath });`,
      resolveDir: root,
    },
    bundle: true, write: false, format: 'iife', loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  const css = await readFile(new URL('../web/director-app.css', import.meta.url), 'utf8');
  const html = (await readFile(new URL('../web/director-app.html', import.meta.url), 'utf8')).replace(/<script\b[\s\S]*?<\/script>/g, '');
  const page = await chrome.newPage({ viewport: { width: 1180, height: 1500 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent(html);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate((spec) => {
    window.log = { previews: [], applies: [] };
    window.scene = spec; window.revision = 'aaaaaaaaaaaa'; window.frame = 1;
    const stage = document.getElementById('stage');
    const canvas = document.createElement('canvas');
    stage.prepend(canvas);
    window.viewer = createScene(canvas, spec);
    window.editor = attachPathEditor({
      stage, getViewer: () => viewer, getScene: () => scene, getRevision: () => revision, getFrame: () => frame,
      onStart() {}, onExit() {},
      onPreview(update) { log.previews.push(JSON.parse(JSON.stringify(update))); viewer.setGroundPath(update.key, update.clear ? null : update.path ?? scene.ground_paths?.[update.key] ?? null); },
      async onApply(target, points, curve, base, rehearsed) { log.applies.push(JSON.parse(JSON.stringify({ target, points, curve, base, rehearsed }))); },
    });
  }, SPEC);
  const state = () => page.evaluate(() => editor.state);
  await page.click('#path-toggle');
  await page.selectOption('#path-target', 'camera');
  await page.evaluate(() => document.getElementById('path-canvas').scrollIntoView({ block: 'center' }));
  await page.click('#path-center');

  // Every anchor is a numbered marker with its local pitch and height.
  let s = await state();
  assert.deepEqual(s.markers, ['C1 ↓38° · Y+4 m', 'C2 ↓6° · Y−4,7 m', 'C3 —0° · Y−4,4 m', 'C4 ↑12° · Y−3,2 m']);

  // Selecting C2 on the published route: the inspector opens, nothing becomes a draft step, the preview is the
  // published route itself (no re-timing) and there is nothing to apply.
  const pixelOf = (p) => page.evaluate((p) => {
    const st = editor.state, c = document.getElementById('path-canvas').getBoundingClientRect(), metres = st.frame.height / c.height;
    return [c.left + c.width / 2 + (p[0] - st.frame.x) / metres, c.top + c.height / 2 - (p[1] - st.frame.y) / metres];
  }, p);
  await page.mouse.click(...await pixelOf([0, 0]));
  s = await state();
  assert.equal(s.selected, 1);
  assert.equal(s.undo, 0, 'selecting a marker is not an edit');
  assert.equal(await page.isDisabled('#path-apply'), true, 'an untouched route has nothing to apply');
  assert.deepEqual(s.preview, ROUTE, 'the preview is the published route, frames included');
  assert.deepEqual(await page.evaluate(() => log.previews.at(-1)), { key: 'camera', path: null, clear: false });
  assert.equal(await page.isVisible('#path-point-look'), true);
  assert.equal(await page.textContent('#path-point-look-title'), 'Ponto de câmera C2');
  assert.equal(await page.inputValue('#path-point-height-number'), '-4.7');
  assert.equal(await page.inputValue('#path-point-pitch'), '-6');
  await page.screenshot({ path: process.env.LOW_POLY_SHOTS ? process.env.LOW_POLY_SHOTS + '/marcadores-desktop.png' : '/dev/null' }).catch(() => {});

  // Dragging the Y slider previews live; the release is a single undo step.
  const previews = await page.evaluate(() => log.previews.length);
  await page.evaluate(() => {
    const input = document.getElementById('path-point-height');
    for (const value of ['-4', '-3', '-2.5']) { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); }
  });
  s = await state();
  assert.equal(s.undo, 0, 'no step while dragging');
  assert.ok(await page.evaluate(() => log.previews.length) >= previews + 3, 'each drag update reached the preview');
  assert.equal(s.preview.keyframes[1].height_offset, -2.5);
  await page.evaluate(() => document.getElementById('path-point-height').dispatchEvent(new Event('change', { bubbles: true })));
  s = await state();
  assert.equal(s.undo, 1, 'the release is one step');
  assert.equal(s.draft[1].heightOffset, -2.5);
  assert.equal(s.markers[1], 'C2 ↓6° · Y−2,5 m');
  assert.equal(await page.isDisabled('#path-apply'), false);
  // The 3D view plays the draft: on marker C2 the camera is at the authored 6 m plus the cue.
  const atMarker = await page.evaluate(() => {
    const path = editor.state.preview, frame = path.keyframes[1].frame;
    viewer.pose(frame); return [viewer.camera.position.y, sampleGroundPath(path, frame).heightOffset];
  });
  assert.ok(Math.abs(atMarker[0] - 3.5) < 1e-9 && atMarker[1] === -2.5, `camera at C2 is ${atMarker}`);

  // Undo returns to the untouched published route; redo brings the edit back.
  await page.locator('#path-canvas').focus();
  await page.keyboard.press('Control+z');
  s = await state();
  assert.equal(s.draft[1].heightOffset, -4.7);
  assert.deepEqual(s.preview, ROUTE, 'back to the exact published route');
  assert.equal(await page.isDisabled('#path-apply'), true);
  await page.keyboard.press('Control+Shift+z');
  assert.equal((await state()).draft[1].heightOffset, -2.5);

  // Nivelar zeroes only the look; Zerar Y only the height. Each is one step.
  await page.click('#path-point-level');
  s = await state();
  assert.deepEqual([s.draft[1].lookYaw, s.draft[1].lookPitch, s.draft[1].heightOffset], [0, 0, -2.5], 'Nivelar keeps the height');
  assert.equal(s.undo, 2);
  await page.click('#path-point-ground');
  s = await state();
  assert.deepEqual([s.draft[1].lookPitch, s.draft[1].heightOffset], [0, 0]);
  assert.equal(s.undo, 3);
  await page.fill('#path-point-height-number', '-1.25');
  await page.press('#path-point-height-number', 'Enter');
  await page.locator('#path-point-height-number').dispatchEvent('change');
  s = await state();
  assert.equal(s.draft[1].heightOffset, -1.25);
  assert.equal(s.undo, 4, 'the number field commits once');
  // Ctrl+Z inside the number field belongs to the field.
  await page.focus('#path-point-height-number');
  await page.keyboard.press('Control+z');
  assert.equal((await state()).undo, 4);
  assert.equal((await state()).draft[1].heightOffset, -1.25, 'the editor history was not touched');
  // The field's own undo changed its text; typing the value again and leaving it is not a new step.
  await page.fill('#path-point-height-number', '');
  await page.locator('#path-point-height-number').dispatchEvent('change');
  assert.equal(await page.inputValue('#path-point-height-number'), '-1.25', 'an emptied field shows the marker value again');
  assert.equal((await state()).undo, 4);

  // The look slider is live too, and a release is one step.
  await page.evaluate(() => {
    const input = document.getElementById('path-point-pitch');
    for (const value of ['-10', '-20']) { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); }
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  s = await state();
  assert.equal(s.draft[1].lookPitch, -20);
  assert.equal(s.undo, 5);

  // Keeping the direction: Y still applies (it is position), the local look is kept aside and not played.
  await page.click('#path-aim-keep');
  s = await state();
  assert.equal(await page.isVisible('#path-point-look'), true, 'the inspector stays for the height');
  assert.equal(await page.isDisabled('#path-point-pitch'), true);
  assert.equal(await page.isDisabled('#path-point-yaw'), true);
  assert.equal(await page.isDisabled('#path-point-height'), false);
  assert.match(await page.textContent('#path-point-look-note'), /Olhar para o trajeto/);
  assert.deepEqual(s.preview.keyframes.map((k) => [k.height_offset, k.look_pitch, k.look_yaw]),
    [[4, undefined, undefined], [-1.25, undefined, undefined], [-4.4, undefined, undefined], [-3.2, undefined, undefined]]);
  assert.deepEqual(s.markers, ['C1 · Y+4 m', 'C2 · Y−1,3 m', 'C3 · Y−4,4 m', 'C4 · Y−3,2 m']);

  // Aplicar sends one cue per point, in order, exactly as previewed (no look while keeping the direction).
  await page.click('#path-apply');
  const applied = await page.evaluate(() => log.applies.at(-1));
  assert.equal(applied.curve.aim, 'keep');
  assert.deepEqual(applied.curve.looks.map((c) => [c.look_yaw, c.look_pitch, c.height_offset]),
    [[0, 0, 4], [0, 0, -1.25], [0, 0, -4.4], [0, 0, -3.2]]);
  assert.equal(applied.points.length, 4);
  assert.deepEqual(applied.rehearsed.keyframes.map((k) => k.height_offset), [4, -1.25, -4.4, -3.2]);
  assert.equal(applied.base, 'aaaaaaaaaaaa');
  assert.deepEqual(errors, []);
});
