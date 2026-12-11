const PROFILES = {
  studio: { label: 'Estúdio' },
  realistic: { label: 'Realista' },
  cartoon: { label: 'Cartunesco' },
  fantasy: { label: 'Fantástico' },
};

export function overrideToChoice(overrides) {
  if (overrides?.vehicle_impact_response === true) return 'on';
  if (overrides?.vehicle_impact_response === false) return 'off';
  return 'inherit';
}

export function choiceToOverrides(choice) {
  if (choice === 'on') return { vehicle_impact_response: true };
  if (choice === 'off') return { vehicle_impact_response: false };
  return {};
}

function profileLabel(profile) {
  return PROFILES[profile]?.label ?? profile;
}

export function summarizeVehicleRule({ worldRules, profile, choice, publishedProfile, publishedChoice }) {
  const rule = worldRules?.rules?.vehicle_impact_response;
  if (!rule) return '';
  const name = profileLabel(profile);
  const changed = profile !== publishedProfile || choice !== publishedChoice;
  const legacyActive = rule.source === 'legacy' && Boolean(rule.effective);
  const eligible = Boolean(rule.eligible);
  const reason = rule.reason || 'a cena não comporta a reação do carro.';

  if (choice === 'on' && !eligible && !rule.effective) {
    return `Não é possível ligar por exceção nesta cena: ${reason}`;
  }

  if (!changed) {
    if (legacyActive) {
      if (!eligible) return `Reação do carro ligada (legado do Estúdio), sem efeito nesta cena: ${reason}`;
      return 'Reação do carro ligada (legado do Estúdio). O padrão do Estúdio é desligada; ensaie para seguir o perfil.';
    }
    if (rule.effective && !eligible) {
      if (rule.source === 'override') return `Reação do carro ligada por exceção, sem efeito nesta cena: ${reason}`;
      return `Reação do carro ligada pelo perfil ${name}, sem efeito nesta cena: ${reason}`;
    }
    if (rule.effective) {
      if (rule.source === 'override') return 'Reação do carro ligada por exceção na cena.';
      return `Reação do carro ligada pelo padrão do perfil ${name}.`;
    }
    if (rule.source === 'override') return 'Reação do carro desligada por exceção na cena.';
    if (rule.source === 'legacy') return 'Reação do carro desligada (valor legado do Estúdio).';
    return `Reação do carro desligada pelo padrão do perfil ${name}.`;
  }

  const expectedSource = choice === 'inherit' ? 'profile' : 'override';
  const expectedEffective = choice === 'on'
    ? true
    : choice === 'off'
      ? false
      : profile === 'realistic';

  if (rule.effective && !expectedEffective) {
    return choice === 'inherit'
      ? 'Este perfil desliga a reação do carro que estava ligada. Ensaie para conferir.'
      : 'Esta escolha desliga a reação do carro que estava ligada. Ensaie para conferir.';
  }
  if (expectedEffective && !eligible) {
    return expectedSource === 'override'
      ? `Reação do carro ligada por exceção, sem efeito nesta cena: ${reason}`
      : `Reação do carro ligada pelo perfil ${name}, sem efeito nesta cena: ${reason}`;
  }
  if (expectedEffective) {
    if (expectedSource === 'override') return 'Ensaio pendente: reação do carro ligada por exceção na cena.';
    return `Ensaio pendente: perfil ${name} liga a reação do carro.`;
  }
  if (expectedSource === 'override') return 'Ensaio pendente: reação do carro desligada por exceção na cena.';
  return `Ensaio pendente: perfil ${name} mantém a reação do carro desligada.`;
}

function rehearsalNotice(profile, choice, response, preview) {
  const nextRule = response?.world_rules?.rules?.vehicle_impact_response;
  const changed = response?.rule_changes?.vehicle_impact_response;
  const name = profileLabel(profile);

  if (Array.isArray(changed) && changed[0] === true && changed[1] === false) {
    return choice === 'inherit'
      ? `No ensaio, o perfil ${name} desliga a reação do carro que estava ligada. O carro segue o percurso dirigido, sem reação física.`
      : 'No ensaio, a exceção desliga a reação do carro que estava ligada. O carro segue o percurso dirigido, sem reação física.';
  }
  if (nextRule?.effective === true && nextRule?.eligible === false) {
    return `Ensaio pronto: reação do carro ligada, sem efeito nesta cena: ${nextRule.reason || 'cena não elegível.'}`;
  }
  if (nextRule ? nextRule.effective : Boolean(preview?.hasVehicleTracks)) {
    return preview?.hasVehicleTracks
      ? 'No ensaio, o carro passa a reagir após o impacto. Este é o ensaio.'
      : 'No ensaio, a reação do carro está ligada, mas não houve impacto que a ativasse.';
  }
  return `Ensaio pronto para o perfil ${name}. Confira antes de aplicar.`;
}

export function attachWorldProfileControls({ panel, getContext, pause, sync, call, showPreview, restorePreview, applyState }) {
  const toggle = panel['world-profile-toggle'];
  const controls = panel['world-profile-controls'];
  const profileSelect = panel['world-profile-select'];
  const reactionSelect = panel['world-profile-vehicle-response'];
  const ruleSummary = panel['world-profile-rule-summary'];
  const rehearse = panel['world-profile-rehearse'];
  const apply = panel['world-profile-apply'];
  const cancel = panel['world-profile-cancel'];
  const status = panel['world-profile-status'];
  let opened = false;
  let busy = false;
  let playedDraft = false;
  let rehearsed = false;
  let generation = 0;

  function notice(message = '', error = false) {
    status.textContent = message;
    status.hidden = !message;
    status.dataset.error = String(error);
  }

  function published(context) {
    const publishedProfile = context.worldRules?.profile ?? context.sceneProfile ?? 'studio';
    const publishedChoice = overrideToChoice(context.worldRules?.overrides ?? context.sceneOverrides);
    return { publishedProfile, publishedChoice };
  }

  function refresh() {
    const context = getContext();
    const { available, blocked, worldRules } = context;
    const { publishedProfile, publishedChoice } = published(context);
    const rule = worldRules?.rules?.vehicle_impact_response;
    const legacyActive = rule?.source === 'legacy' && Boolean(rule?.effective);
    toggle.hidden = !opened && !available;
    toggle.disabled = blocked || busy;
    toggle.setAttribute('aria-expanded', String(opened));
    toggle.title = available ? `Perfil de mundo: ${profileLabel(publishedProfile)}` : 'Perfil de mundo';
    controls.hidden = !opened;
    profileSelect.disabled = reactionSelect.disabled = cancel.disabled = busy;
    const changed = profileSelect.value !== publishedProfile || reactionSelect.value !== publishedChoice;
    const alignsLegacy = legacyActive && profileSelect.value === 'studio' && reactionSelect.value === 'inherit';
    const overrideBlocked = Boolean(rule) && reactionSelect.value === 'on' && !rule.eligible && !rule.effective;
    rehearse.disabled = busy || overrideBlocked || (!changed && !alignsLegacy);
    apply.disabled = rehearse.disabled || !rehearsed;
    const summaryText = opened
      ? summarizeVehicleRule({
          worldRules,
          profile: profileSelect.value,
          choice: reactionSelect.value,
          publishedProfile,
          publishedChoice,
        })
      : '';
    ruleSummary.textContent = summaryText;
    ruleSummary.hidden = !summaryText;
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
    const context = getContext();
    if (!context.available || context.blocked) return;
    pause();
    const { publishedProfile, publishedChoice } = published(context);
    opened = true;
    profileSelect.value = publishedProfile;
    reactionSelect.value = publishedChoice;
    notice();
    sync();
  });

  cancel.addEventListener('click', close);

  for (const field of [profileSelect, reactionSelect]) {
    field.addEventListener('change', () => {
      clearPreview();
      notice();
      sync();
    });
  }

  async function run(publish) {
    const request = generation;
    const base = getContext();
    const profile = profileSelect.value;
    const choice = reactionSelect.value;
    const overrides = choiceToOverrides(choice);
    busy = true;
    pause();
    notice(publish ? 'Salvando a revisão…' : 'Ensaiando o perfil de mundo…');
    sync();
    try {
      const response = await call(publish ? 'apply_low_poly_world_profile' : 'rehearse_low_poly_world_profile', {
        profile,
        overrides,
      });
      if (request !== generation) return;
      if (base.revision !== getContext().revision) throw new Error('A revisão mudou. Feche o painel e abra novamente.');
      if (publish) {
        if (!response?.revision) throw new Error('O servidor não confirmou a revisão.');
        await applyState(response);
        if (request === generation) {
          if (response.revision === base.revision) {
            close();
            return;
          }
          throw new Error('A revisão foi salva, mas o monitor não conseguiu carregá-la.');
        }
      } else {
        const preview = await showPreview(response, () => request === generation);
        if (request !== generation) return;
        playedDraft = rehearsed = true;
        notice(rehearsalNotice(profile, choice, response, preview));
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
