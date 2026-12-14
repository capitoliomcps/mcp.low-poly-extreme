import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// The monitor polls the director state through the host. These checks pin its cadence with a fake clock:
// fast after a change or user activity, backing off while idle or failing, paused while hidden,
// and stopped for good when the host reports that this widget's conversation state is gone.
const host = `
  const calls = window.stateCalls = [];
  window.hostState = { project: 'default', revision: null, scene_id: null, references: [],
    project_location: { project: 'default', parent_folder: '/p', display_folder: '/p/default', configured: true } };
  window.contextUpdates = 0;
  export class App {
    constructor() { window.appInstance = this; }
    async connect() {
      if (window.scenario === 'context') this.ontoolresult({ structuredContent: { project_setup: true } });
    }
    async callServerTool({ name, arguments: args }) {
      if (name === 'list_low_poly_projects') {
        const saved = window.scenario === 'race' ? 'default' : 'em-andamento';
        return { structuredContent: { projects: [{ project: saved, parent_folder: '/p',
          display_folder: '/p/' + saved, configured: true, has_content: true }] } };
      }
      if (name !== 'get_low_poly_director_state') return { structuredContent: {} };
      calls.push(Date.now());
      if (window.holdNext) {
        window.holdNext = false;
        await new Promise(resolve => { window.release = resolve; });
      }
      if (window.failPolls === 'error') throw new Error('MCP sandbox RPC timed out.');
      if (window.failPolls === 'expired') throw new Error('That approval request is no longer active.');
      if (window.failPolls === 'lost') throw new Error('{"detail":"Widget state not found"}');
      const state = structuredClone(window.hostState);
      state.project = args.project;
      state.project_location = { ...state.project_location, project: args.project };
      return { structuredContent: state };
    }
    getHostCapabilities() { return {}; }
    async updateModelContext() {
      window.contextUpdates += 1;
      if (window.rejectContext) throw new Error('MCP error -32000: The host could not persist the model context update');
    }
  }`;

async function launch(t) {
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      const browser = await chromium.launch({ executablePath, args: ['--enable-unsafe-swiftshader'] });
      t.after(() => browser.close());
      return browser;
    } catch { /* Try another locally installed Chromium. */ }
  }
  return undefined;
}

async function monitor(browser, scenario) {
  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({
      entryPoints: [fileURLToPath(new URL('../web/director-app.js', import.meta.url))],
      bundle: true, write: false, format: 'iife', loader: { '.glb': 'binary' },
      plugins: [{ name: 'polling-host', setup(plugin) {
        plugin.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'mcp', namespace: 'fixture' }));
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: host }));
      } }],
    }),
  ]);
  const script = `window.scenario = ${JSON.stringify(scenario)};\n` + bundle.outputFiles[0].text;
  const html = template.replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => script.replace(/<\/script/gi, '<\\/script'));
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // A paused clock: time moves only through runFor, so the cadence can be measured to the millisecond.
  await page.clock.install({ time: new Date('2026-12-11T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-12-11T12:00:01Z'));
  await page.setContent('<iframe style="border:0;width:98vw;height:96vh"></iframe>');
  await page.locator('iframe').evaluate((frame, html) => { frame.srcdoc = html; }, html);
  const body = page.frameLocator('iframe').locator('body');
  await page.frameLocator('iframe').locator('#connection').waitFor();
  const run = async ms => { await page.clock.runFor(ms); };
  const read = expression => body.evaluate((node, code) => globalThis.eval(code), expression);
  const calls = async () => (await read('window.stateCalls')) ?? [];
  const gaps = async () => {
    const times = await calls();
    return times.slice(1).map((time, index) => time - times[index]);
  };
  return { page, body, run, read, calls, gaps, errors,
    connection: () => page.frameLocator('iframe').locator('#connection').textContent() };
}

test('monitor polling backs off while idle, wakes on change or activity, pauses while hidden', async t => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chromium indisponível');
  const view = await monitor(browser, 'idle');
  await view.run(5);
  assert.equal((await view.calls()).length, 1, 'connecting polls once immediately');

  // Unchanged state: 1 s, then ×1.6 up to the 5 s idle ceiling.
  await view.run(1000 + 1600 + 2560 + 4096 + 5000 + 5000);
  assert.deepEqual(await view.gaps(), [1000, 1600, 2560, 4096, 5000, 5000]);
  assert.equal(await view.connection(), 'Ao vivo');

  // A changed state brings the next poll back to 1 s.
  await view.read('window.hostState.probe = 1');
  await view.run(5000 + 1000);
  assert.deepEqual((await view.gaps()).slice(-2), [5000, 1000]);

  // Back at the idle ceiling, a click in the panel wakes it to 1 s.
  await view.run(20000);
  assert.equal((await view.gaps()).at(-1), 5000);
  const before = (await view.calls()).length;
  const clicked = await view.read('document.dispatchEvent(new PointerEvent("pointerdown")), Date.now()');
  await view.run(1000);
  const afterClick = await view.calls();
  assert.equal(afterClick.length, before + 1);
  assert.equal(afterClick.at(-1) - clicked, 1000);

  // Hidden: no polls at all. Visible again: one poll right away.
  await view.read(`Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'))`);
  const hiddenCount = (await view.calls()).length;
  await view.run(120000);
  assert.equal((await view.calls()).length, hiddenCount, 'a hidden monitor does not poll');
  await view.read('window.failPolls = "error"');
  const shown = await view.read(`Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange')), Date.now()`);
  await view.run(1);
  assert.equal((await view.calls()).at(-1), shown);

  // Failures back off 2 s → 30 s and say so; recovery reads the same state and stays at the idle ceiling.
  await view.run(2000 + 4000 + 8000 + 16000 + 30000 + 30000);
  assert.deepEqual((await view.gaps()).slice(-6), [2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(await view.connection(), 'Reconectando');
  await view.read('window.failPolls = false');
  await view.run(30000 + 5000);
  assert.deepEqual((await view.gaps()).slice(-2), [30000, 5000]);
  assert.equal(await view.connection(), 'Ao vivo');

  // The host lost this widget: stop polling and keep the explanation on screen, even after clicks.
  await view.read('window.failPolls = "lost"');
  await view.run(5000);
  const lostCount = (await view.calls()).length;
  assert.equal(await view.connection(), 'Painel desatualizado · reabra o monitor');
  await view.read('document.dispatchEvent(new PointerEvent("pointerdown"))');
  await view.run(120000);
  assert.equal((await view.calls()).length, lostCount);
  assert.deepEqual(view.errors, []);
});

test('a monitor scrolled off screen slows to 30 s; a click inside it brings it back to 1 s', async t => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chromium indisponível');
  const view = await monitor(browser, 'idle');
  await view.run(5);
  await view.page.locator('iframe').evaluate(frame => { frame.style.marginTop = '300vh'; });
  // The observer reports from the rendering loop, which keeps running while the fake clock is paused.
  await view.page.waitForTimeout(300);
  await view.run(1000 + 30000 + 30000);
  assert.deepEqual(await view.gaps(), [1000, 30000, 30000]);
  await view.page.locator('iframe').evaluate(frame => { frame.style.marginTop = '0'; });
  await view.page.waitForTimeout(300);
  const back = (await view.calls()).length;
  await view.run(1);
  assert.equal((await view.calls()).length, back + 1, 'scrolling back polls at once');
  // If the observer still reports the monitor as hidden, a click inside it proves otherwise.
  await view.page.locator('iframe').evaluate(frame => { frame.style.marginTop = '300vh'; });
  await view.page.waitForTimeout(300);
  await view.run(1000);
  const clicked = await view.read('document.dispatchEvent(new PointerEvent("pointerdown")), Date.now()');
  await view.run(1000);
  assert.equal((await view.calls()).at(-1) - clicked, 1000);
  assert.deepEqual(view.errors, []);
});

test('a rejected model context stops the monitor; teardown stops polling', async t => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chromium indisponível');
  const view = await monitor(browser, 'context');
  const frame = view.page.frameLocator('iframe');
  await view.run(5);
  await frame.locator('#resume-project').waitFor({ state: 'visible' });
  await frame.locator('#existing-project').selectOption('em-andamento');
  await view.read('window.rejectContext = true');
  await frame.locator('#resume-project').click();
  await frame.locator('#project-start').waitFor({ state: 'hidden' });
  await view.run(5);
  assert.equal(await view.connection(), 'Painel desatualizado · reabra o monitor');
  const count = (await view.calls()).length;
  await view.run(120000);
  assert.equal((await view.calls()).length, count, 'no polling after the host rejected the context');
  assert.equal(await view.read('window.contextUpdates'), 1, 'the rejected context is not retried');

  const idle = await monitor(browser, 'idle');
  await idle.run(5 + 1000 + 1600);
  const polled = (await idle.calls()).length;
  assert.equal(polled, 3);
  await idle.read('window.appInstance.onteardown()');
  await idle.run(60000);
  assert.equal((await idle.calls()).length, polled, 'no polling after teardown');
  assert.deepEqual([...view.errors, ...idle.errors], []);
});

test('a context rejected while a poll is in flight is not overwritten by that poll', async t => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chromium indisponível');
  const view = await monitor(browser, 'race');
  const frame = view.page.frameLocator('iframe');
  await view.run(5);
  await view.read('window.holdNext = true; window.rejectContext = true');
  await view.run(1000);
  assert.equal((await view.calls()).length, 2, 'the second poll is waiting for the host');
  await view.read('document.getElementById("project").click()');
  await frame.locator('#resume-project').waitFor({ state: 'visible' });
  // Reopening the project already shown keeps the same poll scope.
  await frame.locator('#existing-project').selectOption('default');
  await frame.locator('#resume-project').click();
  await frame.locator('#project-start').waitFor({ state: 'hidden' });
  await view.run(5);
  assert.equal(await view.connection(), 'Painel desatualizado · reabra o monitor');
  await view.read('window.release()');
  await view.run(5);
  assert.equal(await view.connection(), 'Painel desatualizado · reabra o monitor');
  const count = (await view.calls()).length;
  await view.run(60000);
  assert.equal((await view.calls()).length, count);
  assert.deepEqual(view.errors, []);
});

test('project selection pauses reads and expired approvals never retry automatically', async t => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chromium indisponível');
  const view = await monitor(browser, 'idle');
  await view.run(5);
  const count = (await view.calls()).length;
  await view.read('document.getElementById("project").click()');
  await view.run(30000);
  assert.equal(await view.connection(), 'Escolha o projeto');
  assert.equal((await view.calls()).length, count);
  await view.read('window.failPolls = "expired"; document.getElementById("project").click()');
  await view.run(60000);
  assert.equal((await view.calls()).length, count + 1);
  assert.equal(await view.connection(), 'Aprovação expirada · reabra o monitor');
});
