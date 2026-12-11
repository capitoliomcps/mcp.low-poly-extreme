import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';

import { attachAppearanceControls } from '../web/appearance-controls.js';

const html = readFileSync(new URL('../web/director-app.html', import.meta.url), 'utf8');
const firstRevision = '000000000001';
const nextRevision = '000000000002';

// This stand-in covers event delivery and the disabled fieldset boundary only;
// it does not model layout, browser rendering or the appearance implementation.
class Element extends EventTarget {
  constructor(tagName, attributes = '') {
    super();
    this.tagName = tagName;
    this.attributes = new Map();
    this.dataset = {};
    this.children = [];
    this.value = '';
    this.textContent = '';
    this.disabled = /\sdisabled(?:\s|$)/.test(attributes);
    this.hidden = /\shidden(?:\s|$)/.test(attributes);
  }

  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  replaceChildren(...children) {
    this.children = children;
    if (this.tagName === 'select') this.value = children[0]?.value || '';
  }
  get unavailable() { return this.disabled || this.fieldset?.disabled; }
  click() {
    if (!this.unavailable) this.dispatchEvent(new Event('click'));
  }
  choose(value) {
    assert.equal(Boolean(this.unavailable), false, 'User cannot change a disabled control');
    this.value = value;
    this.dispatchEvent(new Event('change'));
  }
}

function fixture(t, { rpc, resultHook } = {}) {
  const panel = Object.fromEntries([...html.matchAll(/<([a-z][\w-]*)\b([^>]*\bid="([^"]+)"[^>]*)>/g)]
    .map(([, tagName, attributes, id]) => [id, new Element(tagName, attributes)]));
  const fieldset = html.match(/<fieldset id="appearance-controls"[\s\S]*?<\/fieldset>/)[0];
  for (const [, id] of fieldset.matchAll(/\bid="([^"]+)"/g)) {
    if (id !== 'appearance-controls') panel[id].fieldset = panel['appearance-controls'];
  }
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: tagName => new Element(tagName) };
  t.after(() => {
    controller.dispose();
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });
  const context = { project: 'filme', scene_id: 'cena-a', base_revision: firstRevision };
  const calls = [];
  const results = [];
  function state(changes = {}) {
    return {
      project: context.project, scene_id: context.scene_id, revision: context.base_revision,
      appearance: { scene_mode: 'clay', future_items: 'ask', objects: [
        { id: 'casa', kind: 'house', appearance: null, effective_appearance: 'clay' },
        { id: 'carro-vermelho', kind: 'car', appearance: 'color', effective_appearance: 'color' },
      ] },
      pending_appearance: [], ...changes,
    };
  }
  const controller = attachAppearanceControls({
    panel, context: () => context,
    async call(name, args) {
      calls.push({ name, args: structuredClone(args) });
      return rpc ? rpc(name, args) : state({ revision: nextRevision, status: 'ready' });
    },
    async onResult(result) {
      results.push(result);
      if (resultHook) await resultHook(result);
      if (result.revision) context.base_revision = result.revision;
      controller.update(result);
    },
  });
  controller.refresh(true);
  controller.update(state());
  return { panel, controller, context, state, calls, results };
}

function pending(overrides = {}) {
  return {
    request_id: 'a'.repeat(32), scene_id: 'cena-a', base_revision: firstRevision,
    objects: [{ id: 'arvore', kind: 'tree', appearance: null }, { id: 'pedra', kind: 'rock', appearance: null }],
    unresolved: ['arvore', 'pedra'], question: 'Clay ou Color?', ...overrides,
  };
}

test('scene and all-scene choices send the displayed revision and distinct policies', async t => {
  const f = fixture(t);
  assert.equal(f.panel['appearance-controls'].disabled, false);
  f.panel['scene-color'].click();
  assert.equal(f.panel['appearance-controls'].disabled, true, 'Prevent another write while saving');
  await setImmediate();
  assert.deepEqual(f.calls[0], { name: 'set_low_poly_appearance', args: {
    project: 'filme', scene_id: 'cena-a', base_revision: firstRevision, scene_mode: 'color',
  } });
  f.panel['all-clay'].click();
  await setImmediate();
  assert.deepEqual(f.calls[1].args, { project: 'filme', scene_id: 'cena-a', base_revision: nextRevision, all_mode: 'clay' });
});

test('selecting inheritance clears only the selected object override', async t => {
  const f = fixture(t);
  f.panel['appearance-object'].choose('carro-vermelho');
  assert.equal(f.panel['appearance-object-mode'].value, 'color');
  f.panel['appearance-object-mode'].choose('inherit');
  await setImmediate();
  assert.deepEqual(f.calls[0].args, {
    project: 'filme', scene_id: 'cena-a', base_revision: firstRevision,
    object_modes: { 'carro-vermelho': null },
  });
});

test('a new scene can answer pending items individually and then select all Color', async t => {
  let choice = pending();
  const f = fixture(t, { rpc: async (_name, args) => {
    if (args.object_modes) {
      choice = pending({ unresolved: ['pedra'], objects: [
        { id: 'arvore', kind: 'tree', appearance: 'clay' }, { id: 'pedra', kind: 'rock', appearance: null },
      ] });
      return { project: 'filme', scene_id: 'cena-a', appearance: null,
        pending_appearance: [choice], status: 'needs_appearance_choice' };
    }
    return { project: 'filme', scene_id: 'cena-a', appearance: null, pending_appearance: [], status: 'ready' };
  } });
  f.context.scene_id = undefined;
  f.context.base_revision = undefined;
  f.controller.update(f.state({ appearance: null, pending_appearance: [choice] }));
  assert.equal(f.panel['appearance-controls'].disabled, true);
  assert.equal(f.panel['appearance-pending'].hidden, false);
  f.panel['pending-clay'].click();
  await setImmediate();
  assert.deepEqual(f.calls[0], { name: 'resolve_low_poly_appearance', args: {
    project: 'filme', request_id: 'a'.repeat(32), object_modes: { arvore: 'clay' },
  } });
  assert.match(f.panel['appearance-question'].textContent, /pedra/);
  f.panel['pending-all-color'].click();
  await setImmediate();
  assert.deepEqual(f.calls[1].args, { project: 'filme', request_id: 'a'.repeat(32), all_mode: 'color' });
  assert.equal(f.panel['appearance-pending'].hidden, true);
});

test('a completed but unpublished draft remains cancellable', async t => {
  const f = fixture(t, { rpc: async () => ({
    project: 'filme', scene_id: 'cena-a', pending_appearance: [], status: 'cancelled',
  }) });
  f.controller.update(f.state({ pending_appearance: [pending({ unresolved: [] })] }));
  assert.equal(f.panel['pending-clay'].disabled, true);
  assert.equal(f.panel['pending-cancel'].disabled, false);
  f.panel['pending-cancel'].click();
  await setImmediate();
  assert.deepEqual(f.calls[0], { name: 'resolve_low_poly_appearance', args: {
    project: 'filme', request_id: 'a'.repeat(32), cancel: true,
  } });
  assert.equal(f.panel['appearance-pending'].hidden, true);
  assert.match(f.panel['appearance-status'].textContent, /cancelada/);
});

test('retry publishes a fully answered draft without submitting the choices again', async t => {
  const f = fixture(t);
  f.controller.update(f.state({ pending_appearance: [pending()] }));
  assert.equal(f.panel['pending-retry'].hidden, true, 'Choices must be answered first');
  f.controller.update(f.state({ pending_appearance: [pending({ unresolved: [] })] }));
  assert.equal(f.panel['pending-retry'].hidden, false);
  assert.equal(f.panel['pending-retry'].disabled, false);
  assert.equal(f.panel['pending-cancel'].disabled, false);
  f.panel['pending-retry'].click();
  await setImmediate();
  assert.deepEqual(f.calls[0], { name: 'resolve_low_poly_appearance', args: {
    project: 'filme', request_id: 'a'.repeat(32),
  } });
  assert.equal(f.panel['appearance-pending'].hidden, true);
  assert.equal(f.panel['pending-retry'].hidden, true);
});

test('save failures keep the choice available for retry', async t => {
  const f = fixture(t, { rpc: async () => { throw new Error('A cena recebeu outra revisão.'); } });
  f.panel['scene-color'].click();
  await setImmediate();
  assert.equal(f.panel['appearance-controls'].disabled, false);
  assert.equal(f.panel['appearance-status'].dataset.error, 'true');
  assert.match(f.panel['appearance-status'].textContent, /outra revisão/);
  assert.equal(f.results.length, 0);
});

test('a reply from the former project cannot mutate the new project after reset', async t => {
  let respond;
  const reply = new Promise(resolve => { respond = resolve; });
  const f = fixture(t, { rpc: () => reply });
  f.panel['scene-color'].click();
  f.context.project = 'outro';
  f.context.scene_id = 'cena-b';
  f.context.base_revision = nextRevision;
  f.controller.reset();
  f.controller.update(f.state());
  respond({ project: 'filme', scene_id: 'cena-a', revision: '000000000003', status: 'ready' });
  await setImmediate();
  assert.equal(f.results.length, 0);
  assert.equal(f.context.project, 'outro');
  assert.equal(f.panel['appearance-status'].hidden, true);
  assert.equal(f.panel['appearance-controls'].disabled, false);
});

test('controls wait for the matching scene revision to reach the viewer', t => {
  const f = fixture(t);
  f.controller.update(f.state({ revision: nextRevision }));
  assert.equal(f.panel['appearance-controls'].disabled, true);
  f.panel['scene-color'].click();
  assert.equal(f.calls.length, 0);
  f.context.base_revision = nextRevision;
  f.controller.refresh();
  assert.equal(f.panel['appearance-controls'].disabled, false);
  f.controller.refresh(false);
  assert.equal(f.panel['appearance-controls'].disabled, true);
});

for (const destination of [{ scene_id: 'cena-b', base_revision: nextRevision }, { scene_id: 'cena-a', base_revision: '000000000004' }]) {
  test('a delayed appearance reply keeps the visible ' + (destination.scene_id === 'cena-a' ? 'newer revision' : 'different scene'), async t => {
    let respond;
    const f = fixture(t, { rpc: () => new Promise(resolve => { respond = resolve; }) });
    f.panel['scene-color'].click();
    Object.assign(f.context, destination);
    f.controller.update(f.state());
    respond({ project: 'filme', scene_id: 'cena-a', revision: '000000000003', status: 'ready' });
    await setImmediate();
    assert.equal(f.results.length, 0, 'The saved reply must not replace the current preview');
    assert.equal(f.context.scene_id, destination.scene_id);
    assert.equal(f.context.base_revision, destination.base_revision);
    assert.equal(f.panel['appearance-controls'].disabled, false);
  });
}
