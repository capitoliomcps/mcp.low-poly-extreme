import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';

test('the original hands touch, compress and recover regardless of seek order', async t => {
  let browser;
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      browser = await chromium.launch({ executablePath, args: ['--enable-unsafe-swiftshader'] });
      break;
    } catch { /* Try another locally installed Chromium. */ }
  }
  if (!browser) return t.skip('Chromium indisponível');
  t.after(() => browser.close());
  const folder = await mkdtemp(join(tmpdir(), 'palmas-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('..', import.meta.url));
  execFileSync(process.execPath, ['scripts/build-preview.mjs', '--spec',
    'examples/contato-palmas.json', '--out', folder], { cwd: root });
  const page = await browser.newPage();
  await page.goto(pathToFileURL(join(folder, 'scene.html')).href + '#capture');
  await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
  const pose = frame => page.evaluate(frame => {
    if (window.lowPolyError) throw Error(window.lowPolyError);
    window.lowPolyDrawFrame(frame);
    return window.lowPolyInspectFrame().soft_contact;
  }, frame);
  const rest = await pose(1);
  const peak = await pose(49);
  assert.equal(peak.phase, 'contact');
  assert.equal(peak.compression, .25);
  assert.ok(peak.palm_gap_m < .005 && peak.palm_lateral_offset_m < .001);
  assert.ok(peak.axial_overlap_m < .002);
  assert.ok((await pose(33)).palm_gap_m < .005);
  assert.equal((await pose(65)).compression, 0);
  assert.equal((await pose(73)).phase, 'separate');
  assert.deepEqual(rest, await pose(97));
  assert.deepEqual(peak, await pose(49));
});
