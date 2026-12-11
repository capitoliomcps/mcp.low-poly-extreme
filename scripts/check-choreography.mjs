// Reuses the panel's real engine for numerical checks; screenshots reuse its offline HTML.
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);

async function engine() {
  const built = await build({ stdin: { contents: [
    "export { buildScene } from './web/scene.js';",
    "export { preloadRiders } from './web/rider.js';",
    "export { auditChoreography, choreographyMoments } from './web/choreography.js';",
  ].join('\n'), resolveDir: root }, bundle: true, platform: 'node', format: 'esm', target: 'node22',
    write: false, loader: { '.glb': 'binary' }, logLevel: 'silent' });
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-story-engine-'));
  try {
    const path = join(folder, 'engine.mjs'); await writeFile(path, built.outputFiles[0].text);
    return await import(pathToFileURL(path).href);
  } finally { await rm(folder, { recursive: true, force: true }); }
}

async function browser() {
  const options = { headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'] };
  if (process.env.LOW_POLY_CHROMIUM_PATH) return chromium.launch({ ...options, executablePath: process.env.LOW_POLY_CHROMIUM_PATH });
  try { return await chromium.launch(options); }
  catch (error) {
    if (!error.message.includes("Executable doesn't exist")) throw error;
    for (const executablePath of process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : ['/usr/bin/chromium', '/usr/bin/google-chrome']) {
      try { await access(executablePath); } catch { continue; }
      return chromium.launch({ ...options, executablePath });
    }
    throw new Error('Chromium indisponível para capturar os momentos da coreografia.');
  }
}

async function captures(spec, viewer, out, moments) {
  const instance = await browser();
  try {
    const context = await instance.newContext({ offline: true, deviceScaleFactor: 1, viewport: { width: spec.width ?? 960, height: spec.height ?? 540 } });
    await context.route(/^https?:/i, route => route.abort());
    const page = await context.newPage();
    await page.goto(pathToFileURL(resolve(viewer)).href + '#capture', { waitUntil: 'load' });
    await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
    const error = await page.evaluate(() => window.lowPolyError);
    if (error) throw new Error(error);
    const results = [];
    for (const [index, at] of moments.entries()) {
      const frame = await page.evaluate(frame => (window.lowPolyDrawAuthoredFrame ?? window.lowPolyDrawFrame)(frame),
        1 + at * (spec.animation?.fps ?? 24));
      const name = 'moment-' + String(index + 1).padStart(3, '0') + '.png';
      await page.locator('#viewport').screenshot({ path: join(out, name), animations: 'disabled' });
      results.push({ at, sampled_at: (frame - 1) / (spec.animation?.fps ?? 24), path: name });
    }
    return results;
  } finally { await instance.close(); }
}

async function main() {
  const { values } = parseArgs({ options: { spec: { type: 'string' }, out: { type: 'string' }, viewer: { type: 'string' }, numeric: { type: 'boolean' } } });
  if (!values.spec || (!values.numeric && !values.out)) throw new Error('Uso: --spec FILE --out DIR [--viewer HTML] [--numeric]');
  const spec = JSON.parse(await readFile(values.spec, 'utf8'));
  const { buildScene, preloadRiders, auditChoreography, choreographyMoments } = await engine();
  await preloadRiders(spec);
  const view = buildScene(spec), report = auditChoreography(view, spec);
  if (values.out) await mkdir(values.out, { recursive: true });
  if (!values.numeric && report.applicable) {
    let temporary;
    try {
      let viewer = values.viewer;
      if (!viewer) {
        temporary = await mkdtemp(join(tmpdir(), 'low-poly-story-viewer-'));
        await run(process.execPath, [join(root, 'scripts/build-preview.mjs'), '--spec', resolve(values.spec), '--out', temporary]);
        viewer = join(temporary, 'scene.html');
      }
      report.captures = await captures(spec, viewer, values.out, choreographyMoments(spec));
    } catch (error) {
      report.status = 'review'; report.warnings.push('Captura de coreografia indisponível: ' + error.message);
    } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
  }
  if (values.out) await writeFile(join(values.out, 'choreography-review.json'), JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify(report));
}

main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
