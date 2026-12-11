export function attachAppearanceControls({ panel, context, call, onResult }) {
  let appearance;
  let pending = [];
  let selectedRequest;
  let connected = false;
  let busy = false;
  let generation = 0;
  let stopped = false;
  let objectSignature;
  let requestSignature;
  let shownScene;
  let shownRevision;

  function message(text = '', error = false) {
    panel['appearance-status'].textContent = text;
    panel['appearance-status'].hidden = !text;
    panel['appearance-status'].dataset.error = String(error);
  }

  function activeRequest() {
    return pending.find(request => request.request_id === selectedRequest) || pending[0];
  }

  function render() {
    const current = context();
    const canEdit = connected && !busy && !pending.length && Boolean(appearance && current.scene_id && current.base_revision)
      && shownScene === current.scene_id && shownRevision === current.base_revision;
    panel['appearance-controls'].disabled = !canEdit;
    panel['scene-clay'].setAttribute('aria-pressed', String(appearance?.scene_mode === 'clay'));
    panel['scene-color'].setAttribute('aria-pressed', String(appearance?.scene_mode === 'color'));
    panel['appearance-future'].value = appearance?.future_items || 'ask';
    const objects = appearance?.objects || [];
    const signature = JSON.stringify(objects.map(object => [object.id, object.appearance]));
    if (signature !== objectSignature) {
      const previous = panel['appearance-object'].value;
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = 'Selecione um elemento';
      panel['appearance-object'].replaceChildren(empty, ...objects.map(object => {
        const option = document.createElement('option');
        option.value = object.id;
        option.textContent = object.id.replace(/[-_]+/g, ' ');
        return option;
      }));
      if (objects.some(object => object.id === previous)) panel['appearance-object'].value = previous;
      objectSignature = signature;
    }
    const selected = objects.find(object => object.id === panel['appearance-object'].value);
    panel['appearance-object-mode'].disabled = !canEdit || !selected;
    panel['appearance-object-mode'].value = selected?.appearance || 'inherit';

    const request = activeRequest();
    selectedRequest = request?.request_id;
    panel['appearance-pending'].hidden = !request;
    const choices = panel['appearance-request'];
    const nextSignature = JSON.stringify(pending.map(item => item.request_id));
    if (nextSignature !== requestSignature) {
      choices.replaceChildren(...pending.map(item => {
        const option = document.createElement('option');
        option.value = item.request_id;
        option.textContent = (item.objects || []).map(object => object.id.replace(/[-_]+/g, ' ')).join(', ');
        return option;
      }));
      requestSignature = nextSignature;
    }
    choices.hidden = pending.length < 2;
    choices.disabled = !connected || busy;
    if (selectedRequest) choices.value = selectedRequest;
    const id = request?.unresolved?.[0];
    panel['appearance-question'].textContent = id
      ? 'Como deve ficar “' + id.replace(/[-_]+/g, ' ') + '”?' + (request.unresolved.length > 1 ? ' Restam ' + request.unresolved.length + ' elementos.' : '')
      : request?.question || '';
    for (const name of ['pending-clay', 'pending-color', 'pending-all-clay', 'pending-all-color']) {
      panel[name].disabled = !connected || busy || !request || !id;
    }
    panel['pending-cancel'].disabled = !connected || busy || !request;
    panel['pending-retry'].hidden = !request || Boolean(id);
    panel['pending-retry'].disabled = !connected || busy || !request || Boolean(id);
  }

  async function change(arguments_, request) {
    if (busy || !connected) return;
    const selected = { ...context() };
    if (!selected.project || (!request && (!selected.scene_id || !selected.base_revision))) return;
    const currentGeneration = generation;
    busy = true;
    message('Aplicando aparência…');
    render();
    try {
      const result = await call(request ? 'resolve_low_poly_appearance' : 'set_low_poly_appearance', request
        ? { project: selected.project, request_id: request.request_id, ...arguments_ }
        : { ...selected, ...arguments_ });
      if (stopped || generation !== currentGeneration) return;
      if (result.status === 'revision_conflict') {
        if (context().scene_id === selected.scene_id) {
          await onResult(result);
          message('Outra edição foi salva. Confira a revisão atual e escolha a aparência novamente.', true);
        }
        return;
      }
      const visible = context();
      if (visible.scene_id !== selected.scene_id || (visible.base_revision !== selected.base_revision && visible.base_revision !== result.revision)) {
        message('Escolha salva. A prévia continua na cena e na revisão que você está usando.');
        return;
      }
      await onResult(result);
      if (generation !== currentGeneration) return;
      message(result.status === 'needs_appearance_choice' ? 'Escolha salva. Falta definir os próximos elementos.'
        : result.status === 'cancelled' ? 'Inserção cancelada.' : 'Aparência salva.');
    } catch (error) {
      if (!stopped && generation === currentGeneration) message(/Internal Server Error|RuntimeException|INVALID_ARGUMENT/i.test(error.message)
        ? 'Falha ao confirmar a alteração. Confira a revisão atual antes de tentar novamente.' : error.message, true);
    } finally {
      if (generation === currentGeneration) {
        busy = false;
        render();
      }
    }
  }

  for (const mode of ['clay', 'color']) {
    panel['scene-' + mode].addEventListener('click', () => void change({ scene_mode: mode }));
    panel['all-' + mode].addEventListener('click', () => void change({ all_mode: mode }));
    panel['pending-' + mode].addEventListener('click', () => {
      const request = activeRequest();
      const id = request?.unresolved?.[0];
      if (id) void change({ object_modes: { [id]: mode } }, request);
    });
    panel['pending-all-' + mode].addEventListener('click', () => {
      const request = activeRequest();
      if (request) void change({ all_mode: mode }, request);
    });
  }
  panel['appearance-object'].addEventListener('change', render);
  panel['pending-cancel'].addEventListener('click', () => {
    const request = activeRequest();
    if (request) void change({ cancel: true }, request);
  });
  panel['pending-retry'].addEventListener('click', () => {
    const request = activeRequest();
    if (request && !request.unresolved?.length) void change({}, request);
  });
  panel['appearance-object-mode'].addEventListener('change', () => {
    const id = panel['appearance-object'].value;
    const mode = panel['appearance-object-mode'].value;
    if (id) void change({ object_modes: { [id]: mode === 'inherit' ? null : mode } });
  });
  panel['appearance-future'].addEventListener('change', () => void change({ future_items: panel['appearance-future'].value }));
  panel['appearance-request'].addEventListener('change', () => {
    selectedRequest = panel['appearance-request'].value;
    render();
  });

  return {
    refresh(online = connected) { connected = online; render(); },
    update(state) {
      if (Object.hasOwn(state, 'appearance')) {
        appearance = state.appearance;
        shownScene = state.scene_id;
        shownRevision = state.revision;
      }
      if (Array.isArray(state.pending_appearance)) pending = state.pending_appearance;
      render();
    },
    reset() {
      generation += 1;
      appearance = undefined;
      shownScene = shownRevision = undefined;
      pending = [];
      busy = false;
      selectedRequest = undefined;
      message();
      render();
    },
    dispose() { stopped = true; generation += 1; },
    get summary() { return appearance ? { scene_mode: appearance.scene_mode, future_items: appearance.future_items } : undefined; },
  };
}
