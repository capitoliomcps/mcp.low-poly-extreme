// The director can visit and review story moments without publishing a scene.
import { timecode } from './camera-cards.js';

const phases = [
  ['setup_at', 'Preparação', 'preparation'],
  ['at', 'Ação', 'action'],
  ['resolve_at', 'Consequência', 'aftermath'],
];

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const scopeKey = ({ project, scene_id, revision }) => JSON.stringify([project, scene_id, revision]);

export function attachChoreographyControls({ panel, context, call, seek }) {
  let plan;
  let shown;
  let report;
  let eventSignature;
  let momentButtons = [];
  let connected = false;
  let busy = false;
  let generation = 0;
  let stopped = false;
  let selection;
  const listeners = new AbortController();

  function message(text = '', error = false) {
    panel['choreography-status'].textContent = text;
    panel['choreography-status'].hidden = !text;
    panel['choreography-status'].dataset.error = String(error);
  }

  function current() {
    const visible = context();
    return Boolean(shown && visible.project && visible.scene_id && visible.revision && scopeKey(visible) === shown);
  }

  function renderEvents() {
    const signature = JSON.stringify(plan?.events ?? []);
    if (signature === eventSignature) return;
    eventSignature = signature;
    momentButtons = [];
    selection = undefined;
    const rows = (plan?.events ?? []).map((event, index) => {
      const row = element('li', 'choreography-event');
      const heading = element('div', 'choreography-event-heading');
      heading.append(element('span', 'choreography-number', String(index + 1).padStart(2, '0')),
        element('h4', '', event.title || 'Acontecimento ' + (index + 1)));
      const controls = element('div', 'choreography-moments');
      controls.setAttribute('role', 'group');
      controls.setAttribute('aria-label', 'Momentos de ' + (event.title || 'acontecimento ' + (index + 1)));
      const description = element('p', 'choreography-description', event.action || '');
      description.id = 'choreography-description-' + index;
      for (const [key, label, note] of phases) {
        const seconds = event[key];
        if (!Number.isFinite(seconds) || seconds < 0) continue;
        const button = element('button', 'choreography-moment');
        button.type = 'button';
        button.append(element('span', '', label), element('time', '', timecode(seconds)));
        button.setAttribute('aria-pressed', 'false');
        button.setAttribute('aria-describedby', description.id);
        button.title = event[note] || label;
        const identity = index + ':' + key;
        button.addEventListener('click', () => {
          if (stopped || !current() || context().pathEditing) return;
          const fps = context().fps;
          if (!Number.isFinite(fps) || fps <= 0) return;
          selection = identity;
          description.textContent = event[note] || label;
          seek(1 + seconds * fps);
          renderAvailability();
        }, { signal: listeners.signal });
        momentButtons.push({ button, identity });
        controls.append(button);
      }
      row.append(heading, controls, description);
      return row;
    });
    panel['choreography-events'].replaceChildren(...rows);
    panel['choreography-empty'].hidden = rows.length !== 0;
  }

  function renderReport() {
    const available = report && Array.isArray(report.checks) && Array.isArray(report.warnings);
    panel['choreography-review'].hidden = !available;
    if (!available) {
      panel['choreography-findings'].replaceChildren();
      return;
    }
    const failures = report.checks.filter(check => check.ok === false);
    const findings = [...new Set([...report.warnings, ...failures.map(check => check.message)].filter(text => typeof text === 'string' && text.trim()))];
    const reviewed = report.status === 'ready' && report.checks.length > 0 && report.checks.every(check => check.ok === true) && findings.length === 0;
    panel['choreography-review'].dataset.needsRefinement = String(!reviewed);
    panel['choreography-review-title'].textContent = reviewed ? 'Momentos conferidos'
      : !report.checks.length && !findings.length ? 'Sem verificações disponíveis'
        : 'Há pontos para revisar';
    panel['choreography-review-note'].textContent = reviewed
      ? 'Confira também a leitura da ação na imagem.'
      : 'Veja os momentos indicados e ajuste a direção pelo chat.';
    panel['choreography-findings'].replaceChildren(...findings.map(text => element('li', '', text)));
  }

  function renderAvailability() {
    const visible = context();
    const aligned = current();
    panel['choreography-check'].disabled = !connected || busy || !plan || !aligned || Boolean(visible.pathEditing);
    panel['choreography-check'].textContent = busy ? 'Conferindo momentos…' : 'Conferir momentos';
    panel['choreography-panel'].setAttribute('aria-busy', String(busy));
    for (const { button, identity } of momentButtons) {
      button.disabled = !aligned || Boolean(visible.pathEditing);
      button.setAttribute('aria-pressed', String(selection === identity));
    }
    const hint = visible.pathEditing ? 'Termine o ensaio da trajetória para conferir a cena publicada.'
      : !connected ? 'Reconecte o MCP para conferir os momentos.' : '';
    panel['choreography-hint'].textContent = hint;
    panel['choreography-hint'].hidden = !hint;
  }

  function render() {
    panel['choreography-panel'].hidden = !plan;
    const continuity = plan?.continuity;
    const summary = [];
    if (continuity?.continuous_take) summary.push('Plano contínuo');
    if (Number.isFinite(continuity?.fixed_lens)) summary.push('Lente fixa · ' + Number(continuity.fixed_lens).toLocaleString('pt-BR') + ' mm');
    panel['choreography-summary'].textContent = summary.join(' / ');
    panel['choreography-summary'].hidden = !summary.length;
    renderEvents();
    renderReport();
    renderAvailability();
  }

  panel['choreography-check'].addEventListener('click', async () => {
    if (stopped || busy || !connected || !plan || !current() || context().pathEditing) return;
    const selected = { ...context() };
    const token = generation;
    busy = true;
    report = undefined;
    message('Conferindo a revisão publicada…');
    render();
    try {
      const result = await call('check_low_poly_choreography', {
        project: selected.project, scene_id: selected.scene_id, revision: selected.revision, capture: false,
      });
      if (stopped || token !== generation || !current() || scopeKey(context()) !== scopeKey(selected)) return;
      if ((result.project && result.project !== selected.project) || (result.scene_id && result.scene_id !== selected.scene_id)
          || (result.revision && result.revision !== selected.revision)) {
        throw new Error('A conferência pertence a outra revisão. Confira novamente a cena atual.');
      }
      const next = result.choreography_review;
      if (!next || !['ready', 'review'].includes(next.status) || !Array.isArray(next.checks) || !Array.isArray(next.warnings)) {
        throw new Error('A conferência não devolveu um resultado legível. Tente novamente.');
      }
      report = next;
      message();
    } catch (error) {
      if (!stopped && token === generation && current() && scopeKey(context()) === scopeKey(selected)) {
        message('Não foi possível conferir os momentos. ' + error.message, true);
      }
    } finally {
      if (!stopped && token === generation) {
        busy = false;
        render();
      }
    }
  }, { signal: listeners.signal });

  render();
  return {
    update(state) {
      if (stopped) return;
      if (Object.hasOwn(state, 'scene')) {
        const nextScope = scopeKey({ project: state.project ?? context().project, scene_id: state.scene_id, revision: state.revision });
        if (shown !== nextScope) {
          generation += 1;
          busy = false;
          report = undefined;
          selection = undefined;
          message();
        }
        shown = nextScope;
        plan = state.scene?.choreography?.plan;
      }
      if (Object.hasOwn(state, 'choreography_review') && scopeKey({ project: state.project ?? context().project,
        scene_id: state.scene_id, revision: state.revision }) === shown) report = state.choreography_review;
      render();
    },
    refresh(online = connected) { connected = online; if (!stopped) renderAvailability(); },
    reset() {
      generation += 1;
      plan = shown = report = eventSignature = selection = undefined;
      busy = false;
      message();
      render();
    },
    dispose() { stopped = true; generation += 1; listeners.abort(); },
  };
}
