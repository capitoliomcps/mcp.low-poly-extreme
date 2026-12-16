import * as THREE from 'three';
import { createScene } from "./scene.js";
import { preloadRiders } from "./rider.js";
import { editorialFrameAt } from "./transport-clock.js";

async function start() {
  const spec = JSON.parse(document.querySelector("#scene-spec").textContent);
  const canvas = document.querySelector("#viewport");
  const toggle = document.querySelector("#toggle");
  const seek = document.querySelector("#seek");
  const counter = document.querySelector("#counter");
  const frames = spec.animation?.frames ?? 1;
  const fps = spec.animation?.fps ?? 24;
  const capture = location.hash === "#capture";

  document.title = spec.name;
  document.querySelector("h1").textContent = spec.name;
  document.body.classList.toggle("capture", capture);
  document.body.style.setProperty("--scene-ratio", spec.width / spec.height);
  seek.max = frames;
  seek.disabled = toggle.disabled = frames === 1;

  await preloadRiders(spec);
  const viewer = createScene(canvas, spec, {mask:capture && window.lowPolyMask, profile:capture});
  let current = 1;
  let playback;

  function draw(frame, authored = false) {
    if (!Number.isFinite(frame)) throw new TypeError("O quadro precisa ser um número.");
    current = Math.min(Math.max(frame, 1), frames);
    viewer.draw(authored ? current : editorialFrameAt(current, spec.animation?.editorial_reverse));

    const displayed = Math.floor(current);
    seek.value = displayed;
    counter.textContent = displayed + " / " + frames;
    return current;
  }

  function pause() {
    if (playback !== undefined) cancelAnimationFrame(playback);
    playback = undefined;
    toggle.textContent = "Reproduzir";
  }

  function play() {
    if (current === frames) draw(1);
    const startedAt = performance.now();
    const startFrame = current;
    toggle.textContent = "Pausar";

    function step(now) {
      draw(startFrame + (now - startedAt) * fps / 1000);
      if (current >= frames) pause();
      else playback = requestAnimationFrame(step);
    }

    playback = requestAnimationFrame(step);
  }

  toggle.addEventListener("click", () => {
    if (playback === undefined) play();
    else pause();
  });
  seek.addEventListener("input", () => {
    pause();
    draw(seek.valueAsNumber);
  });

  window.lowPolyDrawFrame = (frame) => {
    pause();
    return draw(frame);
  };
  window.lowPolyDrawAuthoredFrame = (frame) => { pause(); return draw(frame, true); };
  window.lowPolyMetadata = Object.freeze({ width: spec.width, height: spec.height, frames, fps });
  window.lowPolySetViewMode = mode => { pause(); return viewer.setViewMode(mode); };
  window.lowPolyGetViewMode = viewer.getViewMode;
  window.lowPolySetDepthSettings = settings => { pause(); return viewer.setDepthSettings(settings); };
  window.lowPolyGetDepthSettings = viewer.getDepthSettings;
  window.lowPolyReadDepth16 = frame => { pause(); if (frame !== undefined) draw(frame); return viewer.readDepth16(); };
  draw(1);
  window.lowPolyInspectFrame = () => {
    viewer.scene.updateMatrixWorld(true);
    viewer.camera.updateMatrixWorld(true);
    const projection = new THREE.Matrix4().multiplyMatrices(viewer.camera.projectionMatrix, viewer.camera.matrixWorldInverse);
    const frustum = new THREE.Frustum().setFromProjectionMatrix(projection);
    const objects = (spec.objects ?? []).map((entry) => {
      const node = viewer.scene.children.find((child) => child.name === entry.id);
      if (!node) return { id: entry.id, visible: false };
      const bounds = new THREE.Box3().setFromObject(node);
      return { id: entry.id, visible: !bounds.isEmpty() && frustum.intersectsBox(bounds) };
    });
    const carry = viewer.inspectCarry();
    const flight = viewer.getFlightState();
    const softContact = viewer.getSoftContactState();
    return { frame: current, ...(viewer.getLegend() && {legend:viewer.getLegend()}), objects, visible_count: objects.filter((entry) => entry.visible).length,
      ...(carry && { carry }), ...(flight && { flight }), ...(softContact && { soft_contact: softContact }),
      ...(viewer.getPairState() && {body_interaction: viewer.getPairState()}) };
  };
  window.lowPolyReady = true;
}

start().catch((error) => {
  window.lowPolyError = error instanceof Error ? error.message : String(error);
  const message = document.querySelector("#error");
  message.textContent = "Não foi possível abrir a cena. " + window.lowPolyError;
  message.hidden = false;
});
