// Camera movement cards: suggestions from the library, timed cards for the prompt and the monitor overlay.

const pad = (number) => String(number).padStart(2, '0');

export function timecode(seconds) {
  const centiseconds = Math.max(0, Math.round(seconds * 100));
  return pad(Math.floor(centiseconds / 6000)) + ':' + pad(Math.floor(centiseconds / 100) % 60) + '.' + pad(centiseconds % 100);
}

const decimal = (value) => Number(value).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const parseSeconds = (text) => Number(String(text).trim().replace(',', '.'));

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// The recessed quote with a bar, as in the director's reference card.
export function quote(text, className = '') {
  const block = element('blockquote', 'camera-quote' + (className ? ' ' + className : ''));
  block.lang = 'pt-BR';
  block.append(element('span', 'quote-mark open', '“'), element('span', 'quote-text', text), element('span', 'quote-mark close', '”'));
  return block;
}

export function activeCards(cards, seconds) {
  return cards.filter((card) => card.enabled && seconds >= card.start - 1e-6 && seconds < card.end - 1e-6);
}

// What the monitor shows for a card; any change here must refresh the overlay.
export function overlaySignature(cards) {
  return cards.map((card) => [card.id, card.text, card.start, card.end].join('␟')).join('␞');
}

export function attachCameraCards({ panel, context, call, seek, onChange }) {
  let deck = { version: 0, cards: [] };
  let sceneId;
  let sceneProject;
  let editing;
  // Typed but unsaved edits, by card id. `version` is the deck version the form was opened on, so a save
  // can never silently replace a change that arrived from the chat in the meantime.
  const drafts = new Map();
  let busy = false;
  let connected = false;
  let lastSeconds = 0;
  let shownOverlay;
  let marksSignature;
  let generation = 0;
  let shownContext;

  function requestContext() {
    return { ...context(), generation };
  }

  function isCurrent(current) {
    const next = context();
    return current.generation === generation && current.project === next.project &&
      current.scene_id === next.scene_id && current.revision === next.revision;
  }

  function message(text = '', error = false) {
    panel['cards-status'].textContent = text;
    panel['cards-status'].hidden = !text;
    panel['cards-status'].dataset.error = String(error);
  }

  function timing() {
    const { frames = 1, fps = 24 } = context();
    return { duration: frames / fps, last: Math.max((frames - 1) / fps, 1 / fps), now: lastSeconds };
  }

  function canEdit() {
    const current = context();
    const matches = shownContext === JSON.stringify([current.project, current.scene_id, current.revision]);
    return connected && !busy && matches && Boolean(current.project && current.scene_id);
  }

  // Enables or disables controls in place. Rebuilding the list here would throw away a draft being typed.
  function refreshAvailability() {
    const ready = canEdit();
    const current = context();
    for (const node of panel['move-form'].querySelectorAll('input,button')) node.disabled = !ready;
    for (const node of panel['suggestion-list'].querySelectorAll('button')) node.disabled = !ready;
    for (const node of panel['card-list'].querySelectorAll('[data-needs-connection]')) node.disabled = !ready;
    panel['prompt-preview-toggle'].disabled = !ready || !current.revision;
  }

  async function refreshDeck(current) {
    try {
      const fresh = await call('get_camera_cards', { project: current.project, scene_id: current.scene_id });
      if (fresh?.camera_cards && isCurrent(current)) deck = fresh.camera_cards;
    } catch { /* keep the list on screen */ }
  }

  async function mutate(name, args, success, { baseVersion = deck.version, closes } = {}) {
    const current = requestContext();
    if (!canEdit()) return false;
    busy = true;
    refreshAvailability();
    try {
      const result = await call(name, { project: current.project, scene_id: current.scene_id, base_version: baseVersion, ...args });
      if (!isCurrent(current)) return false;
      if (result?.camera_cards) deck = result.camera_cards;
      if (closes) {
        drafts.delete(closes);
        if (editing === closes) editing = undefined;
      }
      message(success);
      onChange?.(deck);
      return true;
    } catch (error) {
      if (!isCurrent(current)) return false;
      await refreshDeck(current);
      if (!isCurrent(current)) return false;
      const draft = closes && drafts.get(closes);
      if (draft && /mudaram/.test(error.message || '')) {
        // Keep what the director typed; the next save is a conscious overwrite of the newer version.
        draft.version = deck.version;
        message('Este card mudou fora do painel enquanto você editava. Seu texto continua no formulário: salve de novo para substituir ou cancele para ver a versão atual.', true);
      } else {
        message(error.message || 'Não foi possível alterar o card.', true);
      }
      return false;
    } finally {
      if (isCurrent(current)) {
        busy = false;
        render();
      }
    }
  }

  function timeField(label, value, name, draft) {
    const wrapper = element('label', 'card-time-field');
    wrapper.append(element('span', '', label));
    const input = element('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.name = name;
    input.value = value;
    input.setAttribute('aria-label', label + ' em segundos');
    input.addEventListener('input', () => { draft[name] = input.value; });
    const now = element('button', 'mini', 'agora');
    now.type = 'button';
    now.title = 'Usar o tempo atual do monitor';
    now.addEventListener('click', () => { input.value = draft[name] = decimal(timing().now); });
    wrapper.append(input, element('small', '', 's'), now);
    return wrapper;
  }

  function editor(card) {
    if (!drafts.has(card.id)) {
      drafts.set(card.id, { text: card.text, start: decimal(card.start), end: decimal(card.end), version: deck.version });
    }
    const draft = drafts.get(card.id);
    const form = element('form', 'card-editor');
    const text = element('textarea');
    text.name = 'text';
    text.rows = 4;
    text.maxLength = 600;
    text.value = draft.text;
    text.setAttribute('aria-label', 'Texto do card');
    text.addEventListener('input', () => { draft.text = text.value; });
    const times = element('div', 'card-times');
    times.append(timeField('Início', draft.start, 'start', draft), timeField('Fim', draft.end, 'end', draft));
    const actions = element('div', 'card-actions');
    const cancel = element('button', 'secondary-button', 'Cancelar');
    cancel.type = 'button';
    cancel.addEventListener('click', () => { drafts.delete(card.id); editing = undefined; render(); });
    const save = element('button', 'secondary-button primary', 'Salvar');
    save.type = 'submit';
    save.dataset.needsConnection = '';
    save.disabled = !canEdit();
    actions.append(cancel, save);
    form.append(text, times, actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const start = parseSeconds(draft.start);
      const end = parseSeconds(draft.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) {
        message('Use números em segundos, como 1,5.', true);
        return;
      }
      void mutate('update_camera_card', { card_id: card.id, text: draft.text, start, end }, 'Card atualizado.',
        { baseVersion: draft.version, closes: card.id });
    });
    queueMicrotask(() => { if (!form.contains(document.activeElement)) text.focus(); });
    return form;
  }

  function timeLabel(card) {
    return timecode(card.start) + ' – ' + timecode(card.end);
  }

  function cardItem(card) {
    const item = element('li', 'camera-card');
    item.dataset.cardId = card.id;
    item.dataset.enabled = String(card.enabled);
    item.dataset.active = String(card.enabled && lastSeconds >= card.start && lastSeconds < card.end);
    const head = element('div', 'card-head');
    const time = element('button', 'card-time', timeLabel(card));
    time.type = 'button';
    time.title = 'Ir para o início do card';
    time.addEventListener('click', () => seek(card.start));
    const include = element('label', 'card-include');
    const check = element('input');
    check.type = 'checkbox';
    check.checked = card.enabled;
    check.dataset.needsConnection = '';
    check.disabled = !canEdit();
    check.addEventListener('change', () => void mutate('update_camera_card', { card_id: card.id, enabled: check.checked },
      check.checked ? 'Card incluído no prompt.' : 'Card fora do prompt. Ele continua aqui para voltar quando quiser.'));
    include.append(check, element('span', '', 'No prompt'));
    head.append(time, include);
    if (card.outside_duration) head.append(element('span', 'card-warning', 'passa do fim da cena'));
    item.append(head);
    if (editing === card.id) {
      item.append(editor(card));
      return item;
    }
    item.append(quote(card.text));
    const actions = element('div', 'card-actions');
    const edit = element('button', 'mini', 'Editar');
    edit.type = 'button';
    edit.dataset.needsConnection = '';
    edit.disabled = !canEdit();
    edit.addEventListener('click', () => { editing = card.id; render(); });
    const remove = element('button', 'mini danger', 'Retirar');
    remove.type = 'button';
    remove.dataset.needsConnection = '';
    remove.disabled = !canEdit();
    remove.addEventListener('click', () => void mutate('remove_camera_card', { card_id: card.id }, 'Card retirado.',
      { closes: card.id }));
    actions.append(edit, remove);
    item.append(actions);
    return item;
  }

  function suggestionItem(suggestion) {
    const item = element('li', 'camera-suggestion');
    item.append(element('p', 'suggestion-title', 'Sugestão de movimento:'), quote(suggestion.text));
    item.append(element('p', 'suggestion-meta', suggestion.name + (suggestion.secondary_name ? ' + ' + suggestion.secondary_name : '')));
    const add = element('button', 'secondary-button', 'Adicionar ao prompt');
    add.type = 'button';
    add.disabled = !canEdit();
    add.addEventListener('click', async () => {
      const { duration, now } = timing();
      const start = Math.min(now, Math.max(0, duration - 0.5));
      const end = Math.min(duration, start + Math.max(1, Math.min(3, duration - start)));
      const added = await mutate('add_camera_card', {
        text: suggestion.text, start: Number(start.toFixed(2)), end: Number(end.toFixed(2)),
        move_id: suggestion.move_id, secondary_move_id: suggestion.secondary_move_id,
      }, 'Card adicionado em ' + timecode(start) + '. Ajuste início e fim em Editar.');
      if (added) {
        panel['suggestion-list'].replaceChildren();
        panel['suggestion-list'].hidden = true;
      }
    });
    item.append(add);
    return item;
  }

  async function requestSuggestion(event) {
    event.preventDefault();
    const description = panel['move-description'].value.trim();
    if (description.length < 2 || !canEdit()) return;
    const current = requestContext();
    const subject = panel['move-subject'].value.trim();
    busy = true;
    refreshAvailability();
    message('Procurando na biblioteca…');
    try {
      const result = await call('suggest_camera_movement', { description, ...(subject ? { subject } : {}), limit: 2 });
      if (!isCurrent(current)) return;
      const list = result?.suggestions ?? [];
      panel['suggestion-list'].replaceChildren(...list.map(suggestionItem));
      panel['suggestion-list'].hidden = !list.length;
      message(list.length ? '' : (result?.note || 'Nada encontrado. Descreva com outras palavras.'), !list.length);
    } catch (error) {
      if (isCurrent(current)) message(error.message || 'A biblioteca não respondeu.', true);
    } finally {
      if (isCurrent(current)) {
        busy = false;
        refreshAvailability();
      }
    }
  }

  function renderMarks() {
    const { last } = timing();
    const signature = JSON.stringify([last, deck.cards.map((c) => [c.id, c.start, c.end, c.enabled, c.text])]);
    if (signature === marksSignature) return;
    marksSignature = signature;
    panel['card-marks'].replaceChildren(...deck.cards.map((card) => {
      const mark = element('span', 'card-mark');
      mark.dataset.enabled = String(card.enabled);
      const left = Math.min(card.start / last, 1) * 100;
      const right = Math.min(card.end / last, 1) * 100;
      mark.style.left = left + '%';
      mark.style.width = Math.max(right - left, 0.8) + '%';
      mark.title = timeLabel(card) + ' · ' + card.text;
      return mark;
    }));
  }

  function renderOverlay() {
    const active = activeCards(deck.cards, lastSeconds);
    const signature = overlaySignature(active);
    if (signature === shownOverlay) return;
    shownOverlay = signature;
    panel['card-overlay'].replaceChildren(...active.map((card) => {
      const box = element('div', 'overlay-card');
      box.append(element('span', 'overlay-time', timeLabel(card)), quote(card.text, 'compact'));
      return box;
    }));
    panel['card-overlay'].hidden = !active.length;
  }

  function render() {
    const current = context();
    panel['cards-count'].textContent = deck.cards.length ? deck.cards.filter((c) => c.enabled).length + '/' + deck.cards.length : '';
    panel['cards-count'].hidden = !deck.cards.length;
    if (editing && !deck.cards.some((card) => card.id === editing)) {
      drafts.delete(editing);
      editing = undefined;
      message('O card que você editava foi retirado fora do painel.', true);
    }
    // The open form keeps its DOM (focus, caret, typed text); only the other cards are rebuilt.
    const openForm = editing && panel['card-list'].querySelector(`[data-card-id="${editing}"] .card-editor`)?.closest('li');
    panel['card-list'].replaceChildren(...deck.cards.map((card) => {
      if (card.id === editing && openForm) {
        openForm.querySelector('.card-time').textContent = timeLabel(card);
        return openForm;
      }
      return cardItem(card);
    }));
    panel['card-list'].hidden = !deck.cards.length;
    panel['cards-empty'].hidden = Boolean(deck.cards.length) || !current.scene_id;
    refreshAvailability();
    renderMarks();
    renderOverlay();
  }

  async function togglePrompt() {
    if (!canEdit()) return;
    const current = requestContext();
    const preview = panel['prompt-preview'];
    if (!preview.hidden) {
      preview.hidden = true;
      panel['prompt-preview-toggle'].textContent = 'Ver prompt.txt';
      return;
    }
    try {
      const result = await call('export_camera_prompt', { project: current.project, scene_id: current.scene_id, revision: current.revision });
      if (!isCurrent(current)) return;
      preview.textContent = result?.prompt_text ?? '';
      preview.hidden = false;
      panel['prompt-preview-toggle'].textContent = 'Ocultar prompt.txt';
      message('prompt.txt gravado com a revisão ' + current.revision.slice(0, 7) + '.');
    } catch (error) {
      if (isCurrent(current)) message(error.message || 'Não foi possível gerar o prompt.txt.', true);
    }
  }

  // Remember whether the director keeps the panel open; storage can be missing in some hosts.
  try {
    const saved = localStorage.getItem('lowPolyCardsOpen');
    if (saved !== null) panel['cards-panel'].open = saved === 'true';
  } catch { /* the panel stays open */ }
  panel['cards-panel'].addEventListener('toggle', () => {
    try { localStorage.setItem('lowPolyCardsOpen', String(panel['cards-panel'].open)); } catch { /* not persisted */ }
  });
  panel['move-form'].addEventListener('submit', (event) => void requestSuggestion(event));
  panel['prompt-preview-toggle'].addEventListener('click', () => void togglePrompt());

  return {
    get deck() { return deck; },
    get drafts() { return drafts; },
    setConnected(value) {
      // Called on every control refresh (exports, polling); a repeated value must not touch the forms.
      if (connected === value) {
        refreshAvailability();
        return;
      }
      connected = value;
      refreshAvailability();
    },
    update(state) {
      if (!state) return;
      const current = context();
      const nextContext = JSON.stringify([state.project ?? current.project, state.scene_id ?? current.scene_id,
        state.revision ?? current.revision]);
      if (nextContext !== shownContext) {
        shownContext = nextContext;
        generation += 1;
        busy = false;
        message();
        panel['suggestion-list'].replaceChildren();
        panel['suggestion-list'].hidden = true;
        panel['prompt-preview'].hidden = true;
        panel['prompt-preview-toggle'].textContent = 'Ver prompt.txt';
      }
      const scene = state.scene_id ?? context().scene_id;
      const project = state.project ?? current.project;
      if (scene !== sceneId || project !== sceneProject) {
        sceneId = scene;
        sceneProject = project;
        editing = undefined;
        drafts.clear();
        panel['suggestion-list'].replaceChildren();
        panel['suggestion-list'].hidden = true;
        panel['prompt-preview'].hidden = true;
        panel['prompt-preview-toggle'].textContent = 'Ver prompt.txt';
      }
      const next = state.camera_cards;
      if (next && JSON.stringify(next) !== JSON.stringify(deck)) {
        deck = next;
        render();
      } else {
        refreshAvailability();
      }
    },
    time(seconds) {
      lastSeconds = seconds;
      renderOverlay();
      for (const item of panel['card-list'].children) {
        const card = deck.cards.find((entry) => entry.id === item.dataset.cardId);
        if (card) item.dataset.active = String(card.enabled && seconds >= card.start && seconds < card.end);
      }
    },
    reset() {
      generation += 1;
      shownContext = undefined;
      busy = false;
      deck = { version: 0, cards: [] };
      sceneId = undefined;
      sceneProject = undefined;
      editing = undefined;
      drafts.clear();
      message();
      panel['suggestion-list'].replaceChildren();
      panel['suggestion-list'].hidden = true;
      panel['prompt-preview'].hidden = true;
      render();
    },
    render,
  };
}
