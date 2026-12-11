import { Plane, Raycaster, Vector2, Vector3 } from 'three';
import { sourceFrameAt } from './motion-offsets.js';

const COORD_LIMIT = 10_000;
const OFFSET_LIMIT = 1_000;
const ANGLE_LIMIT = 3_600;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const labelOf = (id) => id.replace(/[-_]+/g, ' ');
const objectPathKey = (id) => (id === 'camera' ? 'object:camera' : id);
const formatNumber = (value) => String(Math.round(value * 100) / 100);
const normalizeMode = (value) => (value === 'trecho' || value === 'take' ? value : 'estado');

function motionStartLocked(spec, id, screenFrame) {
  const handover = spec?.impact_poses?.vehicle_tracks?.[id]?.at;
  if (!Number.isFinite(handover)) return false;
  const { fps = 24, speed_windows } = spec.animation ?? {};
  const start = Math.round(sourceFrameAt(screenFrame, fps, speed_windows) * 1e9) / 1e9;
  return start > handover - 1e-9;
}

function blockedMessage(spec, id, mode) {
  const name = labelOf(id);
  const item = spec.objects?.find((entry) => entry.id === id);
  if (spec.physics_carry && (id === spec.physics_drop || id === spec.physics_carry.actor || id === spec.physics_carry.support)) {
    return `Regra: peças de physics_carry não podem ser movidas livremente. Valor: “${name}”. Correção: ajuste o transporte ou escolha outra peça.`;
  }
  if (id === spec.physics_drop) {
    return `Regra: a caixa em physics_drop usa o editor de queda. Valor: “${name}”. Correção: feche este modo e use os controles de queda.`;
  }
  if (spec.choreography?.tracks?.some((track) => track.target === `object:${id}` || track.target.startsWith(`joint:${id}:`))
    || item?.actor?.seated_action) {
    return `Regra: peças com coreografia ou atuação ficam protegidas. Valor: “${name}”. Correção: edite pela coreografia ou escolha outra peça.`;
  }
  if (mode === 'estado') {
    return `Regra: o modo “Estado” ajusta peças liberadas a partir do quadro atual. Valor: “${name}” não está disponível neste modo. Correção: escolha uma peça editável na lista ou troque o modo.`;
  }
  if (mode === 'trecho') {
    return `Regra: o modo Trecho ajusta elementos liberados ao longo de um intervalo. Valor: “${name}” não está disponível neste modo. Correção: escolha um elemento da lista ou mude para “Take inteiro”.`;
  }
  if (item?.keyframes?.length || (spec.ground_paths && Object.hasOwn(spec.ground_paths, objectPathKey(id)))) {
    return `Regra: o modo “Take inteiro” vale apenas para peças estáticas. Valor: “${name}” tem keyframes ou trajetória. Correção: ajuste em “Estado”, “Desvio temporário” ou em Trajetória.`;
  }
  return `Regra: apenas peças estáticas liberadas podem ser movidas no modo “Take inteiro”. Valor: “${name}”. Correção: selecione uma peça editável na lista.`;
}

function describeContact(contact) {
  const frame = contact.worst_frame ?? contact.start_frame;
  const when = Number.isFinite(contact.screen_frame)
    ? ` entre os quadros q${contact.start_frame} e q${contact.end_frame}`
    : Number.isFinite(frame) ? ` no quadro q${formatNumber(frame)}` : '';
  const pair = contact.a && contact.b ? ` entre “${labelOf(contact.a)}” e “${labelOf(contact.b)}”` : '';
  return pair + when;
}

function contactNotice(report) {
  const first = report?.contacts?.[0] ?? report?.between_frames?.[0];
  if (first) return ` Atenção: possível contato${describeContact(first)}.`;
  if (report?.ok === false && report?.summary?.[0]) {
    return ` Atenção: ${report.summary[0]}`;
  }
  return '';
}

function impactTracksOf(impactPoses) {
  const tracks = impactPoses?.tracks;
  if (Array.isArray(tracks)) return tracks;
  if (tracks && typeof tracks === 'object') {
    return Object.entries(tracks).flatMap(([id, segments]) =>
      (Array.isArray(segments) ? segments : [segments])
        .filter(track => track && typeof track === 'object')
        .map(track => ({ id, ...track })));
  }
  return [];
}

function impactContactNotice(report, impactPoses) {
  const impactedTracks = impactTracksOf(impactPoses).filter((track) => Number.isFinite(track?.impact_at));
  if (!impactedTracks.length) return contactNotice(report);

  const impactedIds = new Set(
    impactedTracks.map((track) => track?.object_id ?? track?.id ?? track?.object).filter(Boolean),
  );
  const contacts = [...(report?.contacts ?? []), ...(report?.between_frames ?? [])];
  const matchesImpact = (item) => impactedTracks.some(track => {
    const objectId = track.object_id ?? track.id ?? track.object;
    if (!objectId) return true;
    if (item.a !== objectId && item.b !== objectId) return false;
    return !track.car_id || item.a === track.car_id || item.b === track.car_id;
  });
  const simulated = contacts.find(matchesImpact);
  const other = impactedIds.size > 0 ? contacts.find((item) => !matchesImpact(item)) : null;

  const targetNames = [...impactedIds].map((id) => `“${labelOf(id)}”`).join(', ');
  let message = targetNames
    ? ` Reação simulada na prévia para ${targetNames}.`
    : ' Reação simulada na prévia.';
  if (simulated) message = ` Reação simulada na prévia para o contato${describeContact(simulated)}.`;
  if (other) message += ` Atenção: possível contato${describeContact(other)}.`;
  return message;
}

export function attachPropEditor({
  panel,
  getView,
  getSpec,
  getEditableIds,
  getMotionEditableIds,
  getPoseEditableIds,
  getFrame,
  getFrames,
  seek,
  canEdit,
  isPlaying,
  pause,
  redraw,
  play,
  sync,
  call,
  applyState,
}) {
  const stage = panel.stage;
  const toggle = panel['prop-toggle'];
  const controls = panel['prop-controls'];
  const status = panel['prop-status'];
  const modeSelect = panel['prop-mode'];
  const select = panel['prop-object'];
  const stateFields = panel['prop-state'];
  const stateStartOut = panel['prop-state-start'];
  const staticFields = panel['prop-static-fields'];
  const height = panel['prop-height'];
  const yaw = panel['prop-yaw'];
  const intervalFields = panel['prop-interval'];
  const startOut = panel['prop-start'];
  const endInput = panel['prop-end'];
  const markEnd = panel['prop-mark-end'];
  const cancel = panel['prop-cancel'];
  const rehearse = panel['prop-rehearse'];
  const apply = panel['prop-apply'];

  const ray = new Raycaster();
  const coords = new Vector2();
  const dragPlane = new Plane(new Vector3(0, 1, 0), 0);
  const currentPoint = new Vector3();

  let open = false;
  let mode = normalizeMode(modeSelect.value);
  let selectedId;
  let draft;
  let rehearsed = false;
  let gesture;
  let busy = false;
  let scope = 0;
  let optionSignature = '';
  let statusError = false;
  let customStatus = '';

  function totalFramesOf(spec) {
    const raw = Number(getFrames?.() ?? spec?.animation?.frames ?? 1);
    return Number.isFinite(raw) && raw >= 1 ? raw : 1;
  }

  function currentFrameOf(spec) {
    const raw = Number(getFrame?.() ?? 1);
    return clamp(Number.isFinite(raw) ? raw : 1, 1, totalFramesOf(spec));
  }

  function editableIdsFor(activeMode = mode) {
    if (activeMode === 'estado') return new Set(getPoseEditableIds?.() ?? []);
    if (activeMode === 'trecho') return new Set(getMotionEditableIds?.() ?? []);
    return new Set(getEditableIds?.() ?? []);
  }

  function previewFrameOf(view, startFrame, endFrame) {
    const frame = typeof view?.getMotionPreviewFrame === 'function'
      ? view.getMotionPreviewFrame(startFrame, endFrame)
      : (startFrame + endFrame) / 2;
    return Number.isFinite(frame) ? frame : (startFrame + endFrame) / 2;
  }

  function setStatus(text = '', error = false) {
    customStatus = text;
    statusError = error;
    status.textContent = text;
    status.dataset.error = String(error);
  }

  function publishedPose(spec, id, screenFrame) {
    const entry = spec?.objects?.find((item) => item.id === id);
    if (!entry) return null;
    if (mode === 'estado' && screenFrame != null) {
      const sampled = getView().view?.getPosePosition?.(id, screenFrame);
      if (sampled) {
        const loc = Array.isArray(sampled) ? sampled : sampled.location;
        if (Array.isArray(loc)) {
          const [x = 0, y = 0, z = 0] = loc;
          return {
            location: [x, y, z],
            rotation_z: Array.isArray(sampled) ? (entry.rotation_z ?? 0) : (sampled.rotation_z ?? entry.rotation_z ?? 0),
          };
        }
      }
    }
    const [x = 0, y = 0, z = 0] = entry.location ?? [];
    return { location: [x, y, z], rotation_z: entry.rotation_z ?? 0 };
  }

  function currentPose(spec, id, screenFrame = currentFrameOf(spec)) {
    if ((draft?.mode === 'take' || draft?.mode === 'estado') && draft.id === id) {
      return { location: [...draft.location], rotation_z: draft.rotation_z };
    }
    return publishedPose(spec, id, screenFrame);
  }

  function clearDraftPreview(view, targetDraft = draft) {
    view?.setMotionGuide?.(null);
    view?.setImpactDraft?.(null);
    if (!targetDraft) return;
    if (targetDraft.mode === 'trecho') view?.setMotionDraft?.(targetDraft.id, null);
    else if (targetDraft.mode === 'estado') view?.setPoseDraft?.(targetDraft.id, null);
    else view?.setPropDraft(targetDraft.id, null);
  }

  function syncOptions(spec, editable) {
    const items = (spec?.objects ?? []).filter((item) => editable.has(item.id));
    const signature = `${mode}:${JSON.stringify(items.map((item) => item.id))}`;
    if (signature !== optionSignature) {
      optionSignature = signature;
      const option = (value, text) => {
        const node = document.createElement('option');
        node.value = value;
        node.textContent = text;
        return node;
      };
      const emptyLabel = mode === 'estado'
        ? (items.length ? 'Selecione uma peça' : 'Nenhuma peça editável neste modo')
        : mode === 'trecho'
          ? (items.length ? 'Selecione um elemento' : 'Nenhum elemento animado editável')
          : (items.length ? 'Selecione uma peça estática' : 'Nenhuma peça estática editável');
      select.replaceChildren(
        option('', emptyLabel),
        ...items.map((item) => option(item.id, labelOf(item.id))),
      );
    }
    select.value = selectedId && editable.has(selectedId) ? selectedId : '';
  }

  function refresh() {
    const spec = getSpec();
    const editable = editableIdsFor(mode);
    const editableNow = Boolean(canEdit()) && Boolean(spec);
    const { view } = getView();
    const totalFrames = totalFramesOf(spec);

    if (!spec) {
      clearDraftPreview(view);
      open = false;
      selectedId = draft = gesture = undefined;
      rehearsed = false;
    } else if (!editableNow && open && !draft) {
      open = false;
      selectedId = gesture = undefined;
    }

    if (draft && !editable.has(draft.id)) {
      clearDraftPreview(view);
      if (selectedId === draft.id) selectedId = undefined;
      draft = undefined;
      rehearsed = false;
    }
    if (selectedId && !editable.has(selectedId) && !draft) selectedId = undefined;

    const playing = Boolean(isPlaying());
    view?.setPropSelection(open && !playing && selectedId && editable.has(selectedId) ? selectedId : null);

    toggle.disabled = busy || (!open && !editableNow);
    toggle.setAttribute('aria-expanded', String(open));
    controls.hidden = !open;
    stage.dataset.propEdit = String(open && editableNow && !busy && !playing);

    modeSelect.disabled = !open || !editableNow || busy || Boolean(gesture) || Boolean(draft);
    modeSelect.value = mode;
    if (stateFields) stateFields.hidden = mode !== 'estado';
    staticFields.hidden = mode === 'trecho';
    intervalFields.hidden = mode !== 'trecho';

    syncOptions(spec, editable);
    select.disabled = !open || !editableNow || busy || Boolean(gesture) || Boolean(draft) || editable.size === 0;

    const frameNow = spec ? currentFrameOf(spec) : 1;
    const pose = (mode === 'take' || mode === 'estado') && open && selectedId && editable.has(selectedId)
      ? currentPose(spec, selectedId, frameNow)
      : null;
    const fieldsDisabled = !open || !editableNow || busy || Boolean(gesture) || !pose;
    height.disabled = yaw.disabled = fieldsDisabled;
    if (fieldsDisabled || document.activeElement !== height) height.value = pose ? String(pose.location[2]) : '';
    if (fieldsDisabled || document.activeElement !== yaw) yaw.value = pose ? String(pose.rotation_z) : '';

    const stateDraft = draft?.mode === 'estado' ? draft : null;
    if (stateStartOut) {
      stateStartOut.textContent = mode === 'estado' && open
        ? (stateDraft ? formatNumber(stateDraft.frame)
          : (selectedId && editable.has(selectedId) ? formatNumber(frameNow) : '—'))
        : '—';
    }

    const trechoDraft = draft?.mode === 'trecho' ? draft : null;
    const endDisabled = !open || !editableNow || busy || Boolean(gesture) || !trechoDraft;
    endInput.max = String(totalFrames);
    endInput.disabled = endDisabled;
    markEnd.disabled = endDisabled;
    startOut.textContent = mode === 'trecho' && open
      ? (trechoDraft ? formatNumber(trechoDraft.startFrame)
        : (selectedId && editable.has(selectedId) ? formatNumber(frameNow) : '—'))
      : '—';
    if (endDisabled || document.activeElement !== endInput) {
      endInput.value = trechoDraft ? formatNumber(trechoDraft.endFrame) : '';
    }

    const draftValid = !draft || draft.valid !== false;
    cancel.disabled = !open || busy || !draft;
    rehearse.disabled = !open || !editableNow || busy || Boolean(gesture) || !draft || !draftValid;
    apply.disabled = !open || !editableNow || busy || Boolean(gesture) || !draft || !draftValid || !rehearsed;

    if (open && !customStatus) {
      status.dataset.error = 'false';
      if (mode === 'estado') {
        status.textContent = selectedId && editable.has(selectedId)
          ? `Peça “${labelOf(selectedId)}” selecionada no quadro ${formatNumber(frameNow)}. Arraste no plano (XY) ou ajuste altura e giro para reposição imediata deste instante em diante.`
          : editable.size === 0
            ? 'Cena sem peças editáveis no modo Estado. Clique em uma peça ou troque o modo.'
            : 'Clique em uma peça no monitor ou escolha na lista para alterar o estado a partir do quadro atual.';
      } else if (mode === 'trecho') {
        if (selectedId && editable.has(selectedId)) {
          const locked = !trechoDraft && motionStartLocked(spec, selectedId, frameNow);
          status.dataset.error = String(locked);
          status.textContent = locked
            ? `“${labelOf(selectedId)}” já está sob simulação física. Volte a um quadro anterior ao impacto para começar o ajuste.`
            : `Elemento “${labelOf(selectedId)}” selecionado. Arraste no monitor para criar desvio a partir do quadro ${formatNumber(frameNow)}.`;
        } else {
          status.textContent = editable.size === 0
            ? 'Cena sem elementos editáveis no modo Trecho. Clique em uma peça ou mude para “Take inteiro”.'
            : 'Clique em um elemento no monitor ou escolha na lista para ajustar um trecho.';
        }
      } else {
        status.textContent = selectedId && editable.has(selectedId)
          ? `Peça “${labelOf(selectedId)}” selecionada. Arraste no plano (XY) ou ajuste altura e giro.`
          : editable.size === 0
            ? 'Cena sem peças estáticas editáveis. Clique em uma peça para ver a regra.'
            : 'Clique em uma peça estática no monitor ou escolha na lista.';
      }
    } else {
      status.textContent = open ? customStatus : '';
      status.dataset.error = String(open && statusError);
    }
  }

  function releaseCapture() {
    if (gesture?.canvas.hasPointerCapture(gesture.id)) gesture.canvas.releasePointerCapture(gesture.id);
    gesture = undefined;
  }

  function applyTakeDraft(id, nextLocation, nextYaw) {
    selectedId = id;
    draft = {
      mode: 'take',
      id,
      location: nextLocation.map((value) => clamp(value, -COORD_LIMIT, COORD_LIMIT)),
      rotation_z: clamp(nextYaw, -ANGLE_LIMIT, ANGLE_LIMIT),
      valid: true,
    };
    rehearsed = false;
    getView().view.setPropDraft(id, { location: [...draft.location], rotation_z: draft.rotation_z });
    setStatus(`Rascunho em “${labelOf(id)}” (vale para todo o take). Ensaie antes de aplicar.`);
    sync();
    redraw();
  }

  function applyStateDraft(id, targetFrame, nextLocation, nextYaw) {
    const { view } = getView();
    const clampedLocation = nextLocation.map((value) => clamp(value, -COORD_LIMIT, COORD_LIMIT));
    const clampedYaw = clamp(nextYaw, -ANGLE_LIMIT, ANGLE_LIMIT);
    selectedId = id;
    rehearsed = false;
    view?.setImpactDraft?.(null);
    const ok = Boolean(view.setPoseDraft?.(id, {
      frame: targetFrame,
      location: [...clampedLocation],
      rotation_z: clampedYaw,
    }));
    if (!ok) view.setPoseDraft?.(id, null);
    draft = {
      mode: 'estado',
      id,
      frame: targetFrame,
      location: clampedLocation,
      rotation_z: clampedYaw,
      valid: ok,
    };
    if (!ok) {
      setStatus(`Não foi possível posicionar “${labelOf(id)}” a partir do quadro ${formatNumber(targetFrame)}. Ajuste o quadro ou os valores antes de ensaiar.`, true);
    } else {
      setStatus(`Estado em “${labelOf(id)}” a partir de q${formatNumber(targetFrame)} (reposição imediata, persiste em diante). Ensaie antes de aplicar.`);
    }
    sync();
    redraw();
    return ok;
  }

  function motionStatusText(view, targetDraft) {
    const mid = formatNumber(previewFrameOf(view, targetDraft.startFrame, targetDraft.endFrame));
    const start = formatNumber(targetDraft.startFrame);
    const end = formatNumber(targetDraft.endFrame);
    return `Desvio em “${labelOf(targetDraft.id)}” (início q${start}, pico no meio q${mid}, retorno suave em q${end}). Ajuste o fim se precisar e ensaie antes de aplicar.`;
  }

  function applyMotionDraft(id, startFrame, endFrame, nextOffset, { guide = false } = {}) {
    const { view } = getView();
    const spec = getSpec();
    const clampedOffset = nextOffset.map((value) => clamp(value, -OFFSET_LIMIT, OFFSET_LIMIT));
    selectedId = id;
    rehearsed = false;
    const ok = Boolean(view.setMotionDraft?.(id, {
      start_frame: startFrame,
      end_frame: endFrame,
      offset: [...clampedOffset],
    }));
    if (!ok) view.setMotionDraft?.(id, null);
    draft = {
      mode: 'trecho',
      id,
      startFrame,
      endFrame,
      offset: clampedOffset,
      valid: ok,
    };
    if (!ok) {
      view.setMotionGuide?.(null);
      setStatus(`Intervalo inválido em “${labelOf(id)}” (precisa de fim após o início, fora de trecho congelado 0× e sem sobrepor outro desvio). Ajuste o quadro final.`, true);
    } else {
      if (guide && Math.abs(currentFrameOf(spec) - startFrame) < 1e-3) {
        view.setMotionGuide?.([...clampedOffset]);
      } else {
        view.setMotionGuide?.(null);
      }
      setStatus(motionStatusText(view, draft));
    }
    sync();
    redraw();
    return ok;
  }

  function cancelDraft(close) {
    releaseCapture();
    pause();
    const { view } = getView();
    clearDraftPreview(view);
    draft = undefined;
    rehearsed = false;
    if (close) {
      open = false;
      selectedId = undefined;
      view?.setPropSelection(null);
    }
    setStatus('');
    sync();
    redraw();
  }

  function reset() {
    releaseCapture();
    const { view } = getView();
    clearDraftPreview(view);
    view?.setPropSelection(null);
    scope++;
    open = false;
    mode = 'estado';
    modeSelect.value = 'estado';
    selectedId = draft = undefined;
    rehearsed = false;
    busy = false;
    setStatus('');
    refresh();
  }

  function aim(event, canvas, view) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    coords.set((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2);
    ray.setFromCamera(coords, view.camera);
    return true;
  }

  toggle.addEventListener('click', () => {
    if (busy || gesture) return;
    if (open) {
      cancelDraft(true);
      return;
    }
    if (!canEdit() || !getSpec()) return;
    open = true;
    setStatus('');
    sync();
    redraw();
  });

  modeSelect.addEventListener('change', () => {
    if (!open || !canEdit() || busy || gesture) {
      modeSelect.value = mode;
      return;
    }
    const nextMode = normalizeMode(modeSelect.value);
    if (nextMode === mode) return;
    if (draft) {
      modeSelect.value = mode;
      setStatus(`Já existe um rascunho em “${labelOf(draft.id)}”. Aplique ou cancele antes de trocar de modo.`, true);
      return;
    }
    mode = nextMode;
    if (selectedId && !editableIdsFor(mode).has(selectedId)) selectedId = undefined;
    setStatus('');
    sync();
    redraw();
  });

  select.addEventListener('change', () => {
    if (!open || !canEdit() || busy || gesture) return;
    const nextId = select.value || undefined;
    if (draft && nextId !== draft.id) {
      select.value = draft.id;
      setStatus(`Já existe um rascunho em “${labelOf(draft.id)}”. Aplique ou cancele antes de trocar.`, true);
      return;
    }
    const editable = editableIdsFor(mode);
    selectedId = nextId && editable.has(nextId) ? nextId : undefined;
    setStatus('');
    sync();
    redraw();
  });

  stage.addEventListener('pointerdown', (event) => {
    const { canvas, view } = getView();
    if (!open || !canEdit() || isPlaying() || busy || gesture || event.button !== 0 || !canvas || !view || event.target !== canvas) return;
    if (!aim(event, canvas, view)) return;
    view.scene.updateMatrixWorld();
    const hit = view.pickSceneObject(ray);
    const spec = getSpec();
    const editable = editableIdsFor(mode);

    if (!hit?.id) {
      if (!draft && selectedId) {
        selectedId = undefined;
        setStatus('');
        sync();
        redraw();
      }
      return;
    }
    if (!editable.has(hit.id)) {
      setStatus(blockedMessage(spec, hit.id, mode), true);
      return;
    }
    if (draft && draft.id !== hit.id) {
      setStatus(`Já existe um rascunho em “${labelOf(draft.id)}”. Aplique ou cancele antes de editar outra peça.`, true);
      return;
    }

    if (mode === 'trecho') {
      const existing = draft?.mode === 'trecho' && draft.id === hit.id ? draft : null;
      const startFrame = existing ? existing.startFrame : currentFrameOf(spec);
      selectedId = hit.id;
      if (!existing && motionStartLocked(spec, hit.id, startFrame)) {
        setStatus('');
        sync();
        redraw();
        return;
      }
      const endFrame = existing ? existing.endFrame : totalFramesOf(spec);
      const originOffset = existing ? [...existing.offset] : [0, 0];
      const basePos = view.getMotionPosition?.(hit.id, currentFrameOf(spec)) ?? publishedPose(spec, hit.id)?.location ?? [0, 0, 0];
      const start = hit.point
        ? new Vector3(hit.point.x, hit.point.y, hit.point.z)
        : new Vector3(basePos[0] + originOffset[0], basePos[2] ?? 0, -(basePos[1] + originOffset[1]));
      dragPlane.constant = -start.y;
      gesture = { mode: 'trecho', id: event.pointerId, canvas, start, startFrame, endFrame, originOffset, moved: false };
      canvas.setPointerCapture(event.pointerId);
      if (!draft) setStatus('');
      sync();
      redraw();
      event.preventDefault();
      return;
    }

    if (mode === 'estado') {
      const existing = draft?.mode === 'estado' && draft.id === hit.id ? draft : null;
      const targetFrame = existing ? existing.frame : currentFrameOf(spec);
      const origin = existing
        ? { location: [...existing.location], rotation_z: existing.rotation_z }
        : publishedPose(spec, hit.id, targetFrame);
      if (!origin) return;
      const start = hit.point
        ? new Vector3(hit.point.x, hit.point.y, hit.point.z)
        : new Vector3(origin.location[0], origin.location[2], -origin.location[1]);
      selectedId = hit.id;
      dragPlane.constant = -start.y;
      gesture = { mode: 'estado', id: event.pointerId, canvas, start, frame: targetFrame, origin, moved: false };
      canvas.setPointerCapture(event.pointerId);
      if (!draft) setStatus('');
      sync();
      redraw();
      event.preventDefault();
      return;
    }

    const origin = currentPose(spec, hit.id);
    if (!origin) return;

    const start = hit.point
      ? new Vector3(hit.point.x, hit.point.y, hit.point.z)
      : new Vector3(origin.location[0], origin.location[2], -origin.location[1]);
    selectedId = hit.id;
    dragPlane.constant = -start.y;
    gesture = { mode: 'take', id: event.pointerId, canvas, start, origin, moved: false };
    canvas.setPointerCapture(event.pointerId);
    if (!draft) setStatus('');
    sync();
    redraw();
    event.preventDefault();
  });

  stage.addEventListener('pointermove', (event) => {
    if (gesture?.id !== event.pointerId) return;
    const { view } = getView();
    if (!view || !aim(event, gesture.canvas, view) || !ray.ray.intersectPlane(dragPlane, currentPoint)) return;

    if (gesture.mode === 'trecho') {
      const nextDx = clamp(gesture.originOffset[0] + currentPoint.x - gesture.start.x, -OFFSET_LIMIT, OFFSET_LIMIT);
      const nextDy = clamp(gesture.originOffset[1] - currentPoint.z + gesture.start.z, -OFFSET_LIMIT, OFFSET_LIMIT);
      if (!gesture.moved && nextDx === gesture.originOffset[0] && nextDy === gesture.originOffset[1]) return;
      gesture.moved = true;
      applyMotionDraft(selectedId, gesture.startFrame, gesture.endFrame, [nextDx, nextDy], { guide: true });
      return;
    }

    const [x, y, z] = gesture.origin.location;
    const nextX = clamp(x + currentPoint.x - gesture.start.x, -COORD_LIMIT, COORD_LIMIT);
    const nextY = clamp(y - currentPoint.z + gesture.start.z, -COORD_LIMIT, COORD_LIMIT);
    if (!gesture.moved && nextX === x && nextY === y) return;
    gesture.moved = true;
    if (gesture.mode === 'estado') applyStateDraft(selectedId, gesture.frame, [nextX, nextY, z], gesture.origin.rotation_z);
    else applyTakeDraft(selectedId, [nextX, nextY, z], gesture.origin.rotation_z);
  });

  function releasePointer(event) {
    if (gesture?.id !== event.pointerId) return;
    const finished = gesture;
    releaseCapture();
    const { view } = getView();
    view?.setMotionGuide?.(null);
    if (finished.mode === 'trecho' && finished.moved && draft?.mode === 'trecho') {
      if (draft.valid) {
        const previewFrame = previewFrameOf(view, draft.startFrame, draft.endFrame);
        setStatus(motionStatusText(view, draft));
        seek?.(previewFrame);
        sync();
        return;
      }
      sync();
      redraw();
      return;
    }
    sync();
    if (finished.mode === 'trecho') redraw();
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) stage.addEventListener(type, releasePointer);

  function editNumber(input, axis, restoreInvalid) {
    if (!open || !canEdit() || busy || gesture || !selectedId || (mode !== 'take' && mode !== 'estado')) return;
    const spec = getSpec();
    if (!editableIdsFor(mode).has(selectedId)) return;
    const targetFrame = mode === 'estado'
      ? (draft?.mode === 'estado' && draft.id === selectedId ? draft.frame : currentFrameOf(spec))
      : undefined;
    const base = currentPose(spec, selectedId, targetFrame);
    if (!base) return;
    const raw = input.value.trim();
    const value = Number(raw);
    if (!raw || !Number.isFinite(value)) {
      if (restoreInvalid) input.value = String(axis === 'height' ? base.location[2] : base.rotation_z);
      return;
    }
    pause();
    const nextLocation = axis === 'height' ? [base.location[0], base.location[1], value] : base.location;
    const nextYaw = axis === 'height' ? base.rotation_z : value;
    if (mode === 'estado') applyStateDraft(selectedId, targetFrame, nextLocation, nextYaw);
    else applyTakeDraft(selectedId, nextLocation, nextYaw);
  }

  height.addEventListener('input', () => editNumber(height, 'height', false));
  height.addEventListener('change', () => editNumber(height, 'height', true));
  yaw.addEventListener('input', () => editNumber(yaw, 'yaw', false));
  yaw.addEventListener('change', () => editNumber(yaw, 'yaw', true));

  function editEndFrame(restoreInvalid) {
    if (!open || !canEdit() || busy || gesture || mode !== 'trecho' || draft?.mode !== 'trecho') return;
    const raw = endInput.value.trim();
    const value = Number(raw);
    if (!raw || !Number.isFinite(value)) {
      if (restoreInvalid) endInput.value = formatNumber(draft.endFrame);
      return;
    }
    pause();
    applyMotionDraft(draft.id, draft.startFrame, value, draft.offset);
  }

  endInput.addEventListener('input', () => editEndFrame(false));
  endInput.addEventListener('change', () => editEndFrame(true));

  markEnd.addEventListener('click', () => {
    if (!open || !canEdit() || busy || gesture || mode !== 'trecho' || draft?.mode !== 'trecho') return;
    pause();
    applyMotionDraft(draft.id, draft.startFrame, currentFrameOf(getSpec()), draft.offset);
  });

  cancel.addEventListener('click', () => {
    if (open && !busy && draft) cancelDraft(false);
  });

  rehearse.addEventListener('click', async () => {
    if (!open || !canEdit() || busy || gesture || !draft) return;
    const { view } = getView();
    if (draft.mode === 'estado') {
      const requestScope = scope;
      const activeDraft = draft;
      const spec = getSpec();
      busy = true;
      pause();
      view?.setImpactDraft?.(null);
      setStatus('Ensaiando estado e conferindo contatos…');
      sync();
      try {
        const result = await call('rehearse_low_poly_pose_event', {
          object_id: activeDraft.id,
          frame: activeDraft.frame,
          location: [...activeDraft.location],
          rotation_z: activeDraft.rotation_z,
        });
        if (requestScope !== scope || draft !== activeDraft) return;
        if (!Number.isFinite(result?.at) || !Array.isArray(result?.contacts?.contacts)) {
          throw new Error('A resposta do ensaio não trouxe instante e relatório de contatos válidos.');
        }
        const canonical = { at: result.at, location: [...activeDraft.location], rotation_z: activeDraft.rotation_z };
        const ok = Boolean(view?.setPoseDraft?.(activeDraft.id, canonical));
        if (!ok) {
          view?.setPoseDraft?.(activeDraft.id, null);
          view?.setImpactDraft?.(null);
          activeDraft.valid = false;
          rehearsed = false;
          busy = false;
          setStatus(`Não foi possível posicionar “${labelOf(activeDraft.id)}” no quadro ensaiado.`, true);
          sync();
          redraw();
          return;
        }
        view?.setImpactDraft?.(result.impact_poses ?? null);
        activeDraft.at = result.at;
        activeDraft.valid = true;
        rehearsed = true;
        busy = false;
        const fps = Number(spec?.animation?.fps) || 24;
        const preRoll = Math.min(24, Math.max(1, Math.round(fps * 0.5)));
        const startFrame = Math.max(1, activeDraft.frame - preRoll);
        setStatus(`Ensaio a partir de q${formatNumber(startFrame)}: reposição imediata em q${formatNumber(activeDraft.frame)} (persiste em diante; rascunho não publicado).${impactContactNotice(result.contacts, result.impact_poses)}`);
        seek?.(startFrame);
        redraw();
        play();
        sync();
      } catch (error) {
        if (requestScope === scope && draft === activeDraft) {
          view?.setImpactDraft?.(null);
          rehearsed = false;
          setStatus(error?.message || 'Não foi possível ensaiar o estado.', true);
        }
      } finally {
        if (requestScope === scope && busy) {
          busy = false;
          sync();
        }
      }
      return;
    }

    if (draft.mode === 'trecho') {
      view.setMotionGuide?.(null);
      const ok = Boolean(view.setMotionDraft?.(draft.id, {
        start_frame: draft.startFrame,
        end_frame: draft.endFrame,
        offset: [...draft.offset],
      }));
      if (!ok) view.setMotionDraft?.(draft.id, null);
      draft.valid = ok;
      if (!ok) {
        rehearsed = false;
        setStatus(`Intervalo inválido em “${labelOf(draft.id)}”. Ajuste o quadro final antes de ensaiar.`, true);
        sync();
        redraw();
        return;
      }
      rehearsed = true;
      seek?.(draft.startFrame);
      const mid = formatNumber(previewFrameOf(view, draft.startFrame, draft.endFrame));
      setStatus(`Ensaio do início q${formatNumber(draft.startFrame)}: o meio q${mid} atinge o desvio e q${formatNumber(draft.endFrame)} retorna suavemente à rota.`);
      redraw();
      play();
      sync();
      return;
    }

    rehearsed = true;
    view.setPropDraft(draft.id, { location: [...draft.location], rotation_z: draft.rotation_z });
    setStatus('Ensaio na prévia (rascunho não publicado; vale para todo o take). Confira antes de aplicar.');
    redraw();
    play();
    sync();
  });

  apply.addEventListener('click', async () => {
    if (!open || !canEdit() || busy || gesture || !draft || !rehearsed) return;
    if (draft.valid === false) return;
    const requestScope = scope;
    const activeDraft = draft;
    const toolName = activeDraft.mode === 'estado'
      ? 'apply_low_poly_pose_event'
      : activeDraft.mode === 'trecho'
        ? 'apply_low_poly_motion_offset'
        : 'apply_low_poly_prop_transform';
    const payload = activeDraft.mode === 'estado'
      ? {
          object_id: activeDraft.id,
          frame: activeDraft.frame,
          location: [...activeDraft.location],
          rotation_z: activeDraft.rotation_z,
        }
      : activeDraft.mode === 'trecho'
        ? {
            object_id: activeDraft.id,
            start_frame: activeDraft.startFrame,
            end_frame: activeDraft.endFrame,
            offset: [...activeDraft.offset],
          }
        : { object_id: activeDraft.id, location: [...activeDraft.location], rotation_z: activeDraft.rotation_z };

    busy = true;
    pause();
    setStatus('Salvando revisão…');
    sync();
    try {
      const result = await call(toolName, payload);
      if (requestScope !== scope) return;
      const hasScene = Boolean(result?.scene && Array.isArray(result.scene.objects));
      const hasGzip = typeof result?.scene_gzip === 'string' && result.scene_gzip.length > 0;
      if (!result?.revision || (!hasScene && !hasGzip)) {
        throw new Error('A resposta do servidor não trouxe a revisão atualizada.');
      }
      clearDraftPreview(getView().view, activeDraft);
      draft = undefined;
      rehearsed = false;
      setStatus('Revisão salva.');
      await applyState(result);
    } catch (error) {
      if (requestScope === scope) setStatus(error?.message || 'Não foi possível aplicar a transformação.', true);
    } finally {
      if (requestScope === scope) {
        busy = false;
        sync();
      }
    }
  });

  function onPause() {
    if (!open) return;
    refresh();
    redraw();
  }

  refresh();
  return {
    refresh,
    reset,
    onPause,
    get active() { return Boolean(draft || gesture); },
    get canPlay() { return !busy && !gesture && (!draft || (rehearsed && draft.valid !== false)); },
    get enabled() { return open; },
  };
}
