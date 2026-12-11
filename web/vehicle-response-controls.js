export function attachVehicleResponseControls({ panel, getContext, pause, sync, call, showPreview, restorePreview, applyState }) {
  const toggle = panel['vehicle-response-toggle'];
  const controls = panel['vehicle-response-controls'];
  const checkbox = panel['vehicle-response-enabled'];
  const rehearse = panel['vehicle-response-rehearse'];
  const apply = panel['vehicle-response-apply'];
  const cancel = panel['vehicle-response-cancel'];
  const status = panel['vehicle-response-status'];
  let opened = false, busy = false, playedDraft = false, rehearsed = false, generation = 0;

  function notice(message = '', error = false) {
    status.textContent = message;
    status.hidden = !message;
    status.dataset.error = String(error);
  }

  function refresh() {
    const { available, blocked, enabled } = getContext();
    toggle.hidden = !opened && !available;
    toggle.disabled = blocked || busy;
    toggle.setAttribute('aria-expanded', String(opened));
    controls.hidden = !opened;
    checkbox.disabled = cancel.disabled = busy;
    rehearse.disabled = busy || checkbox.checked === enabled;
    apply.disabled = rehearse.disabled || !rehearsed;
  }

  function reset() {
    generation++;
    opened = busy = playedDraft = rehearsed = false;
    notice();
  }

  function clearPreview() {
    if (playedDraft) restorePreview();
    playedDraft = rehearsed = false;
  }

  function close() {
    clearPreview();
    reset();
    sync();
  }

  toggle.addEventListener('click', () => {
    if (opened) { close(); return; }
    const { available, blocked, enabled } = getContext();
    if (!available || blocked) return;
    pause();
    opened = true;
    checkbox.checked = enabled;
    sync();
  });
  cancel.addEventListener('click', close);
  checkbox.addEventListener('change', () => {
    clearPreview();
    notice();
    sync();
  });

  async function run(publish) {
    const request = generation;
    const base = getContext();
    busy = true;
    pause();
    notice(publish ? 'Salvando a revisão…' : 'Calculando a reação do carro…');
    sync();
    try {
      const response = await call(publish ? 'apply_low_poly_vehicle_response' : 'rehearse_low_poly_vehicle_response', {
        project: base.project, scene_id: base.sceneId, base_revision: base.revision, enabled: checkbox.checked,
      });
      if (request !== generation) return;
      if (base.revision !== getContext().revision) throw new Error('A revisão mudou. Feche o painel e abra novamente.');
      if (publish) {
        if (!response?.revision) throw new Error('O servidor não confirmou a revisão.');
        await applyState(response);
        if (request === generation) throw new Error('A revisão foi salva, mas o monitor não conseguiu carregá-la.');
      } else {
        const result = await showPreview(response, () => request === generation);
        if (request !== generation) return;
        playedDraft = rehearsed = true;
        notice(checkbox.checked
          ? result ? 'O carro passa a reagir após o impacto. Este é o ensaio.' : 'O ensaio não teve impacto que ativasse a reação do carro.'
          : 'No ensaio, o carro continua na rota após o impacto.');
      }
    } catch (error) {
      if (request === generation) {
        if (!publish) clearPreview();
        notice(error.message, true);
      }
    } finally {
      if (request === generation) { busy = false; sync(); }
    }
  }

  rehearse.addEventListener('click', () => { if (opened && !rehearse.disabled) void run(false); });
  apply.addEventListener('click', () => { if (opened && !apply.disabled) void run(true); });

  return { refresh, reset, get active() { return opened; } };
}
