import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

test('new projects ask for the folder before the name and open an empty monitor', async t => {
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

  const host = `
    const folder = '/projetos/filmes';
    const calls = window.mockCalls = [];
    let location;
    const saved = { project: 'em-andamento', display_folder: folder + '/em-andamento', configured: true, has_content: true };
    const state = project => ({ project, revision: null, scene_id: null, references: [],
      ...(project === saved.project && { revision: '2f4a0c0d1e9b', scene_id: 'ensaio',
        scene: { name: 'ensaio', preset: 'studio', width: 640, height: 360, objects: [] } }),
      project_location: location?.project === project ? location
        : project === saved.project ? saved
        : { project, parent_folder: folder, display_folder: folder + '/' + project, configured: false } });
    export class App {
      async connect() { this.ontoolresult({ structuredContent: { project_setup: true } }); }
      async callServerTool({ name, arguments: args }) {
        calls.push({ name, args });
        let result;
        if (name === 'list_low_poly_projects') {
          result = { projects: [saved, ...(location ? [location] : [])] };
        } else if (name === 'list_low_poly_folders') {
          result = { folder, display_folder: folder, writable: true, roots: [], folders: [] };
        } else if (name === 'configure_low_poly_project') {
          location = result = { project: args.project, configured: true, has_content: false,
            parent_folder: folder, display_folder: folder + '/' + args.project };
        } else if (name === 'get_low_poly_director_state') {
          result = state(args.project);
        }
        return { structuredContent: result };
      }
      getHostCapabilities() { return {}; }
      async updateModelContext(value) { window.modelContext = value.structuredContent; }
    }`;
  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({
      entryPoints: [fileURLToPath(new URL('../web/director-app.js', import.meta.url))],
      bundle: true, write: false, format: 'iife', loader: { '.glb': 'binary' },
      plugins: [{ name: 'project-picker-host', setup(plugin) {
        plugin.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'mcp', namespace: 'fixture' }));
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: host }));
      } }],
    }),
  ]);
  const html = template.replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<iframe style="border:0;width:98vw;height:96vh"></iframe>');
  await page.locator('iframe').evaluate((frame, html) => { frame.srcdoc = html; }, html);
  const frame = page.frameLocator('iframe');
  const name = frame.locator('#project-id');
  const folderUse = frame.locator('#folder-use');
  await frame.locator('#resume-project').waitFor({ state: 'visible' });
  assert.equal(await folderUse.isVisible(), false);
  await frame.locator('#new-project').click();
  await folderUse.waitFor({ state: 'visible' });
  assert.equal(await name.isDisabled(), true);
  await folderUse.click();
  assert.equal(await name.evaluate(input => input === document.activeElement), true);
  assert.equal(await frame.locator('#open-project').isDisabled(), true);
  await name.fill('meu-filme');
  await name.press('Enter');
  await frame.locator('#project-form').waitFor({ state: 'hidden' });
  assert.equal(await frame.locator('#project-name').textContent(), 'Projeto meu-filme');
  assert.equal(await frame.locator('#stage').getAttribute('data-empty'), 'true');
  assert.equal(await frame.locator('#preview').evaluate(node => node === document.activeElement), true);
  const context = await frame.locator('body').evaluate(() => window.modelContext);
  assert.equal(context.project, 'meu-filme');
  assert.equal(context.project_folder, '/projetos/filmes/meu-filme');
  await frame.locator('#project').click();
  await frame.locator('#existing-project').selectOption('em-andamento');
  await frame.locator('#resume-project').click();
  await frame.locator('#project-start').waitFor({ state: 'hidden' });
  assert.equal(await frame.locator('#project-name').textContent(), 'Projeto em-andamento');
  assert.equal(await frame.locator('#stage').getAttribute('data-empty'), 'false');
  const restored = await frame.locator('body').evaluate(() => window.modelContext);
  assert.equal(restored.project_folder, '/projetos/filmes/em-andamento');
  assert.equal(restored.revision, '2f4a0c0d1e9b');
  const calls = await frame.locator('body').evaluate(() => window.mockCalls);
  assert.deepEqual(calls.filter(call => call.name === 'configure_low_poly_project'), [
    { name: 'configure_low_poly_project', args: { project: 'meu-filme', parent_folder: '/projetos/filmes', create_only: true } },
  ]);
  assert.equal(calls[0].name, 'list_low_poly_projects');
  assert.deepEqual(errors, []);
});
