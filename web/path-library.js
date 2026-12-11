// Saved trajectories of the scene (up to 10): save the current route or draft, start a new one, load one back.
// Saving and loading never publish the scene; only Aplicar in the path editor does.

const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const kindLabel = { bezier: 'Curva Bézier', linear: 'Reta', autoral: 'Autoral, sem percurso' };

export function attachPathLibrary({ panel, context, call, editor }) {
  let library = { version: -1, entries: [], limit: 10 };
  let generation = 0;
  let busy = false;
  let pendingSave;
  // What the history says about the current target's initial trajectory (read-only, refreshed with the target).
  let initial = { target: null, data: null };
  let seenRevision;

  function message(text = '', error = false) {
    panel['path-library-status'].textContent = text;
    panel['path-library-status'].hidden = !text;
    panel['path-library-status'].dataset.error = String(error);
  }

  function targetLabel(target) {
    if (target === 'camera') return 'Câmera principal';
    if (target.startsWith('camera:')) return 'Câmera ' + target.slice(7);
    return target.replace(/^object:/, '');
  }

  function render() {
    const { scene_id: sceneId } = context();
    const ready = Boolean(sceneId) && !busy && editor.active;
    panel['path-library-count'].textContent = library.entries.length + '/' + library.limit;
    panel['path-library-save'].disabled = panel['path-library-new'].disabled = !ready;
    const known = initial.target === editor.target ? initial.data : null;
    panel['path-initial-load'].disabled = !ready || !known?.initial;
    panel['path-initial-authored'].disabled = !ready || !known;
    panel['path-initial-note'].textContent = !known ? 'O primeiro traço de cada alvo fica no histórico da cena.'
      : !known.initial ? 'Este alvo ainda não teve trajetória desenhada: o movimento atual já é o inicial.'
        : initialNote(known.initial);
    panel['path-library-list'].replaceChildren(...library.entries.map((entry) => {
      const item = element('li', 'path-library-item');
      item.dataset.entryId = entry.id;
      const rehearsed = editor.loadedId === entry.id && editor.pristine;
      const status = rehearsed ? 'em ensaio' : entry.check?.ok === false ? 'não cabe na cena' : entry.status;
      item.dataset.status = status;
      const head = element('div', 'path-library-head');
      head.append(element('strong', '', entry.name), element('span', 'path-library-chip', status));
      const meta = element('small', '', [targetLabel(entry.target), kindLabel[entry.kind] ?? entry.kind,
        entry.path?.aim === 'path' ? 'olhando o trajeto' : null].filter(Boolean).join(' · '));
      const actions = element('div', 'path-library-actions');
      const load = element('button', 'mini', 'Carregar');
      load.type = 'button';
      load.disabled = !ready;
      load.addEventListener('click', () => void loadEntry(entry.id));
      const remove = element('button', 'mini danger', 'Remover');
      remove.type = 'button';
      remove.disabled = !ready;
      remove.addEventListener('click', () => void removeEntry(entry));
      actions.append(load, remove);
      item.append(head, meta, actions);
      return item;
    }));
    panel['path-library-list'].hidden = !library.entries.length;
    const full = Boolean(pendingSave);
    panel['path-library-full'].hidden = !full;
    if (full) {
      const previous = panel['path-library-replace'].value;
      panel['path-library-replace'].replaceChildren(...library.entries.map((entry) => new Option(entry.name, entry.id)));
      if (library.entries.some((entry) => entry.id === previous)) panel['path-library-replace'].value = previous;
    }
  }

  function initialNote(entry) {
    const when = entry.created_at ? new Date(entry.created_at) : null;
    const time = when && !Number.isNaN(when.getTime())
      ? when.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : null;
    const keys = entry.path.keyframes.length;
    const shape = entry.path.interpolation === 'bezier' ? 'curva Bézier' : 'reta';
    const parts = ['Primeiro traço' + (time ? ' de ' + time : ''), `${keys} pontos`, shape];
    if (entry.is_current) parts.push('é o que está aplicado');
    else if (entry.check?.ok === false) parts.push('não cabe mais na cena');
    return parts.join(' · ') + '.';
  }

  // Every operation owns one ticket. Its success, error and finally blocks are all ignored after a project/scene
  // switch, so an old reply cannot paint an error or keep the new scene busy.
  function begin() {
    const current = context();
    return { ticket: ++generation, project: current.project, scene_id: current.scene_id };
  }
  function isCurrent(operation) {
    const current = context();
    return operation.ticket === generation && current.project === operation.project && current.scene_id === operation.scene_id;
  }
  async function request(name, args, operation) {
    const result = await call(name, { project: operation.project, scene_id: operation.scene_id, ...args });
    if (!isCurrent(operation)) return undefined;
    return result;
  }

  async function refresh(opening = false) {
    // Reopening the editor starts clean: a message about the previous session would describe another rehearsal.
    if (opening) message();
    const operation = begin();
    if (!operation.scene_id) { library = { version: -1, entries: [], limit: 10 }; initial = { target: null, data: null }; render(); return; }
    try {
      const result = await request('list_low_poly_trajectories', {}, operation);
      if (result) library = result;
    } catch (error) {
      if (isCurrent(operation)) message(error.message || 'Não foi possível ler os trajetos salvos.', true);
    }
    if (!isCurrent(operation)) return;
    // The list shows as soon as it arrives; the initial trajectory note follows when its own read answers.
    render();
    await readInitial(operation);
    if (isCurrent(operation) && !busy) render();
  }

  // Reads (never writes) the target's first drawn route from the scene history.
  async function readInitial(operation = begin()) {
    const target = editor.target;
    if (!target || !operation.scene_id) return;
    try {
      const result = await request('get_low_poly_initial_trajectory', { target }, operation);
      if (result && editor.target === target) initial = { target, data: result };
    } catch {
      if (isCurrent(operation)) initial = { target: null, data: null };
    }
  }

  async function loadInitial(kind) {
    const operation = begin();
    busy = true;
    render();
    try {
      await readInitial(operation);
      if (!isCurrent(operation)) return;
      const known = initial.target === editor.target ? initial.data : null;
      const entry = kind === 'initial' ? known?.initial : known?.authored;
      if (!entry) { message('Este alvo ainda não teve trajetória desenhada: o movimento atual já é o inicial.'); return; }
      if (!entry.check.ok) { message('A trajetória inicial não cabe na cena atual: ' + entry.check.problems.join(' '), true); return; }
      const refused = editor.loadEntry(entry);
      if (refused) { message(refused, true); return; }
      message(entry.check.clock_changed
        ? 'Atenção: a duração ou o ritmo da cena mudou desde o primeiro traço. Confira na Cena antes de aplicar.'
        : kind === 'initial' ? 'Trajetória inicial em ensaio. Aplicar volta a ela; Cancelar restaura a cena publicada.'
          : 'Movimento original em ensaio, sem traço. Aplicar remove o traço; Cancelar restaura a cena publicada.',
      entry.check.clock_changed);
    } catch (error) {
      if (isCurrent(operation)) message(error.message || 'Não foi possível ler a trajetória inicial.', true);
    } finally {
      if (isCurrent(operation)) { busy = false; render(); }
    }
  }

  async function save(replaceId) {
    const current = editor.currentForSave();
    if (!current) {
      message('Não há um trajeto válido para salvar: termine o traçado ou use Redesenhar.', true);
      return;
    }
    const name = panel['path-library-name'].value.trim() || 'Trajeto ' + (library.entries.length + (replaceId ? 0 : 1));
    const args = {
      name, target: current.target, base_version: library.version >= 0 ? library.version : undefined,
      ...(current.fromScene ? { from_scene: true } : { path: current.path }),
      ...(replaceId ? { replace_id: replaceId } : {}),
    };
    const operation = begin();
    busy = true;
    render();
    try {
      const result = await request('save_low_poly_trajectory', args, operation);
      if (!result) return;
      library = result;
      pendingSave = undefined;
      panel['path-library-name'].value = '';
      const what = current.source === 'aplicado' ? (current.fromScene ? 'a rota aplicada agora' : 'o rascunho')
        : current.source === 'ensaio' ? 'o trajeto em ensaio' : 'o rascunho';
      message(`“${result.saved.name}” salvo com ${what}. A cena não foi publicada.`);
    } catch (error) {
      if (!isCurrent(operation)) return;
      if (/Nada foi sobrescrito/.test(error.message || '')) {
        // The library is full: the director chooses what to replace, or removes one. Never automatic.
        pendingSave = args;
        message(error.message, true);
      } else {
        message(error.message || 'Não foi possível salvar o trajeto.', true);
      }
      busy = false;
      await refresh();
    } finally {
      if (isCurrent(operation)) { busy = false; render(); }
    }
  }

  async function loadEntry(id) {
    const operation = begin();
    busy = true;
    render();
    try {
      const result = await request('get_low_poly_saved_trajectory', { entry_id: id }, operation);
      if (!result) return;
      if (!result.check.ok) {
        message('Este trajeto não cabe na cena atual: ' + result.check.problems.join(' '), true);
        return;
      }
      const refused = editor.loadEntry(result.entry);
      if (refused) { message(refused, true); return; }
      message(result.check.clock_changed
        ? 'Atenção: a duração ou o ritmo da cena mudou desde que este trajeto foi salvo. Confira na Cena antes de aplicar.'
        : `“${result.entry.name}” em ensaio. Aplicar volta a ele; Cancelar restaura a cena publicada.`, result.check.clock_changed);
    } catch (error) {
      if (isCurrent(operation)) message(error.message || 'Não foi possível carregar o trajeto.', true);
    } finally {
      if (isCurrent(operation)) { busy = false; render(); }
    }
  }

  async function removeEntry(entry) {
    const operation = begin();
    busy = true;
    render();
    try {
      const result = await request('remove_low_poly_trajectory', { entry_id: entry.id, base_version: library.version }, operation);
      if (result) { library = result; message(`“${entry.name}” removido da lista. A cena não mudou.`); }
    } catch (error) {
      if (!isCurrent(operation)) return;
      message(error.message || 'Não foi possível remover o trajeto.', true);
      busy = false;
      await refresh();
    } finally {
      if (isCurrent(operation)) { busy = false; render(); }
    }
  }

  panel['path-library-save'].addEventListener('click', () => void save());
  panel['path-initial-load'].addEventListener('click', () => void loadInitial('initial'));
  panel['path-initial-authored'].addEventListener('click', () => void loadInitial('authored'));
  // A new target has its own initial trajectory: read it when the target changes.
  // It only reads, so it shares the current ticket instead of cancelling an operation in flight.
  const peek = () => ({ ticket: generation, ...context() });
  panel['path-target'].addEventListener('change', () => {
    if (!editor.active) return;
    const operation = peek();
    void readInitial(operation).then(() => { if (isCurrent(operation) && !busy) render(); });
  });
  panel['path-library-new'].addEventListener('click', () => { editor.fresh(); render(); });
  panel['path-library-replace-confirm'].addEventListener('click', () => {
    const id = panel['path-library-replace'].value;
    if (id) void save(id);
  });
  panel['path-library-replace-cancel'].addEventListener('click', () => { pendingSave = undefined; message(); render(); });

  return {
    refresh,
    render,
    // Poll results carry the library version: reload only when it changed elsewhere (chat, another window).
    update(state) {
      const remote = state?.saved_trajectories;
      if (remote && remote.version !== library.version && !busy && editor.active) void refresh();
      else if (state?.revision && state.revision !== seenRevision && !busy && editor.active) {
        // A new revision can be the first drawing of a target, or make the initial one current again.
        const operation = peek();
        void readInitial(operation).then(() => { if (isCurrent(operation) && !busy) render(); });
      }
      if (state?.revision) seenRevision = state.revision;
    },
    reset() { generation++; busy = false; library = { version: -1, entries: [], limit: 10 }; initial = { target: null, data: null }; pendingSave = undefined; message(); render(); },
    get library() { return library; },
  };
}
