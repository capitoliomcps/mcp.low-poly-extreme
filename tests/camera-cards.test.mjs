// Regressions for the camera cards panel, from the Codex review of 28/11/2026 (revisao/06/low-poly-review-cards.mjs).
// The form behaviour needs a real DOM (forms, focus, closest), so these run in headless Chromium when one is available.
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

import { activeCards, overlaySignature } from '../web/camera-cards.js';

const root = fileURLToPath(new URL('../', import.meta.url));

test('overlay identity changes when the card times change', () => {
  const card = { id: 'a', text: 'grua', start: 0, end: 5, enabled: true };
  assert.notEqual(overlaySignature([card]), overlaySignature([{ ...card, end: 8 }]));
  assert.notEqual(overlaySignature([card]), overlaySignature([{ ...card, start: 1 }]));
  assert.equal(overlaySignature([card]), overlaySignature([{ ...card }]));
});

test('a card is on screen from its start until just before its end', () => {
  const cards = [{ id: 'a', text: 'x', start: 1, end: 2, enabled: true }, { id: 'b', text: 'y', start: 1, end: 2, enabled: false }];
  assert.deepEqual(activeCards(cards, 1).map((c) => c.id), ['a']);
  assert.deepEqual(activeCards(cards, 1.99).map((c) => c.id), ['a']);
  assert.deepEqual(activeCards(cards, 2), []);
});

async function browser() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    return null;
  }
  const candidates = [process.env.LOW_POLY_CHROMIUM_PATH, 'playwright',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate !== 'playwright') {
      try { await access(candidate); } catch { continue; }
    }
    try {
      return await chromium.launch({ headless: true, ...(candidate === 'playwright' ? {} : { executablePath: candidate }) });
    } catch { /* try the next one */ }
  }
  return null;
}

test('the card form keeps drafts and its origin version', async (t) => {
  const chrome = await browser();
  if (!chrome) {
    t.skip('Chromium indisponível');
    return;
  }
  t.after(() => chrome.close());
  const bundle = await build({
    stdin: { contents: "import { attachCameraCards } from './web/camera-cards.js'; window.attachCameraCards = attachCameraCards;", resolveDir: root },
    bundle: true, write: false, format: 'iife', logLevel: 'silent',
  });
  const html = (await readFile(new URL('../web/director-app.html', import.meta.url), 'utf8')).replace(/<script\b[\s\S]*?<\/script>/g, '');
  const page = await chrome.newPage();
  await page.setContent(html);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => {
    window.ctx = { project: 'test', scene_id: 'scene-1', revision: '123456789abc', frames: 240, fps: 24 };
    window.deck = { version: 1, cards: [{ id: 'card-1', text: 'Original', start: 0, end: 5, enabled: true }] };
    window.calls = [];
    window.reply = (args) => ({ camera_cards: { version: 3, cards: [{ ...window.deck.cards[0], ...args }] } });
    const panel = Object.fromEntries([...document.querySelectorAll('[id]')].map((node) => [node.id, node]));
    window.cards = window.attachCameraCards({
      panel, context: () => window.ctx, seek() {},
      async call(name, args) { window.calls.push({ name, args }); return window.reply(args); },
    });
    cards.setConnected(true);
    cards.update({ scene_id: ctx.scene_id, camera_cards: deck });
    cards.time(1);
  });
  const textbox = () => page.getByRole('textbox', { name: 'Texto do card' });

  // 3 · A concurrent change arrives while the form is open: the save carries the version the form was opened on.
  await page.getByRole('button', { name: 'Editar', exact: true }).click();
  await textbox().fill('My local edit');
  await page.evaluate(() => {
    deck = { version: 2, cards: [{ ...deck.cards[0], text: 'Concurrent external edit' }] };
    cards.update({ scene_id: ctx.scene_id, camera_cards: deck });
  });
  assert.equal(await textbox().inputValue(), 'My local edit');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  const save = await page.evaluate(() => calls.at(-1));
  assert.equal(save.name, 'update_camera_card');
  assert.equal(save.args.base_version, 1, 'the form must not adopt the newer deck version');

  // A refused save (conflict) keeps the typed text in the form.
  await page.evaluate(() => {
    window.reply = () => { throw new Error('Os cards mudaram enquanto você editava. Confira a lista atual e tente de novo.'); };
  });
  await page.getByRole('button', { name: 'Editar', exact: true }).click();
  await textbox().fill('Second edit');
  await page.getByRole('button', { name: 'Salvar', exact: true }).click();
  await page.waitForFunction(() => !document.getElementById('cards-status').hidden);
  assert.equal(await textbox().inputValue(), 'Second edit');
  assert.match(await page.locator('#cards-status').textContent(), /mudou fora do painel/);
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
  await page.evaluate(() => { window.reply = (args) => ({ camera_cards: { version: 9, cards: [{ ...cards.deck.cards[0], ...args }] } }); });

  // 4 · Refreshing the controls (exports, polling) with the same connection keeps an unsaved draft.
  await page.getByRole('button', { name: 'Editar', exact: true }).click();
  await textbox().fill('UNSAVED DRAFT');
  await page.evaluate(() => { cards.setConnected(true); cards.setConnected(true); });
  assert.equal(await textbox().inputValue(), 'UNSAVED DRAFT');
  await page.evaluate(() => cards.update({ scene_id: ctx.scene_id, camera_cards: { ...cards.deck, version: 20,
    cards: [...cards.deck.cards, { id: 'card-2', text: 'Outro', start: 6, end: 7, enabled: true }] } }));
  assert.equal(await textbox().inputValue(), 'UNSAVED DRAFT', 'another card arriving must not rebuild the open form');
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click();

  // 5 · The monitor overlay follows new start and end times.
  const before = await page.locator('.overlay-time').textContent();
  await page.evaluate(() => cards.update({ scene_id: ctx.scene_id,
    camera_cards: { version: 30, cards: cards.deck.cards.map((card) => (card.id === 'card-1' ? { ...card, end: 8 } : card)) } }));
  assert.equal(before, '00:00.00 – 00:05.00');
  assert.equal(await page.locator('.overlay-time').textContent(), '00:00.00 – 00:08.00');
});

test('late card replies cannot change a new project, scene or revision', async (t) => {
  const chrome = await browser();
  if (!chrome) { t.skip('Chromium indisponível'); return; }
  t.after(() => chrome.close());
  const bundle = await build({
    stdin: { contents: "import { attachCameraCards } from './web/camera-cards.js'; window.attachCameraCards = attachCameraCards;", resolveDir: root },
    bundle: true, write: false, format: 'iife', logLevel: 'silent',
  });
  const html = (await readFile(new URL('../web/director-app.html', import.meta.url), 'utf8')).replace(/<script\b[\s\S]*?<\/script>/g, '');
  const page = await chrome.newPage();
  async function setup() {
    await page.setContent(html);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => {
      window.ctx = { project: 'test', scene_id: 'scene-1', revision: '123456789abc', frames: 240, fps: 24 };
      window.deck = { version: 1, cards: [{ id: 'card-1', text: 'Original', start: 0, end: 5, enabled: true }] };
      window.pending = [];
      const panel = Object.fromEntries([...document.querySelectorAll('[id]')].map((node) => [node.id, node]));
      window.cards = window.attachCameraCards({ panel, context: () => window.ctx, seek() {},
        call(name, args) { return new Promise((resolve, reject) => pending.push({ name, args, resolve, reject })); } });
      cards.setConnected(true);
      cards.update({ ...ctx, camera_cards: deck });
      cards.time(1);
    });
  }
  async function start(kind, count = 1) {
    if (kind === 'prompt') await page.getByRole('button', { name: 'Ver prompt.txt', exact: true }).click();
    if (kind === 'suggestion') {
      await page.locator('#move-description').fill('câmera segue o sujeito antigo');
      await page.getByRole('button', { name: 'Sugerir', exact: true }).click();
    }
    if (kind === 'mutation') {
      await page.getByRole('button', { name: 'Editar', exact: true }).click();
      await page.getByRole('textbox', { name: 'Texto do card' }).fill('OLD DRAFT');
      await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    }
    await page.waitForFunction((count) => pending.length === count, count);
  }
  async function switchTo(scope) {
    await page.evaluate((scope) => {
      const next = { ...ctx };
      if (scope === 'project') next.project = 'other-project'; // The scene id can be copied between projects.
      if (scope === 'scene') next.scene_id = 'scene-2';
      if (scope === 'revision') next.revision = 'abcdef123456';
      if (scope === 'reset') cards.reset();
      deck = { version: 2, cards: [{ id: 'card-new', text: 'NEW CONTEXT', start: 0, end: 4, enabled: true }] };
      // director-app applies state before showScene changes context().
      cards.update({ ...next, camera_cards: deck });
      window.transitionDisabled = document.getElementById('move-suggest').disabled;
      window.ctx = next;
      cards.setConnected(true);
    }, scope);
    assert.equal(await page.getByRole('button', { name: 'Sugerir', exact: true }).isEnabled(), true);
    if (scope !== 'reset') assert.equal(await page.evaluate(() => transitionDisabled), true);
  }
  async function settle(kind, rejected = false, index = 0) {
    await page.evaluate(({ kind, rejected, index }) => {
      if (rejected) pending[index].reject(new Error('OLD ERROR'));
      else pending[index].resolve(kind === 'prompt' ? { prompt_text: 'OLD PROMPT' } : kind === 'suggestion'
        ? { suggestions: [{ text: 'OLD SUGGESTION', name: 'Old', move_id: 'tracking' }] }
        : { camera_cards: { version: 9, cards: [{ id: 'old', text: 'OLD MUTATION', start: 0, end: 5, enabled: true }] } });
    }, { kind, rejected, index });
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  }
  for (const [kind, scope] of [['prompt', 'revision'], ['suggestion', 'reset'], ['mutation', 'project'], ['mutation', 'scene']]) {
    for (const rejected of [false, true]) {
      await t.test(`${kind}: ${scope}, ${rejected ? 'error' : 'success'}`, async () => {
        await setup(); await start(kind); await switchTo(scope); await settle(kind, rejected);
        assert.equal(await page.locator('#prompt-preview').isVisible(), false);
        assert.equal(await page.locator('#suggestion-list').isVisible(), false);
        assert.equal(await page.locator('#cards-status').isVisible(), false);
        assert.equal(await page.evaluate(() => cards.deck.cards[0].text), 'NEW CONTEXT');
        assert.equal(await page.getByRole('button', { name: 'Sugerir', exact: true }).isEnabled(), true);
      });
    }
  }
  await t.test('an old finally does not unlock a new pending request', async () => {
    await setup(); await start('mutation'); await switchTo('revision'); await start('suggestion', 2);
    await settle('mutation');
    assert.equal(await page.getByRole('button', { name: 'Sugerir', exact: true }).isDisabled(), true);
    assert.equal(await page.locator('#cards-status').textContent(), 'Procurando na biblioteca…');
    await settle('suggestion', false, 1);
    assert.equal(await page.getByRole('button', { name: 'Sugerir', exact: true }).isEnabled(), true);
  });
  await t.test('a conflict refresh that finishes in another context is ignored', async () => {
    await setup(); await start('mutation');
    await page.evaluate(() => pending[0].reject(new Error('Os cards mudaram enquanto você editava.')));
    await page.waitForFunction(() => pending.length === 2 && pending[1].name === 'get_camera_cards');
    await switchTo('project');
    await settle('mutation', false, 1);
    assert.equal(await page.evaluate(() => cards.deck.cards[0].text), 'NEW CONTEXT');
    assert.equal(await page.locator('#cards-status').isVisible(), false);
    assert.equal(await page.getByRole('button', { name: 'Sugerir', exact: true }).isEnabled(), true);
  });
  await t.test('a conflict preserves the draft until an explicit second save', async () => {
    await setup();
    await page.getByRole('button', { name: 'Editar', exact: true }).click();
    await page.getByRole('textbox', { name: 'Texto do card' }).fill('LOCAL DRAFT');
    await page.evaluate(() => {
      deck = { version: 2, cards: [{ ...deck.cards[0], text: 'External edit' }] };
      cards.update({ ...ctx, camera_cards: deck });
    });
    await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    assert.equal(await page.evaluate(() => pending[0].args.base_version), 1);
    await page.evaluate(() => pending[0].reject(new Error('Os cards mudaram enquanto você editava.')));
    await page.waitForFunction(() => pending.length === 2);
    await page.evaluate(() => pending[1].resolve({ camera_cards: deck }));
    await page.waitForFunction(() => document.getElementById('cards-status').textContent.includes('salve de novo'));
    assert.equal(await page.getByRole('textbox', { name: 'Texto do card' }).inputValue(), 'LOCAL DRAFT');
    assert.equal(await page.evaluate(() => cards.deck.cards[0].text), 'External edit');
    await page.getByRole('button', { name: 'Salvar', exact: true }).click();
    assert.equal(await page.evaluate(() => pending[2].args.base_version), 2);
    await page.evaluate(() => pending[2].resolve({ camera_cards: { version: 3,
      cards: [{ ...deck.cards[0], text: pending[2].args.text }] } }));
    await page.waitForFunction(() => document.getElementById('cards-status').textContent === 'Card atualizado.');
    assert.equal(await page.getByRole('textbox', { name: 'Texto do card' }).count(), 0);
    assert.equal(await page.evaluate(() => cards.deck.cards[0].text), 'LOCAL DRAFT');
  });
});
