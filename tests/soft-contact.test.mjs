import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';

for (const local of [false,true,'spring','supported','balanced']) test((typeof local === 'string' ? local : local ? 'articulated' : 'legacy') + ' palms touch, compress and recover regardless of seek order', async t => {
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
  const spec = JSON.parse(await readFile(join(root,'examples/contato-palmas.json')));
  if (local) spec.soft_contact.palm_stiffness = [2400,1200];
  if (typeof local === 'string') spec.soft_contact.arm_response = 'spring';
  if (local === 'supported' || local === 'balanced') spec.soft_contact.body_response = local;
  const path = join(folder,'input.json');
  await writeFile(path,JSON.stringify(spec));
  execFileSync(process.execPath, ['scripts/build-preview.mjs', '--spec',path, '--out', folder], { cwd: root });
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
  if (local) {
    if (local === 'balanced') assert.ok(peak.palms.every(p=>p.stance.margin_m>0));
    if (local === 'supported') assert.ok(peak.palms[0].tilt_rad>0 && peak.palms[1].tilt_rad<0);
    if (local === "spring") assert.ok(peak.response.arm.swivel_rad > .05);
    assert.ok(peak.palms.every(p=>p.deformation.palm_vertices>0));
    assert.ok(Math.abs(peak.response.force_n-8)<1e-6);
  } else assert.equal(peak.response,undefined);
  assert.ok(peak.palm_gap_m < .005 && peak.palm_lateral_offset_m < .001);
  assert.ok(peak.axial_overlap_m < .002);
  assert.ok((await pose(33)).palm_gap_m < .005);
  assert.equal((await pose(65)).compression, 0);
  assert.equal((await pose(73)).phase, 'separate');
  assert.deepEqual(rest, await pose(97));
  assert.deepEqual(peak, await pose(49));
});
