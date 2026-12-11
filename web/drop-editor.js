import { Plane, Raycaster, Vector2, Vector3 } from 'three';

export function attachDropEditor({ panel, getView, getSpec, canEdit, isPlaying, pause, redraw, play, sync, call, applyState }) {
  const controls = panel['drop-controls'];
  const status = panel['drop-status'];
  const height = panel['drop-height'];
  const ensure = panel['drop-rehearse'];
  const apply = panel['drop-apply'];
  const cancel = panel['drop-cancel'];
  const ray = new Raycaster();
  const coords = new Vector2();
  const dragPlane = new Plane(new Vector3(0, 1, 0));
  const currentPoint = new Vector3();
  let gesture;
  let location;
  let track;
  let rehearsedLocation;
  let rehearsedTrack;
  let busy = false;
  let scope = 0;

  function refresh() {
    const enabled = canEdit() && Boolean(getSpec()?.physics_drop);
    controls.hidden = !enabled;
    height.disabled = ensure.disabled = busy || Boolean(gesture) || !location;
    cancel.disabled = busy || !location;
    apply.disabled = busy || !track || Boolean(gesture);
  }

  function reset() {
    if (gesture?.canvas.hasPointerCapture(gesture.id)) gesture.canvas.releasePointerCapture(gesture.id);
    scope++;
    location = track = gesture = rehearsedLocation = rehearsedTrack = undefined;
    busy = false;
    status.textContent = 'Pause e arraste a caixa para ajustar a posição inicial.';
    refresh();
  }

  function aim(event, canvas, view) {
    const rect = canvas.getBoundingClientRect();
    coords.set((event.clientX - rect.left) / rect.width * 2 - 1,
      1 - (event.clientY - rect.top) / rect.height * 2);
    ray.setFromCamera(coords, view.camera);
  }

  function preview() {
    const { view } = getView();
    const origin = rehearsedLocation ?? getSpec().objects[0].location;
    view.setDropPreview(rehearsedTrack, location.map((value, axis) => value - origin[axis]));
    track = undefined;
    height.value = location[2];
    status.textContent = 'Posição inicial alterada. Ensaie antes de aplicar a revisão.';
    redraw();
    refresh();
  }

  panel.stage.addEventListener('pointerdown', event => {
    const { canvas, view } = getView();
    if (!canEdit() || isPlaying() || busy || gesture || event.button !== 0 || event.target !== canvas) return;
    const object = view.getDropObject();
    if (!object) return;
    view.scene.updateMatrixWorld();
    aim(event, canvas, view);
    const [hit] = ray.intersectObject(object, true);
    if (!hit) return;
    dragPlane.constant = -hit.point.y;
    gesture = { id: event.pointerId, canvas, start: hit.point, origin: location ?? getSpec().objects[0].location };
    canvas.setPointerCapture(event.pointerId);
    sync();
    event.preventDefault();
  });

  panel.stage.addEventListener('pointermove', event => {
    if (gesture?.id !== event.pointerId) return;
    aim(event, gesture.canvas, getView().view);
    if (!ray.ray.intersectPlane(dragPlane, currentPoint)) return;
    const [x, y, z] = gesture.origin;
    const clamp = value => Math.min(60, Math.max(-60, value));
    location = [clamp(x + currentPoint.x - gesture.start.x), clamp(y - currentPoint.z + gesture.start.z), z];
    preview();
  });

  function release(event) {
    if (gesture?.id !== event.pointerId) return;
    gesture = undefined;
    sync();
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) panel.stage.addEventListener(type, release);

  height.addEventListener('change', () => {
    if (!location || !Number.isFinite(height.valueAsNumber)) return;
    pause();
    location[2] = Math.min(20, Math.max(0, height.valueAsNumber));
    preview();
  });

  cancel.addEventListener('click', () => {
    pause();
    getView().view?.setDropPreview();
    reset();
    redraw();
  });

  async function submit(save) {
    if (busy || !location || (save && !track)) return;
    const request = scope;
    busy = true;
    pause();
    sync();
    status.textContent = save ? 'Salvando revisão…' : 'Calculando a queda…';
    try {
      const result = await call(save ? 'apply_low_poly_drop' : 'rehearse_low_poly_drop', { location: [...location] });
      if (request !== scope) return;
      if (save) {
        await applyState(result);
        return;
      }
      if (!Array.isArray(result?.poses) || !result.poses.length) throw new Error('O ensaio não retornou poses da caixa.');
      track = rehearsedTrack = result;
      rehearsedLocation = [...location];
      getView().view.setDropPreview(track);
      const impact = (track.impact_tick / track.hz).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
      status.textContent = 'Ensaio · impacto em ' + impact + ' s de tempo-fonte. A revisão anterior está disponível.';
      play();
    } catch (error) {
      if (request === scope) status.textContent = error.message;
    } finally {
      if (request === scope) {
        busy = false;
        sync();
      }
    }
  }

  ensure.addEventListener('click', () => void submit(false));
  apply.addEventListener('click', () => void submit(true));
  return {
    reset, refresh,
    get active() { return Boolean(location || gesture); },
    get canPlay() { return !busy && !gesture && (!location || Boolean(track)); },
  };
}
