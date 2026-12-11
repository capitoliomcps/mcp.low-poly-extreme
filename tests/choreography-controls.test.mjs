import assert from 'node:assert/strict';
import { access, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));

let browserPromise;
after(async () => { await (await browserPromise)?.close(); });

async function launchBrowser() {
  const { chromium } = await import('playwright');
  for (const candidate of [process.env.LOW_POLY_CHROMIUM_PATH, 'playwright',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean)) {
    if (candidate !== 'playwright') {
      try { await access(candidate); } catch { continue; }
    }
    try {
      return await chromium.launch({ headless: true, ...(candidate === 'playwright' ? {} : { executablePath: candidate }) });
    } catch { /* use the same local-browser fallback as the existing panel tests */ }
  }
  return null;
}

async function fixture(t) {
  const chrome = await (browserPromise ??= launchBrowser());
  if (!chrome) { t.skip('Chromium indisponível'); return null; }
  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({ stdin: { contents: "import { attachChoreographyControls } from './web/choreography-controls.js'; window.attachChoreographyControls=attachChoreographyControls;", resolveDir: root },
      bundle: true, write: false, format: 'iife', logLevel: 'silent' }),
  ]);
  const page = await chrome.newPage({ viewport: { width: 1280, height: 900 } });
  t.after(() => page.close());
  await page.setContent(template.replace(/<script\b[\s\S]*?<\/script>/g, '').replace('<!-- DIRECTOR_CSS -->', css));
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => {
    window.ctx = { project: 'test', scene_id: 'scene-a', revision: '000000000001', fps: 24, pathEditing: false };
    window.calls = [];
    window.seeks = [];
    window.reply = () => ({ project: ctx.project, scene_id: ctx.scene_id, revision: ctx.revision,
      choreography_review: { status: 'ready', checks: [{ kind: 'lens', ok: true, message: 'Lente preservada.' }], warnings: [] } });
    window.state = (changes = {}) => ({ project: ctx.project, scene_id: ctx.scene_id, revision: ctx.revision,
      scene: { choreography: { plan: { continuity: { continuous_take: true, fixed_lens: 24 }, events: [{
        id: 'entrar', title: 'Entrada pela porta e nivelamento no interior', setup_at: 1, at: 2, resolve_at: 3,
        preparation: 'O vão aparece antes da entrada.', action: 'A câmera passa sob o batente.', aftermath: 'A câmera nivela dentro da casa.',
      }] } } }, ...changes });
    const panel = Object.fromEntries([...document.querySelectorAll('[id]')].map(node => [node.id, node]));
    window.controls = window.attachChoreographyControls({ panel, context: () => ctx,
      seek(frame) { seeks.push(frame); },
      async call(name, args) { calls.push({ name, args }); return window.reply(args); },
    });
  });
  return page;
}

test('story moments seek in final screen time without publishing and the panel hides without a contract', async t => {
  const page = await fixture(t);
  if (!page) return;
  assert.equal(await page.locator('#choreography-panel').isVisible(), false);
  await page.evaluate(() => { controls.update(state()); controls.refresh(true); });
  assert.equal(await page.locator('#choreography-panel').isVisible(), true);
  assert.match(await page.locator('#choreography-summary').textContent(), /Plano contínuo.*24 mm/);
  await page.getByRole('button', { name: 'Preparação 00:01.00', exact: true }).click();
  await page.getByRole('button', { name: 'Ação 00:02.00', exact: true }).click();
  await page.getByRole('button', { name: 'Consequência 00:03.00', exact: true }).click();
  assert.deepEqual(await page.evaluate(() => seeks), [25, 49, 73]);
  assert.deepEqual(await page.evaluate(() => calls), []);
  assert.match(await page.locator('.choreography-description').textContent(), /nivela dentro/);
  assert.equal(await page.getByRole('button', { name: 'Consequência 00:03.00', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => { ctx.pathEditing = true; controls.refresh(true); });
  assert.equal(await page.locator('#choreography-check').isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Ação 00:02.00', exact: true }).isDisabled(), true);
  assert.match(await page.locator('#choreography-hint').textContent(), /Termine o ensaio/);
  await page.evaluate(() => { ctx.pathEditing = false; controls.refresh(false); });
  assert.equal(await page.locator('#choreography-check').isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Ação 00:02.00', exact: true }).isEnabled(), true);
  await page.evaluate(() => controls.update(state({ scene: { objects: [] } })));
  assert.equal(await page.locator('#choreography-panel').isVisible(), false);
  await page.evaluate(() => { controls.reset(); controls.update(state()); });
  assert.equal(await page.locator('#choreography-panel').isVisible(), true);
});

test('audit is scoped to the shown revision, ignores late replies and reports malformed or failed results', async t => {
  const page = await fixture(t);
  if (!page) return;
  await page.evaluate(() => {
    controls.update(state()); controls.refresh(true);
    window.reply = () => new Promise(resolve => { window.resolveOld = resolve; });
  });
  await page.locator('#choreography-check').click();
  assert.equal(await page.locator('#choreography-check').isDisabled(), true);
  assert.match(await page.locator('#choreography-status').textContent(), /Conferindo/);
  assert.deepEqual(await page.evaluate(() => calls[0]), { name: 'check_low_poly_choreography',
    args: { project: 'test', scene_id: 'scene-a', revision: '000000000001', capture: false } });
  await page.evaluate(() => {
    ctx = { ...ctx, scene_id: 'scene-b', revision: '000000000002' };
    controls.update(state());
    resolveOld({ choreography_review: { status: 'ready', checks: [{ ok: true, message: 'OLD' }], warnings: [] } });
  });
  await page.waitForTimeout(30);
  assert.equal(await page.locator('#choreography-review').isVisible(), false);
  assert.equal(await page.locator('#choreography-status').isVisible(), false);
  await page.evaluate(() => {
    window.reply = () => ({ choreography_review: { status: 'review', checks: [{ ok: false, message: 'A câmera está perto do batente.' }],
      warnings: ['A câmera está perto do batente.', 'O personagem fica atrás da parede.'] } });
  });
  await page.locator('#choreography-check').click();
  await page.waitForFunction(() => document.getElementById('choreography-review').hidden === false);
  assert.match(await page.locator('#choreography-review-title').textContent(), /revisar/);
  assert.equal(await page.locator('#choreography-findings li').count(), 2, 'same failure is not repeated as a warning');
  await page.evaluate(() => { window.reply = () => ({}); });
  await page.locator('#choreography-check').click();
  await page.waitForFunction(() => document.getElementById('choreography-status').dataset.error === 'true');
  assert.match(await page.locator('#choreography-status').textContent(), /resultado legível/);
  assert.equal(await page.locator('#choreography-review').isVisible(), false, 'a failed audit never retains an old approval');
  await page.evaluate(() => { window.reply = () => { throw new Error('Conexão interrompida.'); }; });
  await page.locator('#choreography-check').click();
  await page.waitForFunction(() => document.getElementById('choreography-status').textContent.includes('Conexão interrompida'));
  assert.equal(await page.locator('#choreography-check').isEnabled(), true);
});

test('the review distinguishes no checks from approval and the event controls fit narrow panels', async t => {
  const page = await fixture(t);
  if (!page) return;
  await page.evaluate(() => {
    controls.update(state()); controls.refresh(true);
    window.reply = () => ({ choreography_review: { status: 'ready', checks: [], warnings: [] } });
  });
  await page.locator('#choreography-check').click();
  await page.waitForFunction(() => document.getElementById('choreography-review').hidden === false);
  assert.match(await page.locator('#choreography-review-title').textContent(), /Sem verificações/);
  await page.evaluate(() => { window.reply = () => ({ choreography_review: { status: 'ready', checks: [{ kind: 'lens' }], warnings: [] } }); });
  await page.locator('#choreography-check').click();
  await page.waitForFunction(() => document.getElementById('choreography-review-title').textContent === 'Há pontos para revisar');
  await page.evaluate(() => {
    window.reply = () => ({ choreography_review: { status: 'ready', checks: [{ ok: true, message: 'Lente preservada.' }], warnings: [] } });
  });
  await page.locator('#choreography-check').click();
  await page.waitForFunction(() => document.getElementById('choreography-review-title').textContent === 'Momentos conferidos');
  const folder = await mkdtemp(join(tmpdir(), 'low-poly-choreography-controls-'));
  await page.locator('#choreography-panel').screenshot({ path: join(folder, 'desktop.png') });
  await page.setViewportSize({ width: 430, height: 1000 });
  await page.locator('#choreography-panel').screenshot({ path: join(folder, 'narrow.png') });
  const dimensions = await page.locator('#choreography-panel').evaluate(node => ({ width: node.clientWidth, scroll: node.scrollWidth,
    buttons: [...node.querySelectorAll('.choreography-moment')].map(button => ({ width: button.clientWidth, scroll: button.scrollWidth })) }));
  assert.ok(dimensions.width <= 430 && dimensions.scroll <= dimensions.width, 'panel remains inside the narrow screen');
  assert.ok(dimensions.buttons.every(button => button.scroll <= button.width), 'phase labels and times remain readable');
  t.diagnostic('Visual evidence: ' + folder);
});
