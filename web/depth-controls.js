// Temporary viewing modes and a separate metric-depth export. Nothing here publishes scene edits.
const DEFAULTS = Object.freeze({ near: .06, far: 210, invert: false, glass: 'surface' });
const MODES = ['color', 'clay', 'depth'];
const scopeKey = ({ project, scene_id, revision }) => JSON.stringify([project, scene_id, revision]);
const sceneKey = ({ project, scene_id }) => JSON.stringify([project, scene_id]);
const distance = value => Number(value).toLocaleString('pt-BR', { maximumFractionDigits: 2 });

function valid(settings) {
  return Number.isFinite(settings.near) && Number.isFinite(settings.far) && settings.near >= .06 && settings.near < settings.far && settings.far <= 210
    && typeof settings.invert === 'boolean' && ['surface', 'ignore'].includes(settings.glass);
}

export function attachDepthControls({ panel, context, call, getViewer, download, canDownload = () => false, onBusy }) {
  let mode = 'color';
  let settings = { ...DEFAULTS };
  let shown;
  let shownScene;
  let dirty = false;
  let invalid = false;
  let connected = false;
  let busy = false;
  let downloading = false;
  let generation = 0;
  let stopped = false;
  let lastViewer;
  let applied;
  let exported;
  const listeners = new AbortController();

  function current() {
    const active = context();
    return Boolean(shown && active.project && active.scene_id && active.revision && scopeKey(active) === shown);
  }

  function message(text = '', error = false) {
    panel['depth-status'].textContent = text;
    panel['depth-status'].hidden = !text;
    panel['depth-status'].dataset.error = String(error);
  }

  function setBusy(next) {
    if (busy === next) return;
    busy = next;
    onBusy?.(next);
  }

  function fields() {
    panel['depth-near'].value = settings.near;
    panel['depth-far'].value = settings.far;
    panel['depth-invert'].checked = settings.invert;
    panel['depth-glass'].value = settings.glass;
  }

  function clearExport() {
    exported = undefined;
    downloading = false;
    panel['depth-location'].textContent = '';
    panel['depth-location'].hidden = true;
    panel['depth-download'].hidden = true;
  }

  function capable() {
    const view = getViewer();
    return current() && view && typeof view.setViewMode === 'function' && typeof view.setDepthSettings === 'function';
  }

  function apply() {
    if (stopped || !capable()) return;
    const view = getViewer();
    const signature = JSON.stringify([mode, settings]);
    if (view === lastViewer && signature === applied) return;
    try {
      view.setDepthSettings({ ...settings });
      view.setViewMode(mode);
      lastViewer = view;
      applied = signature;
    } catch (error) {
      message('Não foi possível mudar a visualização. ' + error.message, true);
    }
  }

  function render() {
    const available = Boolean(capable());
    for (const name of MODES) {
      panel['view-' + name].disabled = !available;
      panel['view-' + name].setAttribute('aria-pressed', String(mode === name));
    }
    panel['depth-fields'].disabled = !available;
    const active = context();
    panel['depth-export'].disabled = !connected || !available || busy || invalid || Boolean(active.pathEditing || active.exporting);
    panel['depth-export'].textContent = busy ? 'Gerando profundidade…' : 'Exportar profundidade';
    panel['depth-export'].setAttribute('aria-busy', String(busy));
    panel['depth-download'].hidden = !exported?.download || !download || !canDownload();
    panel['depth-download'].disabled = downloading || !current();
    panel['depth-mode-note'].hidden = mode !== 'depth';
    panel['depth-mode-note'].textContent = 'Profundidade · ' + distance(settings.near) + '–' + distance(settings.far) + ' m · '
      + (settings.invert ? 'perto preto, longe branco' : 'perto branco, longe preto');
    panel['depth-scale'].style.setProperty('--depth-near-tone', settings.invert ? '#080808' : '#f4f4f4');
    panel['depth-scale'].style.setProperty('--depth-far-tone', settings.invert ? '#f4f4f4' : '#080808');
    panel['depth-scale-near'].textContent = distance(settings.near) + ' m';
    panel['depth-scale-far'].textContent = distance(settings.far) + ' m';
    panel['depth-near'].setAttribute('aria-invalid', String(invalid));
    panel['depth-far'].setAttribute('aria-invalid', String(invalid));
  }

  function readFields() {
    const next = { near: panel['depth-near'].valueAsNumber, far: panel['depth-far'].valueAsNumber,
      invert: panel['depth-invert'].checked, glass: panel['depth-glass'].value };
    if (!valid(next)) {
      invalid = true;
      message('Use distâncias entre 0,06 e 210 m, com Perto menor que Longe.', true);
      render();
      return;
    }
    invalid = false;
    dirty = true;
    settings = next;
    message();
    apply();
    render();
  }

  for (const next of MODES) panel['view-' + next].addEventListener('click', () => {
    if (stopped || !capable()) return;
    mode = next;
    apply();
    render();
  }, { signal: listeners.signal });
  for (const key of ['depth-near', 'depth-far']) panel[key].addEventListener('input', readFields, { signal: listeners.signal });
  for (const key of ['depth-invert', 'depth-glass']) panel[key].addEventListener('change', readFields, { signal: listeners.signal });

  panel['depth-export'].addEventListener('click', async () => {
    if (stopped || panel['depth-export'].disabled || !current()) return;
    const selected = { ...context() };
    const configuration = { ...settings };
    const token = generation;
    clearExport();
    setBusy(true);
    message('Gerando PNG de profundidade… Você pode continuar no monitor.');
    render();
    try {
      const result = await call('export_low_poly_depth', {
        project: selected.project, scene_id: selected.scene_id, revision: selected.revision, video: false, frame: 1, ...configuration,
      });
      if (stopped || token !== generation || !current() || scopeKey(context()) !== scopeKey(selected)) return;
      if ((result.project && result.project !== selected.project) || (result.scene_id && result.scene_id !== selected.scene_id)
        || (result.revision && result.revision !== selected.revision)) throw new Error('A exportação pertence a outra revisão.');
      const images = Object.values(result.artifacts ?? {}).filter(file => file && typeof file.path === 'string'
        && (file.mimeType === 'image/png' || /\.png$/i.test(file.path)));
      const png = images.find(file => /(?:[-_]16|16[-_]bit)\.png$/i.test(file.path)) ?? images[0];
      if (!png) throw new Error('O arquivo PNG de profundidade não foi confirmado.');
      exported = { download: result.download, scope: scopeKey(selected) };
      message('PNG de profundidade pronto · quadro 1 · ' + distance(configuration.near) + '–' + distance(configuration.far) + ' m. A aparência da cena foi preservada.');
      panel['depth-location'].textContent = 'Salvo em ' + png.path;
      panel['depth-location'].hidden = false;
    } catch (error) {
      if (!stopped && token === generation && current() && scopeKey(context()) === scopeKey(selected)) {
        message('Não foi possível exportar a profundidade. ' + error.message, true);
      }
    } finally {
      if (!stopped && token === generation) { setBusy(false); render(); }
    }
  }, { signal: listeners.signal });

  panel['depth-download'].addEventListener('click', async () => {
    if (!download || !exported?.download || !current() || exported.scope !== scopeKey(context()) || downloading) return;
    const token = generation;
    const file = exported.download;
    downloading = true;
    render();
    try { await download(file); }
    catch (error) { if (!stopped && token === generation) message('Não foi possível baixar a profundidade. ' + error.message, true); }
    finally { if (!stopped && token === generation) { downloading = false; render(); } }
  }, { signal: listeners.signal });

  fields();
  render();
  return {
    update(state) {
      if (stopped || !state.scene) return;
      const next = { project: state.project ?? context().project, scene_id: state.scene_id, revision: state.revision };
      const nextScene = sceneKey(next);
      const newScene = nextScene !== shownScene;
      if (scopeKey(next) !== shown) {
        generation += 1;
        setBusy(false);
        clearExport();
        message();
      }
      if (newScene || !dirty) {
        const supplied = { ...DEFAULTS, ...(state.scene.depth ?? {}) };
        settings = { near: supplied.near, far: supplied.far, invert: supplied.invert, glass: supplied.glass };
        if (!valid(settings)) settings = { ...DEFAULTS };
        invalid = false;
        fields();
      }
      if (newScene) {
        mode = MODES.includes(state.scene.depth?.mode) ? state.scene.depth.mode : 'color';
        dirty = false;
      }
      shownScene = nextScene;
      shown = scopeKey(next);
      apply();
      render();
    },
    refresh(online = connected) { connected = online; if (!stopped) { apply(); render(); } },
    apply,
    reset() {
      generation += 1;
      mode = 'color'; settings = { ...DEFAULTS };
      shown = shownScene = lastViewer = applied = undefined;
      dirty = invalid = false;
      setBusy(false);
      clearExport(); message(); fields(); render();
    },
    dispose() { stopped = true; generation += 1; listeners.abort(); },
    get busy() { return busy; },
  };
}
