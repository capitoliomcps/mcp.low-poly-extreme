// Path editor in a real browser with the real engine: undo per gesture, the rehearsed preview, no publication before
// Aplicar, camera look, a stale draft and Cancel restoring the published route. Skipped when no Chromium is available.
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

const SPEC = {
  name: 'teste', preset: 'studio', lighting: 'clay', width: 640, height: 360, animation: { frames: 49, fps: 24 },
  camera: { location: [-8, -9, 4], target: [4, 2, 0.8], lens: 30 },
  cameras: [{ id: 'drone', name: 'Drone', location: [5, -4, 14], target: [5, 4, 0], lens: 24 }],
  objects: [{ id: 'carro', kind: 'car', location: [0, 0, 0], keyframes: [{ frame: 49, location: [10, 0, 0] }] },
    { id: 'poste', kind: 'pillar', location: [6, 5, 0] }],
};

test('path editor: gestures, undo, preview, look, stale draft and cancel', async (t) => {
  const chrome = await browser();
  if (!chrome) { t.skip('Chromium indisponível'); return; }
  t.after(() => chrome.close());
  const bundle = await build({
    stdin: {
      contents: `import { attachPathEditor } from './web/path-editor.js'; import { attachPathLibrary } from './web/path-library.js'; import { createScene } from './web/scene.js';
        import { bakeGroundPath, sampleGroundPath } from './web/ground-path.js';
        import { projectRoutePoint } from './web/scene-route-overlay.js';
        Object.assign(window, { attachPathEditor, attachPathLibrary, createScene, bakeGroundPath, sampleGroundPath, projectRoutePoint });`,
      resolveDir: root,
    },
    bundle: true, write: false, format: 'iife', loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  const html = (await readFile(new URL('../web/director-app.html', import.meta.url), 'utf8')).replace(/<script\b[\s\S]*?<\/script>/g, '');
  const page = await chrome.newPage({ viewport: { width: 1000, height: 1600 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setContent(html);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate((spec) => {
    window.log = { previews: [], applies: [], views: [], redirects: [], exits: 0 };
    window.scene = spec;
    window.revision = 'aaaaaaaaaaaa';
    const stage = document.getElementById('stage');
    const canvas = document.createElement('canvas');
    stage.prepend(canvas);
    window.viewer = createScene(canvas, spec);
    window.editor = attachPathEditor({
      stage, getViewer: () => viewer, getScene: () => scene, getRevision: () => revision, getFrame: () => window.frame ?? 1,
      onStart() {}, onExit() { log.exits++; },
      onPreview(update) { if (window.rejectPreview) return false; log.previews.push(JSON.parse(JSON.stringify(update))); viewer.setGroundPath(update.key, update.clear ? null : update.path ?? scene.ground_paths?.[update.key] ?? null); },
      onView(mode, key) { log.views.push([mode, key]); if (mode === 'scene') viewer.draw(window.frame ?? 1); },
      async onApply(target, points, curve, base, rehearsed) { log.applies.push({ target, points, curve, base, rehearsed }); },
      onRehearseRedirect(target, frame, points, base) {
        return new Promise((resolve, reject) => log.redirects.push({ target, frame, points, base, resolve, reject }));
      },
      onShowRedirect(result) { log.redirectPreview = result; },
    });
  }, SPEC);
  const state = () => page.evaluate(() => editor.state);
  await page.click('#path-toggle');
  assert.equal(await page.locator('#path-target').inputValue(), 'object:carro');
  assert.equal(await page.locator('#path-target optgroup[label="Objetos"] option:checked').textContent(), 'carro');
  await page.evaluate(() => document.getElementById('path-canvas').scrollIntoView({ block: 'center' }));
  await page.click('#path-view-thread');
  assert.equal((await state()).view, 'thread');
  assert.equal(await page.isVisible('#path-thread-legend'), true);
  const [first, moved] = await page.evaluate(() => {
    const box = document.getElementById('path-canvas').getBoundingClientRect();
    return [[0, 0], [0, 1]].map(point => {
      const pixel = projectRoutePoint(viewer.camera, point, box.width, box.height);
      return [box.left + pixel[0], box.top + pixel[1]];
    });
  });
  await page.mouse.move(...first);
  await page.mouse.down();
  await page.mouse.move(...moved, { steps: 4 });
  await page.mouse.up();
  const thread = await state();
  assert.equal(thread.view, 'thread');
  assert.ok(Math.abs(thread.draft[0].p[1] - 1) < .05, JSON.stringify(thread.draft));
  assert.equal(thread.preview.keyframes.at(-1).position[0], 10, 'the rest of the route remains visible');
  assert.equal(await page.evaluate(() => log.applies.length), 0);
  await page.click('#path-undo');
  assert.equal((await state()).draft.length, 0);
  await page.click('#path-view-plan');
  let box = await page.locator('#path-canvas').boundingBox();
  const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];

  // Loading A, loading B and undoing must restore A's identity and authored times; selecting A is not an edit.
  const entry = (id, frames, middle) => ({ id, name: id, target: 'object:carro', library_version: 2,
    path: { interpolation: 'bezier', keyframes: [
      { frame: frames[0], position: [-4, 0], handle_out: [-3, 2], node_mode: 'smooth' },
      { frame: frames[1], position: [0, middle], handle_in: [-1, middle - 2], handle_out: [1, middle + 2], node_mode: 'corner' },
      { frame: frames[2], position: [4, 0], handle_in: [3, -2], node_mode: 'smooth' },
    ] } });
  await page.evaluate(({ a, b }) => { editor.loadEntry(a); editor.loadEntry(b); },
    { a: entry('entry-a', [10, 25, 50], 0), b: entry('entry-b', [5, 30, 70], 1) });
  await page.click('#path-undo');
  let loaded = await state();
  assert.equal(await page.evaluate(() => editor.loadedId), 'entry-a');
  assert.equal(await page.evaluate(() => editor.pristine), true);
  assert.deepEqual(loaded.preview.keyframes.map((key) => key.frame), [10, 25, 50]);
  const middleAnchor = await page.evaluate(() => {
    const st = editor.state, c = document.getElementById('path-canvas').getBoundingClientRect(), p = st.draft[1].p;
    const metres = st.frame.height / c.height;
    return [c.left + c.width / 2 + (p[0] - st.frame.x) / metres, c.top + c.height / 2 - (p[1] - st.frame.y) / metres];
  });
  await page.mouse.click(...middleAnchor);
  loaded = await state();
  assert.equal(await page.evaluate(() => editor.pristine), true, 'selecting an anchor is not an edit');
  assert.deepEqual(loaded.preview.keyframes.map((key) => key.frame), [10, 25, 50]);
  await page.click('#path-toggle');
  await page.click('#path-toggle');
  await page.selectOption('#path-target', 'object:carro');
  box = await page.locator('#path-canvas').boundingBox();

  // One stroke = one undo step, however many pointer moves it has.
  await page.mouse.move(...at(.2, .7));
  await page.mouse.down();
  for (let k = 1; k <= 30; k++) await page.mouse.move(...at(.2 + .3 * k / 30, .7));
  for (let k = 1; k <= 30; k++) await page.mouse.move(...at(.5, .7 - .4 * k / 30));
  await page.mouse.up();
  let s = await state();
  assert.ok(s.draft.length >= 2);
  assert.equal(s.undo, 1);
  assert.equal(s.shape, 'linear');

  await page.click('#path-shape-bezier');
  s = await state();
  assert.equal(s.shape, 'bezier');
  assert.equal(s.undo, 2);
  assert.ok(s.draft.slice(1, -1).every((node) => node.in && node.out), 'interior points have both handles');

  // Drag the middle anchor: its handles go with it; the whole drag is one step.
  const undoneBefore = s;
  // The stroke's corner is the anchor nearest to (.5, .7) in screen terms.
  await page.mouse.move(...at(.5, .7));
  await page.mouse.down();
  for (let k = 1; k <= 20; k++) await page.mouse.move(...at(.5 + .05 * k / 20, .7 - .03 * k / 20));
  await page.mouse.up();
  s = await state();
  assert.equal(s.undo, 3, 'a drag is a single undo step');
  assert.ok(s.selected >= 0, 'a point was grabbed');
  const grabbed = s.draft[s.selected];
  const original = undoneBefore.draft[s.selected];
  const shift = [grabbed.p[0] - original.p[0], grabbed.p[1] - original.p[1]];
  assert.ok(Math.hypot(...shift) > 0, 'the point moved');
  for (const side of ['in', 'out']) {
    assert.ok(Math.abs(grabbed[side][0] - original[side][0] - shift[0]) < 1e-9 && Math.abs(grabbed[side][1] - original[side][1] - shift[1]) < 1e-9,
      'its handle moved with it');
  }

  // Undo by keyboard restores the exact state before the drag; the shortcut is ignored while typing.
  await page.focus('#path-library-name');
  await page.keyboard.press('Control+z');
  assert.equal((await state()).undo, 3, 'typing in a text field keeps the shortcut for the field');
  await page.locator('#path-canvas').focus();
  await page.keyboard.press('Control+z');
  const undone = await state();
  assert.equal(undone.undo, 2);
  assert.equal(undone.redo, 1);
  await page.keyboard.press('Control+Shift+z');
  assert.equal((await state()).undo, 3);

  // Navigation is not editing: zoom, the hand and Centralizar move only the working view.
  const beforeNavigation = await state();
  const previewsBefore = await page.evaluate(() => log.previews.length);
  await page.mouse.move(...at(.5, .5));
  await page.mouse.wheel(0, -600);
  await page.waitForTimeout(50);
  const zoomed = await state();
  assert.ok(zoomed.frame.height < beforeNavigation.frame.height, 'the wheel zooms in');
  await page.click('#path-hand');
  assert.equal((await state()).hand, true);
  assert.equal(await page.getAttribute('#path-canvas', 'data-hand'), 'true', 'the hand shows a grab cursor');
  // Start the drag right on a handle of the grabbed point: with the hand it pans, the handle stays.
  const handleAt = await page.evaluate(() => {
    const st = editor.state, node = st.draft[st.selected];
    return node.out ?? node.in;
  });
  const handlePx = await page.evaluate(([x, y]) => {
    // Project the handle with the editor's own plan camera through a probe: the overlay draws handles at pixel(x, y).
    const c = document.getElementById('path-canvas'), r = c.getBoundingClientRect(), f = editor.state.frame;
    const metres = f.height / r.height;
    return [r.left + r.width / 2 + (x - f.x) / metres, r.top + r.height / 2 - (y - f.y) / metres];
  }, handleAt);
  await page.mouse.move(...handlePx);
  await page.mouse.down();
  assert.equal(await page.getAttribute('#path-canvas', 'data-panning'), 'true', 'dragging shows the grabbing cursor');
  for (let k = 1; k <= 10; k++) await page.mouse.move(handlePx[0] - 8 * k, handlePx[1] + 5 * k);
  await page.mouse.up();
  const panned = await state();
  assert.deepEqual(panned.draft, beforeNavigation.draft, 'the hand never moves points or handles');
  assert.equal(panned.undo, beforeNavigation.undo, 'panning is not an undo step');
  assert.ok(Math.hypot(panned.frame.x - zoomed.frame.x, panned.frame.y - zoomed.frame.y) > 1, 'the plan moved');
  assert.equal(await page.getAttribute('#path-canvas', 'data-panning'), 'false');
  await page.click('#path-center');
  const centred = await state();
  const curve = await page.evaluate(() => {
    const st = editor.state;
    const pts = st.draft.flatMap((n) => [n.p, n.in, n.out].filter(Boolean));
    const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
    return { xs: [Math.min(...xs), Math.max(...xs)], ys: [Math.min(...ys), Math.max(...ys)] };
  });
  const inside = (v, [lo, hi]) => v >= lo && v <= hi;
  assert.ok(inside(centred.frame.x, curve.xs) && inside(centred.frame.y, curve.ys), 'Centralizar frames the route');
  const half = centred.frame.height / 2;
  assert.ok(curve.ys[0] >= centred.frame.y - half && curve.ys[1] <= centred.frame.y + half, 'the whole route fits vertically');
  assert.deepEqual(centred.draft, beforeNavigation.draft);
  assert.equal(centred.undo, beforeNavigation.undo, 'framing is not an undo step');
  // Shortcuts: H toggles the hand, Space held is a temporary hand; neither acts while typing.
  await page.locator('#path-canvas').focus();
  await page.keyboard.press('h');
  assert.equal((await state()).hand, false, 'H returns to drawing');
  await page.focus('#path-library-name');
  await page.keyboard.press('h');
  assert.equal((await state()).hand, false, 'typing h in a field is just a letter');
  assert.equal(await page.inputValue('#path-library-name'), 'h');
  await page.fill('#path-library-name', '');
  await page.locator('#path-canvas').focus();
  await page.keyboard.down('Space');
  assert.equal(await page.getAttribute('#path-canvas', 'data-hand'), 'true');
  await page.keyboard.up('Space');
  assert.equal(await page.getAttribute('#path-canvas', 'data-hand'), 'false');
  const afterNavigation = await state();
  assert.deepEqual(afterNavigation.draft, beforeNavigation.draft, 'back to drawing with the same points and handles');
  assert.deepEqual(afterNavigation.preview, beforeNavigation.preview, 'and the same rehearsed preview');
  assert.equal(await page.evaluate(() => log.previews.length), previewsBefore, 'navigating never re-sent the preview');

  // The preview is the exact path the editor bakes, and Aplicar sends that rehearsed path: nothing before it.
  const lastPreview = await page.evaluate(() => log.previews.at(-1));
  assert.equal(lastPreview.key, 'carro');
  assert.equal(lastPreview.path.interpolation, 'bezier');
  const expected = await page.evaluate(() => {
    const st = editor.state;
    return bakeGroundPath(st.draft.map((n) => ({ position: n.p, handle_in: n.in, handle_out: n.out, node_mode: n.mode })),
      { interpolation: 'bezier', animation: scene.animation });
  });
  assert.deepEqual(lastPreview.path, expected);
  const carAt = await page.evaluate(() => { viewer.pose(25); const car = viewer.scene.getObjectByName('carro'); return [car.position.x, -car.position.z]; });
  const curveAt = await page.evaluate((path) => sampleGroundPath(path, 25).position, expected);
  assert.ok(Math.hypot(carAt[0] - curveAt[0], carAt[1] - curveAt[1]) < 1e-9, 'the 3D view plays the draft');
  assert.equal(await page.evaluate(() => log.applies.length), 0);

  // Scene view for rehearsal, then a camera target with "look along the route".
  await page.click('#path-view-scene');
  assert.deepEqual(await page.evaluate(() => log.views.at(-1)), ['scene', 'carro']);
  await page.click('#path-view-plan');
  await page.selectOption('#path-target', 'camera');
  assert.equal((await state()).undo, 0, 'a new target starts a new history');
  await page.mouse.move(...at(.15, .3));
  await page.mouse.down();
  for (let k = 1; k <= 20; k++) await page.mouse.move(...at(.15 + .5 * k / 20, .3 + .2 * Math.sin(k / 3)));
  await page.mouse.up();
  assert.equal((await state()).shape, 'bezier', 'the chosen shape carries over to the next target');
  await page.click('#path-shape-bezier');
  assert.equal((await state()).undo, 1, 'choosing the shape already in use is not a step');
  await page.click('#path-aim-path');
  await page.locator('#path-aim-yaw').fill('30');
  await page.locator('#path-aim-yaw').dispatchEvent('change');
  s = await state();
  assert.deepEqual(s.aim, { mode: 'path', yaw: 30, pitch: 0 });
  assert.equal(s.undo, 3, 'stroke, look and the slider release are three steps');
  const cameraPreview = await page.evaluate(() => log.previews.at(-1));
  assert.equal(cameraPreview.path.aim, 'path');
  assert.equal(cameraPreview.path.aim_yaw, 30);
  await page.locator('#path-canvas').focus();
  await page.keyboard.press('Control+z');
  assert.deepEqual((await state()).aim, { mode: 'path', yaw: 0, pitch: 0 }, 'undo returns the look before the slider');
  assert.equal(await page.evaluate(() => log.previews.at(-1).path.aim_yaw), undefined, 'and the preview follows the undo');
  await page.keyboard.press('Control+Shift+z');

  // Every camera anchor is a directed marker. Selecting one exposes its own look, previews it live, and undo keeps
  // the route while restoring only that marker's direction.
  const directedAnchor = await page.evaluate(() => {
    const st = editor.state, index = Math.min(1, st.draft.length - 1), p = st.draft[index].p;
    const c = document.getElementById('path-canvas').getBoundingClientRect(), metres = st.frame.height / c.height;
    return [c.left + c.width / 2 + (p[0] - st.frame.x) / metres, c.top + c.height / 2 - (p[1] - st.frame.y) / metres];
  });
  await page.mouse.click(...directedAnchor);
  s = await state();
  assert.ok(s.selected >= 0);
  assert.equal(await page.locator('#path-point-look').isVisible(), true);
  assert.equal(await page.textContent('#path-point-look-title'), `Ponto de câmera C${s.selected + 1}`);
  await page.locator('#path-point-pitch').fill('-45');
  await page.locator('#path-point-pitch').dispatchEvent('change');
  const pointIndex = (await state()).selected;
  assert.equal((await state()).draft[pointIndex].lookPitch, -45);
  assert.equal((await page.evaluate(() => log.previews.at(-1).path)).keyframes[pointIndex].look_pitch, -45);
  await page.locator('#path-canvas').focus();
  await page.keyboard.press('Control+z');
  assert.equal((await state()).draft[pointIndex].lookPitch, 0, 'undo restores only the point look');
  await page.keyboard.press('Control+Shift+z');
  assert.equal((await state()).draft[pointIndex].lookPitch, -45);

  // An external revision while a draft is open: the draft is kept for reference but cannot be applied.
  await page.evaluate(() => { window.scene = JSON.parse(JSON.stringify(scene)); window.revision = 'bbbbbbbbbbbb'; editor.refresh(); });
  s = await state();
  assert.equal(s.stale, true);
  assert.equal(await page.locator('#path-apply').isDisabled(), true);
  await page.click('#path-reset');
  s = await state();
  assert.equal(s.stale, false);
  assert.equal(s.origin, 'bbbbbbbbbbbb');
  await page.locator('#path-canvas').focus();
  await page.keyboard.press('Control+z');
  s = await state();
  assert.equal(s.stale, true, 'undo cannot disguise a draft from the old revision');
  assert.equal(await page.locator('#path-apply').isDisabled(), true);
  await page.keyboard.press('Control+Shift+z');
  s = await state();
  assert.equal(s.stale, false);
  assert.equal(s.origin, 'bbbbbbbbbbbb');

  // Draw again and apply: the call carries the origin revision and the rehearsed path.
  await page.mouse.move(...at(.2, .2));
  await page.mouse.down();
  for (let k = 1; k <= 10; k++) await page.mouse.move(...at(.2 + .4 * k / 10, .25));
  await page.mouse.up();
  const rehearsed = await page.evaluate(() => log.previews.at(-1).path);
  await page.click('#path-apply');
  const applied = await page.evaluate(() => log.applies.at(-1));
  assert.equal(applied.base, 'bbbbbbbbbbbb');
  assert.deepEqual(applied.rehearsed, rehearsed);
  assert.equal(applied.curve.aim, 'keep', 'Redesenhar returned to the saved look');

  // Cancel restores the published route on the engine (the onPreview contract), and no further apply happens.
  await page.click('#path-toggle');
  await page.selectOption('#path-target', 'object:carro');
  await page.mouse.move(...at(.3, .5));
  await page.mouse.down();
  for (let k = 1; k <= 10; k++) await page.mouse.move(...at(.3 + .3 * k / 10, .5 + .1 * k / 10));
  await page.mouse.up();
  const exits = await page.evaluate(() => log.exits);
  await page.click('#path-cancel');
  assert.equal(await page.evaluate(() => log.exits), exits + 1);
  assert.equal(await page.evaluate(() => log.applies.length), 1);

  // A library reply from an old project/scene cannot leave the new context busy or paint an old error.
  await page.click('#path-toggle');
  await page.evaluate(() => {
    window.libraryProject = 'p'; window.libraryScene = 's'; window.pendingLibrary = [];
    const panel = Object.fromEntries([...document.querySelectorAll('[id]')].map((element) => [element.id, element]));
    window.library = attachPathLibrary({ panel, context: () => ({ project: libraryProject, scene_id: libraryScene }), editor,
      call(name, args) { return new Promise((resolve, reject) => pendingLibrary.push({ name, args, resolve, reject })); } });
    library.render(); library.refresh();
  });
  await page.evaluate(() => { libraryProject = 'p2'; libraryScene = 's2'; library.reset(); pendingLibrary[0].reject(new Error('OLD PROJECT ERROR')); });
  await page.waitForTimeout(0);
  assert.equal(await page.locator('#path-library-status').isVisible(), false);
  assert.equal(await page.locator('#path-library-save').isDisabled(), false);
  await page.evaluate(() => { pendingLibrary.length = 0; library.refresh(); });
  await page.evaluate(() => pendingLibrary[0].resolve({ version: 1, limit: 10, entries: [{ id: 'entry-a', name: 'A',
    target: 'object:carro', kind: 'linear', status: 'salvo', path: { keyframes: [{ frame: 1, position: [-2, 0] },
      { frame: 49, position: [2, 0] }] } }] }));
  await page.waitForTimeout(0);
  await page.locator('#path-library-list').getByRole('button', { name: 'Carregar', exact: true }).click();
  await page.evaluate(() => { libraryProject = 'p3'; libraryScene = 's3'; library.reset(); });
  assert.equal(await page.locator('#path-library-save').isDisabled(), false);
  await page.evaluate(() => pendingLibrary[1].reject(new Error('OLD LOAD ERROR')));
  await page.waitForTimeout(0);
  assert.equal(await page.locator('#path-library-status').isVisible(), false);
  assert.equal(await page.locator('#path-library-save').isDisabled(), false);
  await page.click('#path-cancel');
  await page.evaluate(() => { window.frame = 20; viewer.draw(20); });
  await page.click('#path-toggle');
  await page.selectOption('#path-target', 'object:carro');
  await page.click('#path-redirect');
  assert.equal(await page.locator('#path-view-scene').isDisabled(), true);
  box = await page.locator('#path-canvas').boundingBox();
  await page.mouse.click(...at(.72, .32));
  assert.equal(await page.locator('#path-apply').isDisabled(), true);
  await page.click('#path-rehearse-redirect');
  await page.evaluate(() => {
    window.revision = 'cccccccccccc';
    window.scene = { ...scene };
    editor.refresh();
    log.redirects.at(-1).resolve({ message: 'Resposta antiga' });
  });
  await page.getByRole('status').filter({ hasText: 'Cancele e reabra Trajetória' }).waitFor();
  assert.equal(await page.locator('#path-reset').isDisabled(), true);
  await page.click('#path-cancel');
  await page.click('#path-toggle');
  await page.click('#path-redirect');
  box = await page.locator('#path-canvas').boundingBox();
  await page.mouse.click(...at(.72, .32));
  await page.click('#path-rehearse-redirect');
  await page.evaluate(() => log.redirects.at(-1).resolve({ message: 'Ensaio pronto' }));
  await page.locator('#path-apply:enabled').waitFor();
  await page.click('#path-undo');
  assert.equal(await page.locator('#path-canvas').isVisible(), true);
  assert.equal(await page.locator('#path-view-scene').isDisabled(), true);
  assert.equal(await page.evaluate(() => log.previews.at(-1).redirect), true);
  await page.click('#path-redo');
  assert.equal(await page.locator('#path-apply').isDisabled(), true);
  await page.click('#path-rehearse-redirect');
  await page.evaluate(() => log.redirects.at(-1).resolve({ message: 'Ensaio atualizado' }));
  await page.locator('#path-apply:enabled').waitFor();
  await page.click('#path-rehearse-redirect');
  await page.evaluate(() => log.redirects.at(-1).reject(new Error('Falha no cálculo')));
  await page.getByRole('status').filter({ hasText: 'Falha no cálculo' }).waitFor();
  assert.equal(await page.locator('#path-canvas').isVisible(), true);
  assert.equal(await page.locator('#path-apply').isDisabled(), true);
  await page.click('#path-rehearse-redirect');
  await page.evaluate(() => log.redirects.at(-1).resolve({ message: 'Ensaio pronto' }));
  await page.locator('#path-apply:enabled').waitFor();
  await page.click('#path-apply');
  const redirect = await page.evaluate(() => log.applies.at(-1));
  assert.equal(redirect.curve.redirect, 20);
  assert.equal(redirect.target, 'object:carro');
  assert.equal(redirect.base, 'cccccccccccc');
  await page.evaluate(() => {
    window.scene = { ...scene, animation: { frames: 49, fps: 24, speed_windows: [{ start: 1, end: 2, rate: 0 }] } };
    window.frame = 20;
  });
  await page.click('#path-toggle');
  await page.click('#path-view-scene');
  assert.equal(await page.locator('#path-redirect').isEnabled(), true);
  await page.evaluate(() => { window.frame = 30; editor.frameChanged(); });
  assert.equal(await page.locator('#path-redirect').isDisabled(), true, 'a janela congelada já consumiu o tempo-fonte');
  await page.evaluate(() => { window.frame = 20; editor.frameChanged(); });
  assert.equal(await page.locator('#path-redirect').isEnabled(), true);
  await page.click('#path-cancel');
  await page.evaluate(() => {
    scene.cameras[0].event_move = { event: 'saida', kind: 'truck', shift_x: 1.65, duration_s: 1 };
    scene.active_camera = 'drone';
    scene.objects = [];
  });
  await page.click('#path-toggle');
  assert.equal(await page.locator('#path-target').inputValue(), 'camera');
  assert.ok(await page.locator('#path-target option[value="camera:drone"]').isDisabled());
  const candidate = { ...entry('preview', [1, 24, 49], 0), target: 'camera' };
  assert.match(await page.evaluate(e => editor.loadEntry({ ...e, target: 'camera:drone' }), candidate), /indisponível/);
  await page.evaluate(() => { window.rejectPreview = true; });
  assert.match(await page.evaluate(e => editor.loadEntry(e), candidate), /recusou/);
  assert.equal(await page.evaluate(() => editor.currentForSave()), null);
  assert.equal((await state()).preview, null);
  assert.ok(await page.locator('#path-apply').isDisabled());
  await page.evaluate(() => { window.rejectPreview = false; });
  assert.equal(await page.evaluate(e => editor.loadEntry(e), candidate), null);
  assert.ok(await page.locator('#path-apply').isEnabled());
  assert.deepEqual(await page.evaluate(() => editor.currentForSave().path), candidate.path);
  assert.deepEqual(errors, []);
});
