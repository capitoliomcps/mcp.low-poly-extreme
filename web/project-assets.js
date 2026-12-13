import { createScene } from './scene.js';
import { preloadRiders } from './rider.js';

const slug = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function attachProjectAssets({ context, blocked, call, applyState }) {
  const field = name => document.getElementById('assets-' + name);
  const dialog = field('dialog');
  let session, assets = [], previewRequest = 0;
  function message(text, error = false) {
    field('status').textContent = text;
    field('status').dataset.error = String(error);
  }
  function close() {
    session = null;
    previewRequest++;
    dialog.close();
  }
  function current(s) {
    const c = context();
    return session === s && c.scope === s.scope && c.project === s.project && c.scene_id === s.scene_id && c.revision === s.revision;
  }
  function refresh() {
    const c = context();
    field('open').disabled = !c.available || !c.scene_id || !c.revision || !c.spec || !!blocked();
    if (session && (!current(session) || field('open').disabled)) close();
  }
  function choices(name, pairs) {
    field(name).replaceChildren(...pairs.map(([id, label]) => new Option(label, id)));
  }
  function validate() {
    if (!session) return;
    const name = field('name').value;
    const head = assets.find(a => a.asset_id === name);
    field('publish').textContent = head ? 'Publicar nova versão de ' + name + ' (atual v' + head.version + ')' : 'Publicar na biblioteca';
    field('publish').disabled = !field('object').value || !slug.test(name);
    const id = field('id').value;
    const duplicate = session.objects.some(o => o.id === id);
    field('id').setCustomValidity(duplicate ? 'Este ID já existe na cena.' : '');
    field('insert').disabled = !slug.test(id) || duplicate ||
      ['x','y','z'].some(k => !(Math.abs(field(k).valueAsNumber) <= 10000));
    const pin = session.objects.find(o => o.id === field('instance').value)?.project_asset;
    field('update').disabled = !pin || pin.version === Number(field('version').value);
  }
  async function preview() {
    const request = ++previewRequest;
    const s = session;
    validate();
    const canvas = field('preview');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    field('detail').textContent = 'Carregando prévia…';
    try {
      const item = await call('get_low_poly_project_asset', {
        project:s.project, asset_id:field('select').value, version:Number(field('version').value),
      });
      if (request !== previewRequest || !current(s)) return;
      const spec = {name:'biblioteca', preset:'studio', width:480, height:240, lighting:'overcast',
        appearance:s.spec.appearance, palette:s.spec.palette,
        objects:[{...item.definition, id:'item', location:[0,0,0], rotation_z:0, pitch:0, roll:0}]};
      await preloadRiders(spec);
      if (request !== previewRequest || !current(s)) return;
      const buffer = document.createElement('canvas');
      const view = createScene(buffer, spec);
      try {
        view.draw(1);
        ctx.drawImage(buffer, 0, 0);
      } finally {
        view.dispose();
        view.renderer.forceContextLoss();
      }
      field('detail').textContent = [item.definition.kind, 'v' + item.version, item.source.object_id, item.source.scene_id].join(' · ');
    } catch {
      if (request === previewRequest && current(s)) field('detail').textContent = 'Prévia indisponível. Confira a versão e os arquivos locais.';
    }
  }
  function select() {
    const asset = assets.find(a => a.asset_id === field('select').value);
    field('items').hidden = !asset;
    if (!asset) return;
    choices('version', Array.from({length:asset.version}, (_,i) => [asset.version-i, 'v'+(asset.version-i)]));
    const linked = session.objects.filter(o => o.project_asset?.asset_id === asset.asset_id);
    choices('instance', linked.map(o => [o.id, o.id + ' · v' + o.project_asset.version]));
    field('linked').hidden = !linked.length;
    field('id').value = '';
    void preview();
  }
  async function list(s, selected) {
    const result = await call('list_low_poly_project_assets', {project:s.project});
    if (!current(s)) return;
    assets = result.assets;
    choices('select', assets.map(a => [a.asset_id, a.asset_id + ' · ' + a.kind]));
    if (selected) field('select').value = selected;
    select();
    validate();
    message(assets.length ? 'Escolha uma versão. As demais cenas serão preservadas.' : 'Publique o primeiro elemento deste projeto.');
  }
  async function run(action) {
    const s = session;
    if (!s || !current(s) || s.busy) return;
    field('fields').disabled = s.busy = true;
    message('Aguarde…');
    try {
      await action(s);
    } catch (error) {
      if (current(s)) message(error.message + ' Confira a cena e a biblioteca antes de repetir.', true);
    } finally {
      if (current(s)) field('fields').disabled = s.busy = false;
    }
  }
  field('open').onclick = () => {
    const c = context();
    session = {...c, objects:c.spec.objects ?? []};
    assets = [];
    choices('object',session.objects.map(o => [o.id, o.id+' · '+o.kind]));
    field('items').hidden = true;
    field('name').value = '';
    for (const k of ['x','y','z']) field(k).value = 0;
    validate();
    dialog.showModal();
    void run(list);
  };
  field('close').onclick = close;
  dialog.oncancel = close;
  dialog.oninput = validate;
  field('id').onchange = () => field('id').reportValidity();
  field('select').onchange = select;
  field('version').onchange = preview;
  field('instance').onchange = validate;
  field('publish').onclick = () => run(async s => {
    const asset_id = field('name').value;
    const published = await call('publish_low_poly_project_asset', {
      project:s.project, scene_id:s.scene_id, revision:s.revision, object_id:field('object').value,
      asset_id, expected_version:assets.find(a => a.asset_id === asset_id)?.version,
    });
    if (!current(s)) return;
    await list(s, asset_id);
    if (current(s)) message(asset_id + ' · v' + published.version + ' disponível neste projeto.');
  });
  function apply(insert) {
    return run(async s => {
      const args = {project:s.project, scene_id:s.scene_id, base_revision:s.revision,
        object_id:field(insert ? 'id' : 'instance').value, version:Number(field('version').value)};
      if (insert) {
        args.asset_id = field('select').value;
        args.location = ['x','y','z'].map(k => field(k).valueAsNumber);
      }
      await call(insert ? 'insert_low_poly_project_asset' : 'update_low_poly_project_instance', args);
      if (!current(s)) return;
      const state = await call('get_low_poly_director_state', {project:s.project, scene_id:s.scene_id, panel_format:true});
      if (!current(s)) return;
      close();
      await applyState(state);
    });
  }
  field('insert').onclick = () => apply(true);
  field('update').onclick = () => apply(false);
  return { refresh, close };
}
