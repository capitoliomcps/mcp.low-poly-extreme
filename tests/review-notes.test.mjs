import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const web = name => new URL('../web/' + name, import.meta.url);
const scene = { scene_id: 'patio', revision: 'abcd12345678', camera: null, start: 1, end: 24 };

async function mount(t, { layers = [scene], frame = 4, width = 1140 } = {}) {
  let browser;
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      browser = await chromium.launch({ executablePath });
      break;
    } catch { /* try next */ }
  }
  if (!browser) return t.skip('Chromium indisponível');
  t.after(() => browser.close());
  const [template, css, bundle] = await Promise.all([
    readFile(web('director-app.html'), 'utf8'),
    readFile(web('director-app.css'), 'utf8'),
    build({ entryPoints: [fileURLToPath(web('review-notes.js'))],
      bundle: true, write: false, format: 'iife', globalName: 'Review' }),
  ]);
  const page = await browser.newPage({ viewport: { width, height: 940 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.setContent(template.replace('<!-- DIRECTOR_CSS -->', () => css));
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(({ layers, frame }) => {
    const panel = Object.fromEntries([...document.querySelectorAll('[id]')].map(e => [e.id, e]));
    const fixture = window.fixture = { calls: [], rows: [], version: 0, closed: 0, jumps: [] };
    const call = async (name, args) => {
      fixture.calls.push(structuredClone({ name, args }));
      if (name === 'list_low_poly_review_notes') {
        const rows = fixture.rows.filter(row => (!args.note_id || row.id === args.note_id) &&
          (!args.status || row.status === args.status));
        const items = rows.map(({ history, thumbnail, ...row }) => ({
          ...row, anchor: { clip: null, timeline_version: null, ...row.anchor },
          ...(args.note_id && { history, thumbnail }),
        }));
        return { version: fixture.version, total: rows.length, items };
      }
      if (name !== 'save_low_poly_review_note') throw Error(name);
      if (fixture.hold) await new Promise(resolve => { fixture.release = resolve; });
      if (args.expected_version !== fixture.version) throw Error('A fila mudou.');
      const a = args.action;
      let row;
      if (a.anchor) {
        row = { ...a, id: args.operation_id, status: 'open', origin: { source_frame: 9 }, history: [] };
        fixture.rows.unshift(row);
      } else {
        row = fixture.rows.find(item => item.id === a.note_id);
        row.status = a.status;
        row.assignee = a.assignee;
      }
      row.history.push({ status: row.status, assignee: row.assignee, author: 'af15c398',
        at: '2026-12-23T16:00:00Z' });
      return { note_id: row.id, version: ++fixture.version };
    };
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#1288cc';
    ctx.fillRect(0, 0, 640, 360);
    const review = Review.attachReview(panel, call, () => fixture.closed++);
    window.showReview = () => review.open({
      project: 'ensaio', frame, layers, canvas, jump: q => fixture.jumps.push(q),
    });
    window.showReview();
    // A revisão deve congelar o monitor antes de qualquer desenho ou gravação.
    ctx.clearRect(0, 0, 640, 360);
  }, { layers, frame });
  const el = id => page.locator('#review-' + id);
  await el('dialog').waitFor({ state: 'visible' });
  return { page, el };
}

test('caixa em sentido inverso, miniatura congelada, fila local, histórico e retorno a Q', async t => {
  const app = await mount(t);
  if (!app) return;
  const { page, el } = app;
  const box = await el('picture').boundingBox();
  await page.mouse.move(box.x + box.width * .75, box.y + box.height * .8);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .25, box.y + box.height * .2);
  await page.mouse.up();
  await el('first').fill('1');
  await el('last').fill('24');
  const text = 'Conferir <b>luz</b> e eixo';
  await el('text').fill(text);
  await el('preserve').fill('Manter horizonte');
  await el('owner').fill('Lia');
  await el('save').click();
  const row = page.locator('#review-items button').first();
  await row.click();
  assert.equal(await el('description').textContent(), text);
  assert.equal(await el('description').locator('b').count(), 0);
  assert.match(await el('locked').textContent(), /Manter horizonte/);
  await el('proof').waitFor();
  const proof = await el('proof').evaluate(c => ({
    width: c.width, height: c.height, blue: c.getContext('2d').getImageData(1, 1, 1, 1).data[2],
  }));
  assert.equal(proof.width, 352);
  assert.equal(proof.height, 198);
  assert.ok(proof.blue > 190);
  const { anchor, thumbnail } = await page.evaluate(() => fixture.rows[0]);
  assert.match(thumbnail, /^\/9j\//);
  const { region, ...origin } = anchor;
  assert.deepEqual(origin, { scene_id: scene.scene_id, revision: scene.revision,
    camera: null, frame: 4, first: 1, last: 24 });
  for (const [k, expected] of Object.entries({ x: .25, y: .2, x2: .75, y2: .8 })) {
    assert.ok(Math.abs(region[k] - expected) < .01, k);
  }
  await el('edit-owner').fill('Paula');
  assert.ok(await el('refresh').isDisabled());
  assert.ok(await el('filter').isDisabled());
  assert.ok(await el('save').isDisabled());
  await el('undo').click();
  assert.equal(await el('edit-owner').inputValue(), 'Lia');
  assert.ok(await el('refresh').isEnabled());
  assert.ok(await el('save').isEnabled());
  await el('edit-owner').fill('Cora');
  await el('status').selectOption('working');
  await el('change').click();
  await row.click();
  assert.equal(await el('status').inputValue(), 'working');
  assert.match(await el('history').textContent(), /Lia[\s\S]*Cora/);
  await el('status').selectOption('resolved');
  await el('change').click();
  await el('filter').selectOption('open');
  assert.equal(await el('total').textContent(), '0');
  await el('filter').selectOption('resolved');
  await row.click();
  await el('jump').click();
  await page.waitForFunction(() => fixture.closed === 1);
  const { calls, jumps } = await page.evaluate(() => fixture);
  assert.deepEqual(jumps, [4]);
  assert.deepEqual([...new Set(calls.map(c => c.name))], ['list_low_poly_review_notes', 'save_low_poly_review_note']);
  assert.ok(calls.every(c => c.args.project === 'ensaio'));
  const writes = calls.filter(c => c.name === 'save_low_poly_review_note');
  assert.deepEqual(writes.map(c => c.args.expected_version), [0, 1, 2]);
  assert.equal(new Set(writes.map(c => c.args.operation_id)).size, 3);
});

test('duas camadas na transição, limites do trecho escolhido e marcação por teclado', async t => {
  const app = await mount(t, {
    width: 430, frame: 22,
    layers: [
      { ...scene, clip: 0, timeline_version: 3 },
      { scene_id: 'rua', revision: '999911112222', camera: 'externa',
        start: 21, end: 35, clip: 1, timeline_version: 3 },
    ],
  });
  if (!app) return;
  const { page, el } = app;
  await el('layer').selectOption('1');
  assert.equal(await el('first').getAttribute('min'), '21');
  assert.equal(await el('last').getAttribute('max'), '35');
  await el('text').fill('Ajustar a entrada');
  await el('first').fill('20');
  await el('save').click();
  assert.equal(await page.evaluate(() => fixture.version), 0);
  await el('first').fill('21');
  await el('last').fill('35');
  await el('picture').press('ArrowRight');
  await el('save').click();
  const { anchor } = await page.evaluate(() => fixture.rows[0]);
  assert.deepEqual(anchor, {
    scene_id: 'rua', revision: '999911112222', camera: 'externa', first: 21, frame: 22, last: 35,
    timeline_version: 3, clip: 1, region: { x: .51, y: .5 },
  });
  await page.locator('#review-items button').click();
  assert.match(await el('origin').textContent(), /rua.*externa.*Q9/);
  assert.ok(await el('dialog').evaluate(d => d.scrollWidth <= d.clientWidth + 1));
});

test('conflito de versão preserva rascunho e ponto, repetição reutiliza o ID', async t => {
  const app = await mount(t);
  if (!app) return;
  const { page, el } = app;
  await el('picture').click();
  await el('text').fill('Reposicionar o carro');
  await page.evaluate(() => fixture.version++);
  await el('save').click();
  assert.match(await el('notice').textContent(), /fila mudou/);
  assert.equal(await page.evaluate(() => fixture.rows.length), 0);
  await el('refresh').click();
  assert.equal(await el('text').inputValue(), 'Reposicionar o carro');
  assert.match(await el('mark').textContent(), /Ponto/);
  await el('save').click();
  const { rows, calls } = await page.evaluate(() => fixture);
  const writes = calls.filter(c => c.name === 'save_low_poly_review_note');
  assert.deepEqual(writes.map(c => c.args.expected_version), [0, 1]);
  assert.match(writes[0].args.operation_id, /^[a-f0-9]{32}$/);
  assert.equal(writes[0].args.operation_id, writes[1].args.operation_id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].anchor.region.x2, undefined);
  await el('text').fill('Não descartar sem confirmação');
  for (let i=0; i<4; i++) await page.keyboard.press('Escape');
  assert.ok(await el('dialog').isVisible());
  await el('discard').waitFor();
  assert.equal(await el('text').inputValue(), 'Não descartar sem confirmação');
  await el('discard').click();
  await el('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => fixture.version), 2);
});

test('Esc repetido durante a gravação mantém a janela e a mesma operação', async t => {
  const app = await mount(t);
  if (!app) return;
  const {page,el} = app;
  await el('text').fill('Aguardar o servidor');
  await page.evaluate(() => { fixture.hold = true; });
  await el('save').click();
  await page.waitForFunction(() => typeof fixture.release === 'function');
  for (let i=0; i<4; i++) await page.keyboard.press('Escape');
  assert.ok(await el('dialog').isVisible());
  assert.ok(await el('discard').isHidden());
  assert.ok(await el('close').isDisabled());
  assert.equal(await el('text').inputValue(), 'Aguardar o servidor');
  await page.evaluate(() => fixture.release());
  await page.locator('#review-items button').waitFor();
  assert.equal(await page.evaluate(() => fixture.rows.length), 1);
  assert.equal(await el('text').inputValue(), '');
  await page.keyboard.press('Escape');
  await el('dialog').waitFor({state:'hidden'});
});

test('conflito de estado indica como atualizar a fila sem perder a nova nota', async t => {
  const app = await mount(t);
  if (!app) return;
  const {page,el} = app;
  await el('text').fill('Ajustar o fundo');
  await el('save').click();
  const row = page.locator('#review-items button');
  await row.click();
  await el('text').fill('Outra nota');
  await el('status').selectOption('resolved');
  await page.evaluate(() => { fixture.rows[0].status='working'; fixture.version++; });
  await el('change').click();
  assert.ok(await el('refresh').isDisabled());
  assert.match(await el('notice').textContent(), /Desfazer edição da nota.*Atualizar/);
  assert.equal(await el('status').inputValue(), 'resolved');
  await el('undo').click();
  await el('refresh').click();
  await row.click();
  assert.equal(await el('status').inputValue(), 'working');
  assert.equal(await el('text').inputValue(), 'Outra nota');
});

test('nota de outra revisão sem miniatura continua legível e bloqueia navegação', async t => {
  const app = await mount(t);
  if (!app) return;
  const { page, el } = app;
  await page.evaluate(() => {
    fixture.rows.push({
      id: '7'.repeat(32), status: 'open', assignee: '', text: 'Ver luz de recorte',
      anchor: { scene_id: 'patio', revision: '999911112222', frame: 4, first: 1, last: 4, camera: null },
      history: [],
    });
    fixture.version++;
  });
  await el('refresh').click();
  await page.locator('#review-items button').click();
  assert.equal(await el('description').textContent(), 'Ver luz de recorte');
  assert.match(await el('notice').textContent(), /miniatura/i);
  assert.ok(await el('proof').isHidden());
  assert.ok(await el('jump').isDisabled());
  await el('text').fill('Rascunho independente nesta revisão');
  await el('status').selectOption('resolved');
  assert.ok(await el('save').isDisabled());
  await el('undo').click();
  assert.equal(await el('status').inputValue(), 'open');
  await el('save').click();
  const { rows } = await page.evaluate(() => fixture);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].text, 'Rascunho independente nesta revisão');
  assert.equal(rows[0].anchor.revision, scene.revision);
  assert.equal(rows[1].status, 'open');
  await el('close').click();
  assert.deepEqual(await page.evaluate(() => fixture.jumps), []);
});

test('área pelo teclado mantém o primeiro eixo e a geometria relativa em outro tamanho', async t => {
  const app=await mount(t,{frame:24});
  if (!app) return;
  const {page,el}=app;
  await el('picture').press('Shift+ArrowLeft');
  await el('picture').press('Shift+ArrowDown');
  await el('text').fill('Rever o último quadro');
  await el('first').fill('1');
  await el('save').click();
  const {anchor}=await page.evaluate(()=>fixture.rows[0]);
  assert.deepEqual(anchor.region,{x:.49,y:.5,x2:.5,y2:.51});
  assert.deepEqual([anchor.first,anchor.last,anchor.frame],[1,24,24]);
  await el('close').click();
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>window.showReview());
  await page.locator('#review-items button').click();
  await el('proof').waitFor();
  assert.equal(await el('proof').evaluate(c=>c.getContext('2d').getImageData(
    Math.round(.49*c.width),Math.round(.5*c.height),1,1).data[0]>120),true);
  assert.ok(await el('dialog').evaluate(d=>d.scrollWidth <= d.clientWidth+1));
});
