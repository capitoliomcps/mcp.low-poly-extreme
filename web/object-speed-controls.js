import { describeTransportClock, roundSourceFrame } from './transport-clock.js';
import { sourceFrameAt } from './motion-offsets.js';
import { cutEditRange } from './cut-edit.js';

const RATE_MAX = 4;
const MAX_WINDOWS_PER_OBJECT = 12;
const MAX_OBJECTS_WITH_WINDOWS = 16;
const EPS = 1e-9;

const labelOf = (id) => String(id ?? '').replace(/[-_]+/g, ' ');

export function roundTime(value) {
  return Math.round(value * 1e9) / 1e9;
}

export function formatPtNumber(value, maxDigits = 3) {
  const rounded = Math.round(Number(value) * 10 ** maxDigits) / 10 ** maxDigits;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toLocaleString('pt-BR', { maximumFractionDigits: maxDigits });
}

export function formatWindowSummary(window) {
  return `${formatPtNumber(window.start)} s – ${formatPtNumber(window.end)} s · ${formatPtNumber(window.rate)}×`;
}

export function maxSourceSeconds(animation = {}) {
  const frames = Math.max(1, Number(animation?.frames) || 1);
  const fps = Number(animation?.fps) > 0 ? Number(animation.fps) : 24;
  const globalWindows = Array.isArray(animation?.speed_windows) ? animation.speed_windows : [];
  const endSourceFrame = roundSourceFrame(sourceFrameAt(frames, fps, globalWindows));
  return roundTime(Math.max(0, endSourceFrame - 1) / fps);
}

export function screenFrameForSourceSeconds(targetSeconds, animation = {}) {
  const frames = Math.max(1, Number(animation?.frames) || 1);
  const fps = Number(animation?.fps) > 0 ? Number(animation.fps) : 24;
  const globalWindows = Array.isArray(animation?.speed_windows) ? animation.speed_windows : [];
  const targetSource = 1 + Math.max(0, Number(targetSeconds) || 0) * fps;
  if (targetSource <= 1 + EPS || frames <= 1) return 1;
  if (sourceFrameAt(frames, fps, globalWindows) <= targetSource + EPS) return frames;
  let low = 1;
  let high = frames;
  for (let i = 0; i < 32; i += 1) {
    const mid = (low + high) / 2;
    if (sourceFrameAt(mid, fps, globalWindows) >= targetSource - EPS) high = mid;
    else low = mid;
  }
  return Math.min(frames, Math.max(1, Math.round(high * 1000) / 1000));
}

export function rhythmFrame(spec, id, seconds) {
  const range = cutEditRange(spec, id);
  if (!range) return screenFrameForSourceSeconds(seconds, spec.animation);
  if (range.error) throw Error(range.error);
  const { cut } = range;
  const frame = screenFrameForSourceSeconds(seconds, cut.animation);
  return Math.max(1, Math.min(cut.frames, frame - cut.frame + 1));
}

function rhythmBounds(spec, id) {
  const range = cutEditRange(spec, id);
  if (!range) return { start: 0, end: maxSourceSeconds(spec?.animation) };
  const seconds = frame => roundTime((frame - 1) / range.cut.animation.fps);
  return { start: seconds(range.first), end: seconds(range.last), error: range.error, continued: true };
}

export function rateToPreset(rate) {
  if (!Number.isFinite(rate)) return null;
  if (rate === 0) return 'stop';
  if (rate > 0 && rate < 1) return 'slow';
  if (rate === 1) return 'normal';
  if (rate > 1 && rate <= RATE_MAX) return 'fast';
  return null;
}

export function windowsEqual(a = [], b = []) {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    return Math.abs(item.start - other.start) <= 1e-8
      && Math.abs(item.end - other.end) <= 1e-8
      && Math.abs(item.rate - other.rate) <= 1e-8;
  });
}

function trimWindowByRange(window, cutStart, cutEnd, minSpan) {
  if (window.end <= cutStart + EPS || window.start >= cutEnd - EPS) return [window];
  const kept = [];
  if (cutStart - window.start >= minSpan - 1e-8) {
    kept.push({ start: roundTime(window.start), end: roundTime(cutStart), rate: roundTime(window.rate) });
  }
  if (window.end - cutEnd >= minSpan - 1e-8) {
    kept.push({ start: roundTime(cutEnd), end: roundTime(window.end), rate: roundTime(window.rate) });
  }
  return kept;
}

export function buildNextObjectSpeedWindows({
  savedWindows = [],
  editingIndex = null,
  start,
  end,
  rate,
  fps = 24,
  maxSeconds,
  otherObjectsCount = 0,
  clearAll = false,
}) {
  const safeSaved = Array.isArray(savedWindows)
    ? savedWindows.map((item) => ({
      start: roundTime(Number(item.start)),
      end: roundTime(Number(item.end)),
      rate: roundTime(Number(item.rate)),
    }))
    : [];

  if (clearAll) {
    return {
      valid: safeSaved.length > 0,
      windows: [],
      changed: safeSaved.length > 0,
      action: 'clear',
      error: safeSaved.length > 0 ? '' : 'Este elemento ainda não tem janelas de ritmo para limpar.',
    };
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { valid: false, error: 'Informe início e fim em segundos-fonte válidos.' };
  }
  if (!Number.isFinite(rate) || rate < 0 || rate > RATE_MAX) {
    return { valid: false, error: `O fator de ritmo deve ficar entre 0× e ${RATE_MAX}×.` };
  }

  const safeFps = Number(fps) > 0 ? Number(fps) : 24;
  const minSpan = 1 / safeFps;
  const rStart = roundTime(start);
  const rEnd = roundTime(end);
  const rRate = roundTime(rate);
  const limit = Number.isFinite(maxSeconds) ? maxSeconds : Number.POSITIVE_INFINITY;

  if (rStart < 0) {
    return { valid: false, error: 'O início deve ser maior ou igual a 0 s de tempo-fonte.' };
  }
  if (rEnd > limit + 1e-8) {
    return {
      valid: false,
      error: `O fim (${formatPtNumber(rEnd)} s) passa do último segundo-fonte exibido na cena (${formatPtNumber(limit)} s).`,
    };
  }
  if (rEnd <= rStart) {
    return {
      valid: false,
      error: 'O fim deve ser maior que o início em segundos-fonte.',
    };
  }
  if (rEnd - rStart < minSpan - 1e-8) {
    return {
      valid: false,
      error: `A janela precisa durar pelo menos 1 quadro-fonte (${formatPtNumber(minSpan)} s).`,
    };
  }

  const hasValidIndex = Number.isInteger(editingIndex) && editingIndex >= 0 && editingIndex < safeSaved.length;

  if (rRate === 1) {
    let next;
    if (hasValidIndex) {
      const target = safeSaved[editingIndex];
      next = safeSaved
        .flatMap((item, index) => (index === editingIndex ? trimWindowByRange(target, rStart, rEnd, minSpan) : [item]))
        .sort((a, b) => a.start - b.start);
    } else {
      next = safeSaved
        .flatMap((item) => trimWindowByRange(item, rStart, rEnd, minSpan))
        .sort((a, b) => a.start - b.start);
    }
    if (next.length > MAX_WINDOWS_PER_OBJECT) {
      return { valid: false, error: `Cada elemento aceita no máximo ${MAX_WINDOWS_PER_OBJECT} janelas de ritmo.` };
    }
    const changed = !windowsEqual(next, safeSaved);
    return {
      valid: changed,
      windows: next,
      changed,
      action: 'normal',
      error: changed ? '' : 'Este trecho já está no ritmo normal (1×).',
    };
  }

  const others = hasValidIndex ? safeSaved.filter((_, index) => index !== editingIndex) : safeSaved;
  const overlap = others.find((item) => Math.max(rStart, item.start) < Math.min(rEnd, item.end) - 1e-8);
  if (overlap) {
    return {
      valid: false,
      error: `Este trecho sobrepõe outra janela salva (${formatWindowSummary(overlap)}). Ajuste os segundos, edite a janela existente ou volte o trecho ao normal primeiro.`,
    };
  }

  const clampedEnd = Number.isFinite(limit) ? roundTime(Math.min(rEnd, limit)) : rEnd;
  const next = [...others, { start: rStart, end: clampedEnd, rate: rRate }].sort((a, b) => a.start - b.start);

  if (next.length > MAX_WINDOWS_PER_OBJECT) {
    return { valid: false, error: `Cada elemento aceita no máximo ${MAX_WINDOWS_PER_OBJECT} janelas de ritmo.` };
  }
  if (safeSaved.length === 0 && next.length > 0 && otherObjectsCount >= MAX_OBJECTS_WITH_WINDOWS) {
    return { valid: false, error: `A cena aceita ritmo individual em no máximo ${MAX_OBJECTS_WITH_WINDOWS} elementos.` };
  }

  const changed = !windowsEqual(next, safeSaved);
  return {
    valid: changed,
    windows: next,
    changed,
    action: hasValidIndex ? 'edit' : 'add',
    error: changed ? '' : 'Ajuste início, fim ou ritmo para diferenciar da janela já salva.',
  };
}

function contactNotice(contacts) {
  const first = contacts?.contacts?.[0] ?? contacts?.between_frames?.[0];
  if (first) {
    const pair = first.a && first.b ? ` entre “${labelOf(first.a)}” e “${labelOf(first.b)}”` : '';
    return ` Atenção: possível contato${pair}.`;
  }
  if (contacts?.near_misses?.length) {
    return ' Há aproximação justa entre elementos na prévia.';
  }
  return '';
}

export function attachObjectSpeedControls({
  panel,
  getContext,
  pause,
  sync,
  call,
  showPreview,
  restorePreview,
  applyState,
}) {
  const toggle = panel['object-speed-toggle'];
  const controls = panel['object-speed-controls'];
  const objectSelect = panel['object-speed-object'];
  const windowSelect = panel['object-speed-window'];
  const startInput = panel['object-speed-start'];
  const endInput = panel['object-speed-end'];
  const markStart = panel['object-speed-mark-start'];
  const markEnd = panel['object-speed-mark-end'];
  const rateInput = panel['object-speed-rate'];
  const presetStop = panel['object-speed-preset-stop'];
  const presetSlow = panel['object-speed-preset-slow'];
  const presetNormal = panel['object-speed-preset-normal'];
  const presetFast = panel['object-speed-preset-fast'];
  const sourceNowOut = panel['object-speed-source-now'];
  const preserveNote = panel['object-speed-preserve-note'];
  const savedList = panel['object-speed-saved-list'];
  const clearAllBtn = panel['object-speed-clear'];
  const cancelBtn = panel['object-speed-cancel'];
  const rehearseBtn = panel['object-speed-rehearse'];
  const applyBtn = panel['object-speed-apply'];
  const statusEl = panel['object-speed-status'];

  const presetButtons = [
    ['stop', presetStop, '0'],
    ['slow', presetSlow, '0.5'],
    ['normal', presetNormal, '1'],
    ['fast', presetFast, '2'],
  ];

  let opened = false;
  let busy = false;
  let playedDraft = false;
  let rehearsed = false;
  let generation = 0;
  let selectedId = '';
  let windowMode = 'new';
  let clearAllDraft = false;
  let optionSignature = '';
  let windowSignature = '';
  let customNotice = '';
  let customError = false;
  let rehearsedPlan;

  function setStatus(message = '', error = false) {
    customNotice = message;
    customError = Boolean(error);
    statusEl.textContent = message;
    statusEl.hidden = !message;
    statusEl.dataset.error = String(Boolean(error));
  }

  function publishedWindowsOf(spec, id) {
    const raw = id ? spec?.object_speed_windows?.[id] : undefined;
    return Array.isArray(raw) ? raw : [];
  }

  function otherObjectsCountOf(spec, id) {
    return Object.entries(spec?.object_speed_windows ?? {})
      .filter(([key, list]) => key !== id && Array.isArray(list) && list.length > 0).length;
  }

  function currentClock(context) {
    const anim = context.sceneSpec?.animation ?? { frames: 1, fps: 24 };
    const range = cutEditRange(context.sceneSpec, selectedId);
    if (range) {
      const frame = range.at(context.currentFrame).authoredFrame;
      return describeTransportClock(frame, range.cut.animation);
    }
    return describeTransportClock(context.currentFrame, anim);
  }

  function syncClock() {
    if (!opened) return;
    const context = getContext();
    const clock = currentClock(context);
    sourceNowOut.textContent = `Fonte atual: ${formatPtNumber(clock.sourceSeconds)} s (q${formatPtNumber(clock.sourceFrame, 2)})`
      + (clock.worldFrozen ? ' · parada global 0×' : '');
  }

  function loadWindowDefaults(context, modeValue) {
    const spec = context.sceneSpec;
    const saved = publishedWindowsOf(spec, selectedId);
    clearAllDraft = false;
    windowMode = modeValue;
    if (modeValue !== 'new') {
      const index = Number(modeValue);
      const target = saved[index];
      if (target) {
        startInput.value = String(roundTime(target.start));
        endInput.value = String(roundTime(target.end));
        rateInput.value = String(roundTime(target.rate));
        return;
      }
      windowMode = 'new';
    }
    const { start: minSec, end: maxSec } = rhythmBounds(spec, selectedId);
    const fps = Number(spec?.animation?.fps) > 0 ? Number(spec.animation.fps) : 24;
    const nowSec = roundTime(currentClock(context).sourceSeconds);
    const defaultStart = Math.min(nowSec, Math.max(minSec, roundTime(maxSec - 1 / fps)));
    const defaultEnd = roundTime(Math.min(maxSec, Math.max(defaultStart + 1 / fps, defaultStart + 0.5)));
    startInput.value = String(defaultStart);
    endInput.value = String(defaultEnd);
    rateInput.value = '0.5';
  }

  function clearPreview() {
    if (playedDraft) restorePreview();
    playedDraft = false;
    rehearsed = false;
    rehearsedPlan = undefined;
  }

  function syncObjectOptions(spec, editableIds) {
    const map = spec?.object_speed_windows ?? {};
    const signature = JSON.stringify(editableIds.map((id) => [id, map[id]?.length ?? 0]));
    if (signature !== optionSignature) {
      optionSignature = signature;
      const nodes = editableIds.length
        ? editableIds.map((id) => {
          const opt = document.createElement('option');
          opt.value = id;
          const count = map[id]?.length ?? 0;
          opt.textContent = count > 0
            ? `${labelOf(id)} (${count} ${count === 1 ? 'janela' : 'janelas'})`
            : labelOf(id);
          return opt;
        })
        : [Object.assign(document.createElement('option'), { value: '', textContent: 'Nenhum elemento elegível' })];
      objectSelect.replaceChildren(...nodes);
    }
    if (!editableIds.includes(selectedId)) {
      selectedId = editableIds.find((id) => (map[id]?.length ?? 0) > 0) ?? editableIds[0] ?? '';
    }
    objectSelect.value = selectedId;
  }

  function syncWindowOptions(saved) {
    const signature = JSON.stringify(saved);
    if (signature !== windowSignature) {
      windowSignature = signature;
      const newOpt = document.createElement('option');
      newOpt.value = 'new';
      newOpt.textContent = 'Nova janela';
      const existing = saved.map((win, index) => {
        const opt = document.createElement('option');
        opt.value = String(index);
        opt.textContent = `Janela ${index + 1} · ${formatWindowSummary(win)}`;
        return opt;
      });
      windowSelect.replaceChildren(newOpt, ...existing);

      const pills = saved.map((win, index) => {
        const li = document.createElement('li');
        li.className = 'object-speed-saved-item';
        const info = document.createElement('span');
        info.textContent = `#${index + 1} · ${formatWindowSummary(win)}`;
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'mini';
        editBtn.textContent = 'Editar';
        editBtn.addEventListener('click', () => {
          if (busy || !opened) return;
          pause();
          clearPreview();
          loadWindowDefaults(getContext(), String(index));
          setStatus('');
          sync();
        });
        const normalBtn = document.createElement('button');
        normalBtn.type = 'button';
        normalBtn.className = 'mini danger';
        normalBtn.textContent = 'Voltar ao normal';
        normalBtn.addEventListener('click', () => {
          if (busy || !opened) return;
          pause();
          clearPreview();
          loadWindowDefaults(getContext(), String(index));
          rateInput.value = '1';
          setStatus(`Rascunho: remover a janela ${index + 1} (${formatWindowSummary(win)})${saved.length > 1 ? `, preservando ${saved.length - 1} outra(s)` : ''}. Ensaie antes de aplicar.`);
          sync();
        });
        li.append(info, editBtn, normalBtn);
        return li;
      });
      savedList.replaceChildren(...pills);
      savedList.hidden = pills.length === 0;
    }
    if (windowMode !== 'new') {
      const index = Number(windowMode);
      if (!Number.isInteger(index) || index < 0 || index >= saved.length) {
        windowMode = 'new';
      }
    }
    windowSelect.value = windowMode;
  }

  function currentPlan(context) {
    const spec = context.sceneSpec;
    if (!spec || !selectedId) return { valid: false, error: '' };
    const saved = publishedWindowsOf(spec, selectedId);
    const fps = Number(spec.animation?.fps) > 0 ? Number(spec.animation.fps) : 24;
    const { start: minSeconds, end: maxSeconds, error, continued } = rhythmBounds(spec, selectedId);
    if (error) return { valid: false, error };
    const otherObjectsCount = otherObjectsCountOf(spec, selectedId);
    const editingIndex = windowMode === 'new' ? null : Number(windowMode);
    const rawStart = startInput.value.trim();
    const rawEnd = endInput.value.trim();
    const rawRate = rateInput.value.trim();
    if (!clearAllDraft && (!rawStart || !rawEnd || !rawRate)) {
      return { valid: false, error: 'Preencha início, fim e fator de ritmo.' };
    }
    const start = Number(rawStart.replace(',', '.')), end = Number(rawEnd.replace(',', '.'));
    const outside = w => w.start < minSeconds - EPS || w.end > maxSeconds + EPS;
    const refuse = () => ({ valid: false, blocked: true,
      error: `Edite entre ${formatPtNumber(minSeconds)} e ${formatPtNumber(maxSeconds)} s da fonte original. Preserve as janelas que ultrapassam o recorte.` });
    if (continued && !clearAllDraft && outside({ start, end })) return refuse();
    const plan = buildNextObjectSpeedWindows({
      savedWindows: saved,
      editingIndex,
      start, end,
      rate: Number(rawRate.replace(',', '.')),
      fps,
      maxSeconds,
      otherObjectsCount,
      clearAll: clearAllDraft,
    });
    if (!plan.valid || !continued) return plan;
    // Only edited windows are canonicalized. A saved window may belong to a
    // section before or after the visible cut and must survive byte for byte.
    plan.windows = plan.windows.map(w => saved.find(s => roundTime(s.start) === w.start
      && roundTime(s.end) === w.end && roundTime(s.rate) === w.rate) ?? w);
    const changed = [...saved.filter(w => !plan.windows.includes(w)), ...plan.windows.filter(w => !saved.includes(w))];
    if (changed.some(outside)) return refuse();
    return plan;
  }

  function refresh() {
    const context = getContext();
    const spec = context.sceneSpec;
    const editableIds = Array.isArray(context.editableIds) ? context.editableIds : [];
    const blocked = Boolean(context.blocked);
    const hasScene = Boolean(spec);
    const eligible = editableIds.length > 0;

    if (!hasScene && opened) {
      opened = false;
      busy = playedDraft = rehearsed = clearAllDraft = false;
      rehearsedPlan = undefined;
      selectedId = '';
      windowMode = 'new';
      setStatus('');
    }

    toggle.hidden = !opened && !hasScene;
    toggle.disabled = busy || blocked || (!opened && !eligible);
    toggle.setAttribute('aria-expanded', String(opened));
    if (!hasScene) {
      toggle.title = 'Ritmo por elemento';
    } else if (!eligible) {
      toggle.title = spec?.world_profile === 'realistic'
        ? 'No perfil Realista não há ritmo individual por elemento.'
        : 'Nenhum elemento móvel elegível para ritmo individual nesta cena.';
    } else {
      toggle.title = 'Ajustar ritmo de um elemento em segundos-fonte sem afetar câmera ou outros alvos';
    }

    controls.hidden = !opened;
    if (!opened) return;

    syncObjectOptions(spec, editableIds);
    const saved = publishedWindowsOf(spec, selectedId);
    syncWindowOptions(saved);
    syncClock();

    const noEligible = !eligible || !selectedId;
    objectSelect.disabled = busy || noEligible;
    windowSelect.disabled = busy || noEligible || clearAllDraft;
    startInput.disabled = endInput.disabled = rateInput.disabled = busy || noEligible || clearAllDraft;
    markStart.disabled = markEnd.disabled = busy || noEligible || clearAllDraft;
    clearAllBtn.disabled = busy || noEligible || saved.length === 0 || clearAllDraft;
    cancelBtn.disabled = busy;

    const rateVal = Number(rateInput.value.trim().replace(',', '.'));
    const activePreset = clearAllDraft ? null : rateToPreset(rateVal);
    for (const [key, button] of presetButtons) {
      button.disabled = busy || noEligible;
      button.setAttribute('aria-pressed', String(key === activePreset));
    }

    const { start: minSec, end: maxSec, error: refusal } = rhythmBounds(spec, selectedId);
    startInput.min = endInput.min = String(minSec);
    startInput.max = String(maxSec);
    endInput.max = String(maxSec);
    if (refusal) {
      preserveNote.textContent = refusal;
      rehearseBtn.disabled = applyBtn.disabled = clearAllBtn.disabled = true;
      return;
    }

    if (noEligible) {
      preserveNote.textContent = spec?.world_profile === 'realistic'
        ? 'O perfil Realista não permite relógio individual por elemento.'
        : 'Esta cena não tem elementos elegíveis para ritmo individual no momento.';
      rehearseBtn.disabled = true;
      applyBtn.disabled = true;
      return;
    }

    if (clearAllDraft) {
      preserveNote.textContent = `Limpar todas as ${saved.length} janela(s) salvas de “${labelOf(selectedId)}” (volta ao ritmo normal 1×).`;
    } else if (windowMode !== 'new') {
      const idx = Number(windowMode);
      const others = saved.filter((_, index) => index !== idx);
      preserveNote.textContent = others.length
        ? `Editando a janela ${idx + 1} por vez; ${others.length === 1 ? 'a outra janela salva fica preservada' : `as outras ${others.length} janelas salvas ficam preservadas`}: ${others.map(formatWindowSummary).join('; ')}.`
        : `Editando a janela ${idx + 1} de “${labelOf(selectedId)}”.`;
    } else if (saved.length > 0) {
      preserveNote.textContent = `Adicionando uma janela; ${saved.length === 1 ? 'a janela salva fica preservada' : `as ${saved.length} janelas salvas ficam preservadas`}: ${saved.map(formatWindowSummary).join('; ')}.`;
    } else {
      preserveNote.textContent = `Nenhuma janela salva ainda para “${labelOf(selectedId)}”. Limite da cena: até ${formatPtNumber(maxSec)} s de tempo-fonte.`;
    }

    const plan = currentPlan(context);
    rehearseBtn.disabled = busy || !plan.valid;
    applyBtn.disabled = busy || !plan.valid || !rehearsed;

    if ((!customNotice || plan.blocked) && !plan.valid && plan.error) {
      statusEl.textContent = plan.error;
      statusEl.hidden = false;
      statusEl.dataset.error = 'true';
    } else if (!customNotice) {
      statusEl.textContent = '';
      statusEl.hidden = true;
      statusEl.dataset.error = 'false';
    }
  }

  function reset() {
    generation += 1;
    opened = false;
    busy = false;
    playedDraft = false;
    rehearsed = false;
    clearAllDraft = false;
    rehearsedPlan = undefined;
    selectedId = '';
    windowMode = 'new';
    optionSignature = '';
    windowSignature = '';
    setStatus('');
  }

  function close() {
    clearPreview();
    reset();
    sync();
  }

  toggle.addEventListener('click', () => {
    if (busy) return;
    if (opened) {
      close();
      return;
    }
    const context = getContext();
    if (!context.sceneSpec || context.blocked || !context.editableIds?.length) return;
    pause();
    opened = true;
    const editableIds = context.editableIds;
    const map = context.sceneSpec?.object_speed_windows ?? {};
    selectedId = editableIds.find((id) => (map[id]?.length ?? 0) > 0) ?? editableIds[0] ?? '';
    loadWindowDefaults(context, 'new');
    setStatus('');
    sync();
  });

  cancelBtn.addEventListener('click', () => {
    if (!busy && opened) close();
  });

  objectSelect.addEventListener('change', () => {
    if (!opened || busy) return;
    clearPreview();
    selectedId = objectSelect.value;
    loadWindowDefaults(getContext(), 'new');
    setStatus('');
    sync();
  });

  windowSelect.addEventListener('change', () => {
    if (!opened || busy) return;
    clearPreview();
    loadWindowDefaults(getContext(), windowSelect.value);
    setStatus('');
    sync();
  });

  for (const input of [startInput, endInput, rateInput]) {
    input.addEventListener('input', () => {
      if (!opened || busy) return;
      clearAllDraft = false;
      clearPreview();
      setStatus('');
      sync();
    });
  }

  for (const [, button, defaultRate] of presetButtons) {
    button.addEventListener('click', () => {
      if (!opened || busy) return;
      clearAllDraft = false;
      clearPreview();
      rateInput.value = defaultRate;
      setStatus('');
      sync();
    });
  }

  function markFromCurrent(targetInput) {
    if (!opened || busy) return;
    pause();
    clearAllDraft = false;
    clearPreview();
    const context = getContext();
    const clock = currentClock(context);
    targetInput.value = String(roundTime(clock.sourceSeconds));
    const startVal = Number(startInput.value.trim().replace(',', '.'));
    const endVal = Number(endInput.value.trim().replace(',', '.'));
    if (clock.worldFrozen && Number.isFinite(startVal) && Number.isFinite(endVal) && Math.abs(endVal - startVal) <= 1e-8) {
      setStatus(
        `O monitor está numa parada global (0×) em ${formatPtNumber(clock.sourceSeconds)} s de tempo-fonte; `
        + 'o tempo-fonte não avança durante a parada. Avance além da parada ou digite os segundos-fonte.',
        true,
      );
    } else {
      setStatus('');
    }
    sync();
  }

  markStart.addEventListener('click', () => markFromCurrent(startInput));
  markEnd.addEventListener('click', () => markFromCurrent(endInput));

  clearAllBtn.addEventListener('click', () => {
    if (!opened || busy || !selectedId) return;
    const saved = publishedWindowsOf(getContext().sceneSpec, selectedId);
    if (!saved.length) return;
    pause();
    clearPreview();
    clearAllDraft = true;
    setStatus(`Rascunho: limpar todas as janelas de ritmo de “${labelOf(selectedId)}” (volta ao ritmo normal). Ensaie antes de aplicar.`);
    sync();
  });

  async function run(publish) {
    const request = generation;
    const base = getContext();
    const plan = publish ? rehearsedPlan : currentPlan(base);
    if (!plan?.valid || !selectedId) return;
    const targetId = selectedId;

    busy = true;
    pause();
    setStatus(publish ? 'Salvando revisão…' : 'Ensaiando ritmo do elemento…');
    sync();
    try {
      const response = await call(
        publish ? 'apply_low_poly_object_speed' : 'rehearse_low_poly_object_speed',
        { object_id: targetId, windows: plan.windows },
      );
      if (request !== generation) return;
      if (base.revision !== getContext().revision) {
        throw new Error('A revisão mudou. Feche o painel e abra novamente.');
      }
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
        const seekSeconds = plan.windows.length
          ? (plan.action === 'clear' ? undefined : Number(startInput.value.trim().replace(',', '.')))
          : undefined;
        const preview = await showPreview(response, () => request === generation, seekSeconds, targetId);
        if (request !== generation) return;
        playedDraft = true;
        rehearsed = true;
        rehearsedPlan = plan;
        const summary = plan.windows.length
          ? `${plan.windows.length} ${plan.windows.length === 1 ? 'janela' : 'janelas'} (${plan.windows.map(formatWindowSummary).join('; ')})`
          : 'ritmo normal restaurado (0 janelas)';
        setStatus(`Ensaio pronto para “${labelOf(targetId)}”: ${summary}. Confira antes de aplicar.${contactNotice(preview?.contacts)}`);
      }
    } catch (error) {
      if (request === generation) {
        if (!publish) clearPreview();
        setStatus(error?.message || 'Não foi possível concluir a operação.', true);
      }
    } finally {
      if (request === generation) {
        busy = false;
        sync();
      }
    }
  }

  rehearseBtn.addEventListener('click', () => {
    if (opened && !rehearseBtn.disabled) void run(false);
  });
  applyBtn.addEventListener('click', () => {
    if (opened && !applyBtn.disabled) void run(true);
  });

  return {
    refresh,
    reset,
    syncClock,
    get active() { return opened; },
    get busy() { return busy; },
  };
}
