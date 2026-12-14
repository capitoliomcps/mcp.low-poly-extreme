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
    const saved = { project: 'em-andamento', parent_folder: folder,
      display_folder: folder + '/em-andamento', configured: true, has_content: true };
    const projects = new Map([[saved.project, saved]]);
    const state = project => ({ project, revision: null, scene_id: null, references: [],
      ...(project === saved.project && { revision: '2f4a0c0d1e9b', scene_id: 'ensaio',
        scene: { name: 'ensaio', preset: 'studio', width: 640, height: 360, objects: [] } }),
      project_location: projects.get(project)
        ?? { project, parent_folder: folder, display_folder: folder + '/' + project, configured: false } });
    export class App {
      async connect() { this.ontoolresult({ structuredContent: { project_setup: true } }); }
      async callServerTool({ name, arguments: args }) {
        calls.push({ name, args });
        let result;
        if (name === 'list_low_poly_projects') {
          result = { projects: [...projects.values()] };
        } else if (name === 'list_low_poly_folders') {
          result = { folder, display_folder: folder, writable: true, roots: [], folders: [],
            finder: {version: window.chosen ? 1 : 0, selected: folder} };
        } else if (name === 'choose_low_poly_folder_on_mac') {
          window.chosen = true;
          result = {requested:true};
        } else if (name === 'configure_low_poly_project') {
          if (projects.has(args.project)) return { isError: true, content: [{ type: 'text', text: 'Projeto já existe.' }] };
          result = { project: args.project, configured: true, has_content: false,
            parent_folder: folder, display_folder: folder + '/' + args.project };
          projects.set(args.project, result);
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
  await frame.getByRole('button', {name:'Adicionar pasta pelo Finder…'}).click();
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
  const saveAndNew = frame.getByRole('button', { name: 'Salvar e começar outro projeto' });
  await saveAndNew.click();
  await folderUse.waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#project-name').textContent(), 'Projeto em-andamento');
  await folderUse.click();
  assert.match(await frame.locator('#project-switch-note').textContent(), /em-andamento já estão salvas/);
  await name.fill('em-andamento');
  await name.press('Enter');
  await frame.getByRole('alert').filter({ hasText: 'Projeto já existe.' }).waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#revision').getAttribute('title'), restored.revision);
  await name.fill('segundo-filme');
  await name.press('Enter');
  await frame.locator('#project-form').waitFor({ state: 'hidden' });
  assert.equal(await frame.locator('#project-name').textContent(), 'Projeto segundo-filme');
  assert.equal(await frame.locator('#stage').getAttribute('data-empty'), 'true');
  assert.equal(await frame.locator('#revision').isVisible(), false);
  const newContext = await frame.locator('body').evaluate(() => window.modelContext);
  assert.equal(newContext.project, 'segundo-filme');
  assert.equal(newContext.scene_id, undefined);
  assert.equal(newContext.revision, undefined);
  await frame.locator('#project').click();
  await frame.locator('#existing-project').selectOption('em-andamento');
  await frame.locator('#resume-project').click();
  await frame.locator('#project-start').waitFor({ state: 'hidden' });
  assert.equal(await frame.locator('#revision').getAttribute('title'), restored.revision);
  const calls = await frame.locator('body').evaluate(() => window.mockCalls);
  assert.deepEqual(calls.filter(call => call.name === 'configure_low_poly_project').map(call => call.args),
    ['meu-filme', 'em-andamento', 'segundo-filme'].map(project => ({
      project, parent_folder: '/projetos/filmes', create_only: true,
    })));
  assert.equal(calls[0].name, 'list_low_poly_projects');
  assert.deepEqual(errors, []);
});
