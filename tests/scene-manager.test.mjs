import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const TEST_HOST_MODULE = `
  const baseScene = (name, extra = {}) => ({
    name,
    preset: 'studio',
    width: 640,
    height: 360,
    lighting: 'color',
    objects: [],
    cameras: [],
    animation: { fps: 24, frames: 24 },
    ...extra,
  });

  function initialStore() {
    if (window.mockInit) return window.mockInit();
    const order = ['cena-a', 'cena-b'];
    const scenes = new Map([
      ['cena-a', {
        scene_id: 'cena-a',
        name: 'cena-a',
        title: 'Cena A',
        archived: false,
        head_revision: 'aaaa11110001',
        created_at: '2026-12-13T10:00:00Z',
        updated_at: '2026-12-13T10:05:00Z',
        revision_count: 2,
        preview: { path: '/projetos/meu-filme/scenes/cena-a/preview.png', relative_path: 'scenes/cena-a/preview.png' },
        scene: baseScene('cena-a'),
        visual_review: { status: 'warning', warnings: ['Conferir enquadramento da cena A'] },
        camera_cards: { version: 1, cards: [{ id: 'card-a', text: 'Pan cena A', start: 0, end: 1, enabled: true }] },
        references: [{ id: 'ref-traj-a', name: 'traj-a.png', kind: 'trajectory', scene_id: 'cena-a', notes: 'seta A' }],
      }],
      ['cena-b', {
        scene_id: 'cena-b',
        name: 'cena-b',
        title: 'Cena B',
        archived: false,
        head_revision: 'bbbb22220001',
        created_at: '2026-12-13T10:10:00Z',
        updated_at: '2026-12-13T10:15:00Z',
        revision_count: 1,
        preview: null,
        scene: baseScene('cena-b'),
        visual_review: { status: 'ready', warnings: [] },
        camera_cards: { version: 1, cards: [{ id: 'card-b', text: 'Zoom cena B', start: 0, end: 1, enabled: true }] },
        references: [],
      }],
    ]);
    return {
      project: 'meu-filme',
      version: 1,
      seq: 1,
      order,
      scenes,
      latestActiveId: 'cena-b',
      envRefs: [{ id: 'ref-env', name: 'env.png', kind: 'environment' }],
      forceCasConflictOnce: false,
      pageSize: 50,
    };
  }

  const store = window.mockStore = initialStore();
  window.mockCalls = [];
  window.contextUpdates = [];
  window.sentMessages = [];
  const notes = [];
  window.heldSceneLoads = new Map();
  window.holdSceneLoad = (sceneId) => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    window.heldSceneLoads.set(sceneId, { gate, release });
  };
  window.releaseSceneLoad = (sceneId) => {
    const entry = window.heldSceneLoads.get(sceneId);
    window.heldSceneLoads.delete(sceneId);
    entry?.release?.();
  };

  function etag() {
    return 'etag-v' + store.version + '-s' + store.seq;
  }

  function activeList() {
    return store.order
      .map(id => store.scenes.get(id))
      .filter(item => item && !item.archived)
      .map((item, idx) => ({
        scene_id: item.scene_id,
        title: item.title || item.name,
        name: item.name,
        position: idx + 1,
        copy_request: item.copy_request,
        head_revision: item.head_revision,
        approved_revision: item.approved_revision,
        updated_at: item.updated_at,
      }));
  }

  function catalogItems(includeArchived) {
    const active = store.order
      .map(id => store.scenes.get(id))
      .filter(item => item && !item.archived)
      .map((item, idx) => ({
        scene_id: item.scene_id,
        title: item.title || item.name,
        name: item.name,
        position: idx + 1,
        archived: false,
        head_revision: item.head_revision,
        approved_revision: item.approved_revision,
        created_at: item.created_at,
        updated_at: item.updated_at,
        revision_count: item.revision_count,
        preview: item.preview ?? null,
      }));
    if (!includeArchived) return active;
    const archived = store.order
      .map(id => store.scenes.get(id))
      .filter(item => item && item.archived)
      .map(item => ({
        scene_id: item.scene_id,
        title: item.title || item.name,
        name: item.name,
        position: null,
        archived: true,
        head_revision: item.head_revision,
        approved_revision: item.approved_revision,
        created_at: item.created_at,
        updated_at: item.updated_at,
        revision_count: item.revision_count,
        preview: item.preview ?? null,
      }));
    return [...active, ...archived];
  }

  function archivedCount() {
    return [...store.scenes.values()].filter(item => item.archived).length;
  }

  function catalogSummaryPayload(extra = {}) {
    return {
      project: store.project,
      version: store.version,
      etag: etag(),
      scenes: activeList(),
      archived_scene_count: archivedCount(),
      ...extra,
    };
  }

  function directorStateFor(targetSceneId) {
    const active = activeList();
    const chosenId = targetSceneId ?? (active.some(s => s.scene_id === store.latestActiveId) ? store.latestActiveId : active[0]?.scene_id ?? null);
    const entry = chosenId ? store.scenes.get(chosenId) : null;
    const refs = [...store.envRefs, ...(entry?.references ?? [])];
    return {
      project: store.project,
      project_location: {
        project: store.project,
        parent_folder: '/projetos',
        display_folder: '/projetos/' + store.project,
        configured: true,
        has_content: store.scenes.size > 0,
      },
      scene_id: entry?.scene_id ?? null,
      revision: entry?.head_revision ?? null,
      scene: entry?.scene ?? null,
      visual_review: entry?.visual_review ?? null,
      camera_cards: entry?.camera_cards ?? { version: 0, cards: [] },
      references: refs,
      scenes: active,
      scenes_truncated: false,
      archived_scene_count: archivedCount(),
      scenes_version: store.version,
      scenes_etag: etag(),
    };
  }

  function err(text) {
    return { isError: true, content: [{ type: 'text', text }] };
  }

  export class App {
    async connect() {
      this.ontoolresult?.({
        structuredContent: {
          ...directorStateFor(null),
          follow_scene_id: null,
        },
      });
    }
    async callServerTool({ name, arguments: args }) {
      window.mockCalls.push({ name, args });
      if (name === 'get_low_poly_director_state') {
        if (args.scene_id && window.heldSceneLoads.has(args.scene_id)) {
          const held = window.heldSceneLoads.get(args.scene_id);
          held.poll = args.after_revision;
          await held.gate;
          window.releasedRevision = store.scenes.get(args.scene_id)?.head_revision;
        }
        return { structuredContent: directorStateFor(args.scene_id ?? null) };
      }
      if (name === 'get_low_poly_capabilities') return { structuredContent: { cinema: { read_timeline:true } } };
      if (name === 'get_low_poly_timeline') {
        const common = { scene_id:'cena-a', revision:'aaaa11110001', cameras:[], active_camera:null,
          camera_id:null, primary:true, source_frames:24 };
        return { structuredContent: { project:store.project,version:3,frames:21,fps:24,clips:[
          {...common,first:1,last:12,start_frame:1,end_frame:12,transition:'cut',transition_frames:0},
          {...common,first:13,last:24,start_frame:10,end_frame:21,transition:'dissolve',transition_frames:3}
        ] } };
      }
      if (name === 'get_low_poly_timeline_source') return {structuredContent:{scene:store.scenes.get(args.scene_id).scene}};
      if (name === 'list_low_poly_review_notes') {
        const items = args.note_id ? notes.filter(n => n.id === args.note_id)
          : notes.map(({ thumbnail, history, ...summary }) => summary);
        return { structuredContent: { project: store.project, version: notes.length, total: items.length, items } };
      }
      if (name === 'save_low_poly_review_note') {
        if (args.expected_version !== notes.length) return err('A fila mudou.');
        const { anchor } = args.action;
        const event = { status: 'open', author: 'mock-author', at: '2026-12-23T10:00:00Z', assignee: args.action.assignee };
        notes.push({ ...args.action, ...event, origin: {source_frame:anchor.clip === 1 ? anchor.frame+3 : anchor.frame}, anchor: { clip: null, timeline_version: null, ...anchor },
          id: args.operation_id, history: [event] });
        return { structuredContent: { note_id: args.operation_id, version: notes.length, replayed: false } };
      }
      if (name === 'list_low_poly_scene_catalog') {
        const include = Boolean(args.include_archived);
        const all = catalogItems(include);
        const offset = args.offset ?? 0;
        const limit = Math.min(args.limit ?? store.pageSize, store.pageSize);
        const slice = all.slice(offset, offset + limit);
        const next_offset = offset + slice.length < all.length ? offset + slice.length : null;
        return {
          structuredContent: {
            project: store.project,
            version: store.version,
            etag: etag(),
            total: all.length,
            archived_count: archivedCount(),
            offset,
            limit,
            next_offset,
            scenes: slice,
          },
        };
      }
      if ((name === 'approve_low_poly_scene' || name === 'rename_low_poly_scene') && store.forceCasConflictOnce) {
        store.forceCasConflictOnce = false;
        store.version++;
        store.seq++;
      }
      if (name === 'approve_low_poly_scene') {
        const entry = store.scenes.get(args.scene_id);
        if (args.expected_version !== store.version) return err('O catálogo de cenas mudou. Recarregue a lista e tente de novo.');
        if (args.approved && args.base_revision !== entry.head_revision) {
          return err('A cena recebeu outra revisão. Atualize o painel e confira a revisão antes de aprová-la.');
        }
        entry.approved_revision = args.approved ? args.base_revision : null;
        store.version++;
        store.seq++;
        return { structuredContent: catalogSummaryPayload() };
      }
      if (name === 'rename_low_poly_scene') {
        if (args.expected_version != null && args.expected_version !== store.version) {
          return err('O catálogo de cenas mudou. Recarregue a lista e tente de novo.');
        }
        const entry = store.scenes.get(args.scene_id);
        if (!entry) return err('Cena não encontrada.');
        const nextTitle = (args.title ?? '').trim() || entry.name;
        if (nextTitle !== entry.title) {
          entry.title = nextTitle;
          store.version += 1;
          store.seq += 1;
        }
        const updated = catalogItems(true).find(s => s.scene_id === entry.scene_id);
        return { structuredContent: catalogSummaryPayload({ scene: updated }) };
      }
      if (name === 'reorder_low_poly_scenes') {
        if (args.expected_version != null && args.expected_version !== store.version) {
          return err('O catálogo de cenas mudou. Recarregue a lista e tente de novo.');
        }
        const requested = args.scene_ids ?? [];
        const rest = store.order.filter(id => !requested.includes(id));
        store.order = [...requested, ...rest];
        store.version += 1;
        store.seq += 1;
        return { structuredContent: catalogSummaryPayload() };
      }
      if (name === 'archive_low_poly_scene') {
        if (args.expected_version != null && args.expected_version !== store.version) {
          return err('O catálogo de cenas mudou. Recarregue a lista e tente de novo.');
        }
        const entry = store.scenes.get(args.scene_id);
        if (!entry) return err('Cena não encontrada.');
        const nextArchived = args.archived !== false;
        if (entry.archived !== nextArchived) {
          entry.archived = nextArchived;
          if (!nextArchived) {
            store.order = [...store.order.filter(id => id !== entry.scene_id), entry.scene_id];
          }
          store.version += 1;
          store.seq += 1;
        }
        const updated = catalogItems(true).find(s => s.scene_id === entry.scene_id);
        return { structuredContent: catalogSummaryPayload({ scene: updated }) };
      }
      if (name === 'duplicate_low_poly_scene') {
        if (window.heldDuplicate) {
          await window.heldDuplicate.gate;
        }
        if (window.failDuplicateTimeoutOnce) {
          window.failDuplicateTimeoutOnce = false;
          return err('MCP error -32001: Request timed out');
        }
        const src = store.scenes.get(args.scene_id);
        if (!src) return err('Cena não encontrada.');
        const newId = src.scene_id + '-copia-' + (++store.seq);
        const newTitle = (args.title || (src.title + ' (cópia)'));
        const newRev = 'cccc3333000' + store.seq;
        const copy = {
          scene_id: newId,
          name: newId,
          title: newTitle,
          archived: false,
          head_revision: newRev,
          created_at: '2026-12-13T10:30:00Z',
          updated_at: '2026-12-13T10:30:00Z',
          revision_count: 1,
          preview: null,
          scene: baseScene(newId),
          visual_review: { status: 'ready', warnings: [] },
          camera_cards: structuredClone(src.camera_cards),
          references: [],
        };
        store.scenes.set(newId, copy);
        const idx = store.order.indexOf(src.scene_id);
        store.order.splice(idx + 1, 0, newId);
        store.version += 1;
        store.latestActiveId = newId;
        return {
          structuredContent: {
            scene_id: newId,
            revision: newRev,
            title: newTitle,
            source: { scene_id: src.scene_id, revision: args.base_revision || src.head_revision },
            catalog: catalogSummaryPayload(),
          },
        };
      }
      if (name === 'get_low_poly_appearance') {
        return { structuredContent: { scene_id: args.scene_id, revision: 'rev', appearance: { scene: 'color', future: 'ask', objects: {} }, pending: [] } };
      }
      if (name === 'get_camera_cards') {
        const entry = store.scenes.get(args.scene_id);
        return { structuredContent: { camera_cards: entry?.camera_cards ?? { version: 0, cards: [] } } };
      }
      if (name === 'get_low_poly_trajectory' || name === 'list_low_poly_trajectories') {
        return { structuredContent: { version: 0, entries: [], limit: 10 } };
      }
      if (name === 'get_low_poly_choreography') {
        return { structuredContent: {} };
      }
      return { structuredContent: {} };
    }
    getHostCapabilities() { return {}; }
    async sendMessage(payload) { window.sentMessages.push(payload); }
    async updateModelContext(payload) {
      window.contextUpdates.push(structuredClone(payload));
      window.modelContext = payload?.structuredContent;
      window.modelContextMessage = payload?.content?.[0]?.text ?? '';
    }
  }
`;

async function launchBrowser(t) {
  for (const executablePath of [process.env.LOW_POLY_CHROMIUM_PATH, undefined,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium']) {
    try {
      const browser = await chromium.launch({ executablePath, args: ['--enable-unsafe-swiftshader'] });
      t.after(() => browser.close());
      return browser;
    } catch { /* try next */ }
  }
  return undefined;
}

async function mountPanel(browser, { viewport = { width: 960, height: 900 }, initScript = '' } = {}) {
  const [template, css, bundle] = await Promise.all([
    readFile(new URL('../web/director-app.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/director-app.css', import.meta.url), 'utf8'),
    build({
      entryPoints: [fileURLToPath(new URL('../web/director-app.js', import.meta.url))],
      bundle: true,
      write: false,
      format: 'iife',
      loader: { '.glb': 'binary' },
      plugins: [{
        name: 'scene-manager-test-host',
        setup(plugin) {
          plugin.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({ path: 'mcp', namespace: 'fixture' }));
          plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: TEST_HOST_MODULE }));
        },
      }],
    }),
  ]);
  const script = initScript + '\n' + bundle.outputFiles[0].text;
  const html = template
    .replace('<!-- DIRECTOR_CSS -->', () => css)
    .replace('<!-- DIRECTOR_JS -->', () => script.replace(/<\/script/gi, '<\\/script'));
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.setContent('<iframe style="border:0;width:100vw;height:100vh"></iframe>');
  await page.locator('iframe').evaluate((node, doc) => { node.srcdoc = doc; }, html);
  const frame = page.frameLocator('iframe');
  await frame.locator('#scene-toolbar').waitFor({ state: 'visible' });
  return {
    page,
    frame,
    errors,
    evalInFrame: (fn, arg) => frame.locator('body').evaluate((_body, { code, arg }) => {
      const compiled = globalThis.eval('(' + code + ')');
      return compiled(arg);
    }, { code: fn.toString(), arg }),
  };
}

test('C1 selector, monitor pinning, non-jumping notice, per-scene reset, and 430px layout', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { page, frame, errors, evalInFrame } = await mountPanel(browser);

  await frame.locator('#scene-select').waitFor();
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-b');
  assert.equal(await frame.locator('#scene-label').textContent(), 'Cena B');
  assert.deepEqual(
    await frame.locator('#scene-select option').allTextContents(),
    ['1. Cena A', '2. Cena B'],
  );

  // Switching to Cena A pins followScene and isolates cards + trajectory references.
  await frame.locator('#scene-select').selectOption('cena-a');
  await frame.locator('#scene-label').waitFor();
  await page.waitForFunction(() => {
    const iframe = document.querySelector('iframe');
    return iframe?.contentWindow?.modelContext?.scene_id === 'cena-a';
  });
  assert.equal(await frame.locator('#scene-label').textContent(), 'Cena A');
  assert.match(await frame.locator('#quality-review').textContent(), /cena A/);
  assert.match(await frame.locator('#card-list').textContent(), /Pan cena A/);
  assert.match(await frame.locator('#reference-list').textContent(), /traj-a\.png/);
  assert.match(await frame.locator('#reference-list').textContent(), /env\.png/);

  const ctxA = await evalInFrame(() => window.modelContext);
  assert.equal(ctxA.pinned_scene_id, 'cena-a');
  assert.equal(ctxA.new_scene_requested, false);

  // External creation of Cena C while monitor is pinned to Cena A:
  // Monitor must NOT jump, selector updates, and non-jumping notice appears.
  await evalInFrame(() => {
    const s = window.mockStore;
    s.scenes.set('cena-c', {
      scene_id: 'cena-c',
      name: 'cena-c',
      title: 'Cena C',
      archived: false,
      head_revision: 'cccc33330001',
      created_at: '2026-12-13T10:20:00Z',
      updated_at: '2026-12-13T10:20:00Z',
      revision_count: 1,
      preview: null,
      scene: { name: 'cena-c', preset: 'studio', width: 640, height: 360, lighting: 'color', objects: [], cameras: [], animation: { fps: 24, frames: 24 } },
      visual_review: { status: 'ready', warnings: [] },
      camera_cards: { version: 1, cards: [] },
      references: [],
    });
    s.order.push('cena-c');
    s.latestActiveId = 'cena-c';
    s.version += 1;
    s.seq += 1;
  });

  await frame.locator('#scene-notice').waitFor({ state: 'visible' });
  assert.match(await frame.locator('#scene-notice-text').textContent(), /Nova cena no projeto: Cena C/);
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-a');
  assert.equal(await frame.locator('#scene-label').textContent(), 'Cena A');
  assert.deepEqual(
    await frame.locator('#scene-select option').allTextContents(),
    ['1. Cena A', '2. Cena B', '3. Cena C'],
  );

  // Subsequent poll while pinned must pass scene_id: 'cena-a'.
  const pinnedPolls = await evalInFrame(() =>
    window.mockCalls.filter(c => c.name === 'get_low_poly_director_state').slice(-2).map(c => c.args.scene_id));
  assert.ok(pinnedPolls.every(id => id === 'cena-a'), `expected pinned polls for cena-a, got ${JSON.stringify(pinnedPolls)}`);

  // Switching to Cena B clears Cena A's trajectory ref and warning, keeps shared env.png.
  await frame.locator('#scene-select').selectOption('cena-b');
  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id === 'cena-b');
  assert.equal(await frame.locator('#quality-review').getAttribute('data-needs-refinement'), 'false');
  assert.doesNotMatch(await frame.locator('#reference-list').textContent(), /traj-a\.png/);
  assert.match(await frame.locator('#reference-list').textContent(), /env\.png/);
  assert.match(await frame.locator('#card-list').textContent(), /Zoom cena B/);

  // 430px mobile layout must have zero horizontal overflow.
  await page.setViewportSize({ width: 430, height: 800 });
  const overflow = await evalInFrame(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, `expected no horizontal overflow at 430px, got ${overflow}`);
  assert.deepEqual(errors, []);
});

test('C1 Nova cena (palco vazio) ignores existing-scene polls and adopts newly created scene', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { page, frame, errors, evalInFrame } = await mountPanel(browser);

  await frame.locator('#scene-label').waitFor();
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-b');

  await frame.locator('#new-scene').click();
  assert.equal(await frame.locator('#stage').getAttribute('data-empty'), 'true');
  assert.equal(await frame.locator('#stage-caption').textContent(), 'Palco vazio · nova cena');
  assert.equal(await frame.locator('#scene-select').inputValue(), '__new__');
  assert.equal(await frame.locator('#duplicate-scene').isDisabled(), true);

  const ctxNew = await evalInFrame(() => window.modelContext);
  const msgNew = await evalInFrame(() => window.modelContextMessage);
  assert.equal(ctxNew.new_scene_requested, true);
  assert.equal(ctxNew.scene_id, undefined);
  assert.match(msgNew, /NOVA CENA.*compose_low_poly_scene/i);
  assert.ok(ctxNew.references.every(r => !r.scene_id), 'only project-level environment refs remain in Nova cena');

  // Force polls returning existing scene cena-b; monitor must remain empty.
  await page.waitForTimeout(1400);
  assert.equal(await frame.locator('#stage').getAttribute('data-empty'), 'true');
  assert.equal(await frame.locator('#scene-select').inputValue(), '__new__');
  assert.equal(await frame.locator('#card-list').textContent(), '');

  // Now create a genuinely new scene cena-c in the backend.
  await evalInFrame(() => {
    const s = window.mockStore;
    s.scenes.set('cena-c', {
      scene_id: 'cena-c',
      name: 'cena-c',
      title: 'Nova Ponte',
      archived: false,
      head_revision: 'cccc99990001',
      created_at: '2026-12-13T10:25:00Z',
      updated_at: '2026-12-13T10:25:00Z',
      revision_count: 1,
      preview: null,
      scene: { name: 'cena-c', preset: 'studio', width: 640, height: 360, lighting: 'color', objects: [], cameras: [], animation: { fps: 24, frames: 24 } },
      visual_review: { status: 'ready', warnings: [] },
      camera_cards: { version: 1, cards: [] },
      references: [],
    });
    s.order.push('cena-c');
    s.latestActiveId = 'cena-c';
    s.version += 1;
    s.seq += 1;
  });

  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id === 'cena-c');
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-c');
  assert.equal(await frame.locator('#scene-label').textContent(), 'Nova Ponte');
  const ctxAdopted = await evalInFrame(() => window.modelContext);
  assert.equal(ctxAdopted.new_scene_requested, false);
  assert.equal(ctxAdopted.pinned_scene_id, 'cena-c');
  assert.deepEqual(errors, []);
});

test('C1/C2 duplicate, rename (including empty reset), reorder, CAS conflict, pagination, archive/restore', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { page, frame, errors, evalInFrame } = await mountPanel(browser);

  await frame.locator('#scene-select').selectOption('cena-a');
  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id === 'cena-a');

  // Duplicate Cena A from toolbar -> opens and pins the copy.
  await frame.locator('#duplicate-scene').click();
  await page.waitForFunction(() => {
    const id = document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id;
    return typeof id === 'string' && id.startsWith('cena-a-copia-');
  });
  const copyId = await frame.locator('#scene-select').inputValue();
  assert.match(await frame.locator('#scene-label').textContent(), /Cena A \(cópia\)/);

  // Open management dialog.
  await frame.locator('#manage-scenes').click();
  await frame.locator('#scene-catalog-dialog').waitFor({ state: 'visible' });

  // Rename Cena A with CAS conflict once -> shows error & reloads catalog, then succeeds on retry.
  await evalInFrame(() => { window.mockStore.forceCasConflictOnce = true; });
  const rowA = frame.locator('.scene-catalog-item[data-scene-id="cena-a"]');
  await rowA.getByRole('button', { name: 'Renomear' }).click();
  await rowA.getByRole('textbox', { name: 'Novo título da cena' }).fill('Ponte ao entardecer');
  await rowA.getByRole('button', { name: 'Salvar título' }).click();
  await frame.locator('#scene-catalog-status').waitFor({ state: 'visible' });
  assert.match(await frame.locator('#scene-catalog-status').textContent(), /O catálogo de cenas mudou/);

  // Retry after reload with updated version.
  await rowA.getByRole('textbox', { name: 'Novo título da cena' }).fill('Ponte ao entardecer');
  await rowA.getByRole('button', { name: 'Salvar título' }).click();
  await frame.locator('#scene-catalog-status').waitFor({ state: 'visible' });
  assert.match(await frame.locator('#scene-catalog-status').textContent(), /Cena renomeada/);
  assert.equal(await rowA.locator('strong').textContent(), 'Ponte ao entardecer');

  // Empty title resets back to spec name ('cena-a').
  await rowA.getByRole('button', { name: 'Renomear' }).click();
  await rowA.getByRole('textbox', { name: 'Novo título da cena' }).fill('');
  await rowA.getByRole('button', { name: 'Salvar título' }).click();
  assert.equal(await rowA.locator('strong').textContent(), 'cena-a');

  // Reorder: move first item down.
  await rowA.getByRole('button', { name: /Mover .* para baixo/ }).click();
  const orderAfter = await frame.locator('#scene-catalog-list .scene-catalog-item').evaluateAll(
    nodes => nodes.map(n => n.dataset.sceneId));
  assert.equal(orderAfter[1], 'cena-a');

  // Pagination: force pageSize=1 and reload -> "Carregar mais" appears and loads remaining rows.
  await evalInFrame(() => { window.mockStore.pageSize = 1; });
  await frame.locator('#scene-catalog-refresh').click();
  assert.equal(await frame.locator('#scene-catalog-list .scene-catalog-item').count(), 1);
  await frame.locator('#scene-catalog-more').waitFor({ state: 'visible' });
  await frame.locator('#scene-catalog-more').click();
  await page.waitForFunction(() => document.querySelector('iframe')?.contentDocument?.querySelectorAll('#scene-catalog-list .scene-catalog-item').length === 2);
  await evalInFrame(() => { window.mockStore.pageSize = 50; });
  await frame.locator('#scene-catalog-refresh').click();
  await page.waitForFunction(() => document.querySelector('iframe')?.contentDocument?.querySelectorAll('#scene-catalog-list .scene-catalog-item').length === 3);

  // Archive Cena B, then show archived & restore.
  const rowB = frame.locator('.scene-catalog-item[data-scene-id="cena-b"]');
  await rowB.getByRole('button', { name: 'Arquivar' }).click();
  assert.equal(await frame.locator('.scene-catalog-item[data-scene-id="cena-b"]').count(), 0);
  await frame.locator('#scene-catalog-include-archived').check();
  await frame.locator('.scene-catalog-item[data-scene-id="cena-b"]').waitFor({ state: 'visible' });
  await frame.locator('.scene-catalog-item[data-scene-id="cena-b"]').getByRole('button', { name: 'Restaurar' }).click();
  assert.equal(await frame.locator('.scene-catalog-item[data-scene-id="cena-b"]').getAttribute('data-archived'), 'false');

  // Archive all active scenes -> monitor shows empty stage without falling back into archived scenes.
  await frame.locator('#scene-catalog-include-archived').uncheck();
  for (const id of [copyId, 'cena-a', 'cena-b']) {
    await frame.locator(`.scene-catalog-item[data-scene-id="${id}"]`).getByRole('button', { name: 'Arquivar' }).click();
  }
  await frame.locator('#scene-catalog-close').click();
  assert.equal(await frame.locator('#stage').getAttribute('data-empty'), 'true');
  assert.match(await frame.locator('#stage-caption').textContent(), /arquivadas/);
  assert.deepEqual(errors, []);
});

test('Draft protection blocks scene switching, Nova cena, Duplicar, and archiving current scene', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { page, frame, errors, evalInFrame } = await mountPanel(browser);

  await frame.locator('#scene-select').selectOption('cena-a');
  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id === 'cena-a');

  // Start editing a camera card draft.
  await frame.locator('#card-list').getByRole('button', { name: 'Editar' }).click();
  await frame.getByRole('textbox', { name: 'Texto do card' }).fill('Rascunho não salvo');

  const callsBefore = await evalInFrame(() => window.mockCalls.length);

  // Try switching via selector -> reverted to cena-a with protective error.
  await frame.locator('#scene-select').selectOption('cena-b');
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-a');
  assert.match(await frame.locator('#scene-status').textContent(), /card de câmera em edição/);

  // Try Nova cena and Duplicar -> blocked.
  await frame.locator('#new-scene').click();
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-a');
  await frame.locator('#duplicate-scene').click();
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-a');

  // Try archiving the currently open scene from the dialog -> blocked.
  await frame.locator('#manage-scenes').click();
  await frame.locator('.scene-catalog-item[data-scene-id="cena-a"]').getByRole('button', { name: 'Arquivar' }).click();
  assert.match(await frame.locator('#scene-catalog-status').textContent(), /card de câmera em edição/);
  await frame.locator('#scene-catalog-close').click();

  const newSceneSwitches = await evalInFrame((start) =>
    window.mockCalls.slice(start).filter(c =>
      c.name === 'duplicate_low_poly_scene'
      || c.name === 'archive_low_poly_scene'
      || (c.name === 'get_low_poly_director_state' && c.args.scene_id === 'cena-b')),
  callsBefore);
  assert.deepEqual(newSceneSwitches, [], 'no scene mutation or switch call allowed while draft is active');
  assert.equal(await frame.getByRole('textbox', { name: 'Texto do card' }).inputValue(), 'Rascunho não salvo');

  // Cancel draft -> switching to Cena B now succeeds.
  await frame.locator('#card-list').getByRole('button', { name: 'Cancelar' }).click();
  await frame.locator('#scene-select').selectOption('cena-b');
  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id === 'cena-b');
  assert.equal(await frame.locator('#scene-status').isHidden(), true);
  assert.deepEqual(errors, []);
});

test('Stale reply protection discards out-of-order scene loads and late polls', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { page, frame, errors, evalInFrame } = await mountPanel(browser);

  await frame.locator('#scene-label').waitFor();
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-b');

  // Hold Cena A load, click Cena A, then immediately click Nova cena before Cena A resolves.
  await evalInFrame(() => window.holdSceneLoad('cena-a'));
  await frame.locator('#scene-select').selectOption('cena-a');
  await frame.locator('#new-scene').click();
  assert.equal(await frame.locator('#stage').getAttribute('data-empty'), 'true');
  assert.equal(await frame.locator('#scene-select').inputValue(), '__new__');

  // Resolve stale Cena A load now -> must be ignored completely!
  await evalInFrame(() => window.releaseSceneLoad('cena-a'));
  await page.waitForTimeout(100);
  assert.equal(await frame.locator('#stage').getAttribute('data-empty'), 'true');
  assert.equal(await frame.locator('#scene-select').inputValue(), '__new__');
  assert.equal(await evalInFrame(() => window.modelContext?.scene_id), undefined);

  // Now hold Cena A again, select Cena A, then switch to Cena B before Cena A resolves.
  await evalInFrame(() => window.holdSceneLoad('cena-a'));
  await frame.locator('#scene-select').selectOption('cena-a');
  await frame.locator('#scene-select').selectOption('cena-b');
  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id === 'cena-b');

  // Release stale Cena A load -> Cena B must remain visible and pinned!
  await evalInFrame(() => window.releaseSceneLoad('cena-a'));
  await page.waitForTimeout(100);
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-b');
  assert.equal(await frame.locator('#scene-label').textContent(), 'Cena B');
  assert.equal(await evalInFrame(() => window.modelContext?.scene_id), 'cena-b');
  assert.deepEqual(errors, []);
});


test('Duplicate awaiting approval keeps selector unlocked and timeout recovers via scenes_etag poll', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { page, frame, errors, evalInFrame } = await mountPanel(browser);

  await frame.locator('#scene-select').selectOption('cena-a');
  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id === 'cena-a');

  // Hold duplicate RPC (simulating slow ChatGPT approval): status shows waiting, selector remains usable!
  await evalInFrame(() => {
    let release;
    window.heldDuplicate = { gate: new Promise(resolve => { release = resolve; }), release };
    window.failDuplicateTimeoutOnce = true;
  });
  await frame.locator('#duplicate-scene').click();
  await frame.locator('#scene-status').waitFor({ state: 'visible' });
  assert.match(await frame.locator('#scene-status').textContent(), /aguardando aprovação/i);
  assert.equal(await frame.locator('#scene-select').isDisabled(), false);
  assert.equal(await frame.locator('#new-scene').isDisabled(), false);
  assert.equal(await frame.locator('#manage-scenes').isDisabled(), false);
  assert.equal(await frame.locator('#duplicate-scene').isDisabled(), true);

  // Release held RPC with a timeout error -> panel enters monitoring mode instead of failing hard.
  await evalInFrame(() => { window.heldDuplicate.release(); });
  await page.waitForFunction(() =>
    /monitorando o catálogo/i.test(document.querySelector('iframe')?.contentDocument?.querySelector('#scene-status')?.textContent || ''));

  // A different editor publishes first. Its scene must never be adopted.
  await evalInFrame(() => {
    const s = window.mockStore;
    s.scenes.set('outra', {...s.scenes.get('cena-b'), scene_id:'outra', title:'Outra', copy_request:'0'.repeat(32)});
    s.order.push('outra');
    s.seq++;
    window.dispatchEvent(new Event('pointerdown'));
  });
  await page.waitForFunction(() => document.querySelector('iframe')?.contentDocument?.querySelector('#scene-select option[value="outra"]'));
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-a');

  // Now simulate the server finishing the duplicate asynchronously.
  await evalInFrame(() => {
    const s = window.mockStore;
    const src = s.scenes.get('cena-a');
    s.scenes.set('cena-a-copia-async', {
      scene_id: 'cena-a-copia-async',
      name: 'cena-a-copia-async',
      copy_request: window.mockCalls.find(c => c.name === 'duplicate_low_poly_scene').args.copy_request,
      title: 'Cena A (cópia)',
      archived: false,
      head_revision: 'dddd44440001',
      created_at: '2026-12-13T10:40:00Z',
      updated_at: '2026-12-13T10:40:00Z',
      revision_count: 1,
      preview: null,
      scene: { ...src.scene, name: 'cena-a-copia-async' },
      visual_review: { status: 'ready', warnings: [] },
      camera_cards: structuredClone(src.camera_cards),
      references: [],
    });
    const idx = s.order.indexOf('cena-a');
    s.order.splice(idx + 1, 0, 'cena-a-copia-async');
    s.version += 1;
    s.seq += 1;
  });

  await page.waitForFunction(() => document.querySelector('iframe')?.contentWindow?.modelContext?.scene_id === 'cena-a-copia-async');
  assert.equal(await frame.locator('#scene-select').inputValue(), 'cena-a-copia-async');
  assert.match(await frame.locator('#scene-status').textContent(), /Cena duplicada: Cena A \(cópia\)/);
  assert.deepEqual(errors, []);
});

test('the empty artwork stays off for studio scenery or a light rig alone', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { frame, evalInFrame, errors } = await mountPanel(browser);
  const scenery = { groups: [{ id: 'wall', instances: [[0,0,0]],
    parts: [{ kind: 'box', size: [2,.2,2], offset: [0,0,1], color: '#448877' }] }] };
  const light_rig = { sky_color: '#142132', fog_color: '#332211', fog_density: 0, exposure: 1,
    ambient: { sky: '#ddddff', ground: '#aaaaaa', intensity: 1 },
    lights: [{ id: 'lamp', kind: 'point', color: '#ffeeaa', intensity: 10, distance: 4, location: [0,0,2] }] };
  for (const [id, revision, content, empty] of [
    ['cena-a', 'aaaa11110002', { scenery }, false],
    ['cena-b', 'bbbb22220002', { light_rig }, false],
    ['cena-a', 'aaaa11110003', {}, true],
  ]) {
    await evalInFrame(({ id, revision, content }) => {
      const entry = window.mockStore.scenes.get(id);
      entry.head_revision = revision;
      entry.scene = { name: id, preset: 'studio', lighting: 'clay', width: 320, height: 180,
        objects: [], cameras: [], animation: { fps: 24, frames: 1 }, ...content };
    }, { id, revision, content });
    await frame.locator('#scene-select').selectOption(id);
    await frame.locator(`#revision[title="${revision}"]`).waitFor({ state: 'attached', timeout: 5000 });
    assert.equal(await frame.locator('#stage').getAttribute('data-empty'), String(empty), revision);
    assert.equal(await frame.locator('#empty-art').isVisible(), empty, revision);
  }
  assert.deepEqual(errors, []);
});

test('Proteção confirma só a revisão vista antes de abrir o catálogo, mesmo após atualização em segundo plano', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { page, frame, errors, evalInFrame } = await mountPanel(browser);
  const manage = frame.locator('#manage-scenes');
  const close = frame.locator('#scene-catalog-close');
  const row = id => frame.locator('.scene-catalog-item[data-scene-id="' + id + '"]');
  const approval = id => row(id).getByRole('button', { name: 'Aprovar e proteger' });
  const calls = () => evalInFrame(() => window.mockCalls.filter(x => x.name === 'approve_low_poly_scene').map(x => x.args));
  await frame.locator('#revision').waitFor();
  await manage.click();
  await approval('cena-b').waitFor();
  assert.equal(await approval('cena-a').isDisabled(), true);
  assert.equal(await approval('cena-b').isEnabled(), true);

  // A head race after listing must keep the original CAS argument. The server refuses it.
  await evalInFrame(() => {
    window.holdSceneLoad('cena-b');
    window.mockStore.scenes.get('cena-b').head_revision = 'bbbb33330002';
    window.mockStore.seq++;
  });
  await approval('cena-b').click();
  await row('cena-b').getByText(/confira a revisão atual no monitor/i).waitFor();
  assert.equal(await approval('cena-b').isDisabled(), true);
  assert.deepEqual(await calls(), [{project:'meu-filme', scene_id:'cena-b', base_revision:'bbbb22220001', approved:true, expected_version:1}]);
  assert.equal(await evalInFrame(() => window.mockStore.scenes.get('cena-b').approved_revision), undefined);

  // A poll can now change the renderer underneath the open dialog. Even a catalog
  // refresh cannot count as having looked at that new revision.
  await evalInFrame(() => window.releaseSceneLoad('cena-b'));
  await page.waitForFunction(() =>
    document.querySelector('iframe')?.contentDocument?.querySelector('#revision')?.title === 'bbbb33330002');
  await frame.locator('#scene-catalog-refresh').click();
  await row('cena-b').getByText(/confira a revisão atual no monitor/i).waitFor();
  assert.equal(await approval('cena-b').isDisabled(), true);
  await approval('cena-b').dispatchEvent('click');
  assert.equal((await calls()).length, 1);

  await close.click();
  await manage.click();
  await approval('cena-b').click();
  const unlock = row('cena-b').getByRole('button', {name:'Desproteger'});
  await unlock.waitFor();
  assert.equal((await calls())[1].base_revision, 'bbbb33330002');
  await unlock.click();
  await approval('cena-b').waitFor();
  assert.equal((await calls())[2].approved, false);
  assert.deepEqual(errors, []);
});

test('Desproteger usa a versão do catálogo e dispensa renderizar a cena protegida', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const {frame, errors, evalInFrame} = await mountPanel(browser);
  await frame.locator('#revision').waitFor();
  await evalInFrame(() => {
    const entry = window.mockStore.scenes.get('cena-a');
    entry.approved_revision = entry.head_revision;
  });
  await frame.locator('#manage-scenes').click();
  const row = frame.locator('.scene-catalog-item[data-scene-id="cena-a"]');
  const unlock = row.getByRole('button', {name:'Desproteger'});
  await unlock.waitFor();
  assert.match(await row.textContent(), /protegida em aaaa11110001/);
  // Advance the catalog at dispatch so a background refresh cannot consume the race.
  await evalInFrame(() => { window.mockStore.forceCasConflictOnce = true; });
  await unlock.click();
  await frame.locator('#scene-catalog-status').filter({hasText:'O catálogo de cenas mudou'}).waitFor();
  assert.equal(await evalInFrame(() => window.mockStore.scenes.get('cena-a').approved_revision), 'aaaa11110001');
  await unlock.click();
  const approve = row.getByRole('button', {name:'Aprovar e proteger'});
  await approve.waitFor();
  assert.ok(await approve.isDisabled());
  assert.deepEqual(await evalInFrame(() => window.mockCalls.filter(c => c.name==='approve_low_poly_scene').map(c=>c.args)), [
    {project:'meu-filme',scene_id:'cena-a',approved:false,expected_version:1},
    {project:'meu-filme',scene_id:'cena-a',approved:false,expected_version:2},
  ]);
  assert.deepEqual(errors, []);
});

test('Revisão por quadro mantém a origem durante um poll pendente e preserva a nota fora do contexto', async t => {
  const browser = await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const { frame, page, errors, evalInFrame } = await mountPanel(browser);
  await evalInFrame(() => {
    window.mockStore.scenes.get('cena-a').scene.scenery = {
      groups: [{ id: 'wall', instances: [[0,0,0]],
        parts: [{ kind: 'box', size: [3,.3,2], offset: [0,0,1], color: '#00cc33' }] }],
    };
  });
  await frame.locator('#scene-select').selectOption('cena-a');
  await frame.locator('#revision[title="aaaa11110001"]').waitFor();
  await evalInFrame(() => window.holdSceneLoad('cena-a'));
  await page.waitForFunction(() =>
    document.querySelector('iframe').contentWindow.heldSceneLoads.get('cena-a')?.poll === 'aaaa11110001');

  await frame.locator('#scrubber').fill('12');
  await frame.locator('#review-open').click();
  await frame.locator('#review-text').fill('Afastar a parede verde.');
  await frame.locator('#review-preserve').fill('Preservar a sombra lateral.');
  await frame.locator('#review-first').fill('5');
  await frame.locator('#review-last').fill('24');
  const picture = frame.locator('#review-picture');
  await picture.scrollIntoViewIfNeeded();
  const box = await picture.boundingBox();
  await page.mouse.move(box.x + box.width * .3, box.y + box.height * .3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .7, box.y + box.height * .7);
  await page.mouse.up();

  // Deliver a poll already sent before opening the dialog. The next revision removes the wall.
  await evalInFrame(() => {
    const scene = window.mockStore.scenes.get('cena-a');
    scene.head_revision = 'aaaa11110002';
    scene.scene = { ...scene.scene, scenery: undefined };
    window.mockStore.seq++;
    window.releaseSceneLoad('cena-a');
  });
  await page.waitForFunction(() => document.querySelector('iframe').contentWindow.releasedRevision === 'aaaa11110002');
  assert.equal(await frame.locator('#revision').getAttribute('title'), 'aaaa11110001');
  assert.equal(await frame.locator('#review-text').inputValue(), 'Afastar a parede verde.');
  await frame.locator('#review-save').click();
  await frame.locator('#review-items button').click();
  await frame.locator('#review-proof').waitFor();
  const saved = await evalInFrame(() => window.mockCalls.filter(c => c.name === 'save_low_poly_review_note'));
  assert.equal(saved.length, 1);
  const { project, action, expected_version } = saved[0].args;
  assert.equal(project, 'meu-filme');
  assert.equal(expected_version, 0);
  assert.equal(action.text, 'Afastar a parede verde.');
  assert.equal(action.preserve, 'Preservar a sombra lateral.');
  const { region, ...origin } = action.anchor;
  assert.deepEqual(origin, { scene_id: 'cena-a', revision: 'aaaa11110001', camera: null, first: 5, frame: 12, last: 24 });
  for (const [key, value] of Object.entries({ x: .3, y: .3, x2: .7, y2: .7 })) {
    assert.ok(Math.abs(region[key] - value) < .01, key);
  }
  assert.match(action.thumbnail, /^\/9j\//);
  // Check actual scenery pixels in the decoded JPEG, not just the canvas size or overlaid mark.
  const greenPixels = await frame.locator('#review-proof').evaluate(c => {
    const pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i+1] > Math.max(pixels[i], pixels[i+2]) + 20) count++;
    }
    return count;
  });
  assert.ok(greenPixels > 50, 'a miniatura deve registrar a parede verde original');
  await frame.locator('#review-close').click();
  await frame.locator('#revision[title="aaaa11110002"]').waitFor();
  const { updates, messages } = await evalInFrame(() => ({ updates: window.contextUpdates, messages: window.sentMessages }));
  assert.ok(updates.length > 0);
  assert.doesNotMatch(JSON.stringify(updates), /Afastar a parede verde|Preservar a sombra lateral/);
  assert.deepEqual(messages, []);
  assert.deepEqual(errors, []);
});

test('montagem com cena repetida fixa o trecho escolhido na dissolução', async t=>{
  const browser=await launchBrowser(t);
  if (!browser) return t.skip('Chromium indisponível');
  const {frame,evalInFrame,errors}=await mountPanel(browser);
  await frame.locator('#scene-select').selectOption('cena-a');
  await frame.locator('#revision[title="aaaa11110001"]').waitFor();
  await frame.locator('#timeline-open').click();
  await frame.locator('#timeline-seek').fill('11',{timeout:5000});
  await frame.locator('#timeline-time').filter({hasText:'q11 / 21'}).waitFor({timeout:5000});
  await frame.locator('#timeline-review').click();
  assert.equal(await frame.locator('#review-layer option').count(),2);
  await frame.locator('#review-layer').selectOption('1');
  assert.equal(await frame.locator('#review-first').getAttribute('min'),'10');
  await frame.locator('#review-text').fill('Ajustar a entrada no segundo trecho');
  await frame.locator('#review-save').click();
  await frame.locator('#review-items button').waitFor();
  const saved=await evalInFrame(()=>window.mockCalls.find(c=>c.name==='save_low_poly_review_note'));
  assert.deepEqual(saved.args.action.anchor,{clip:1,timeline_version:3,camera:null,region:null,
    scene_id:'cena-a',revision:'aaaa11110001',first:11,last:11,frame:11});
  await frame.locator('#review-close').click();
  await frame.locator('#timeline-seek').fill('2');
  await frame.locator('#timeline-time').filter({hasText:'q2 / 21'}).waitFor({timeout:5000});
  await frame.locator('#timeline-review').click();
  assert.equal(await frame.locator('#review-layer option').count(),1);
  await frame.locator('#review-items button').click();
  await frame.locator('#review-jump').click({timeout:5000});
  await frame.locator('#timeline-time').filter({hasText:'q11 / 21'}).waitFor({timeout:5000});
  assert.deepEqual(errors,[]);
});
