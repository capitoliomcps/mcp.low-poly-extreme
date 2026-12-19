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
  const capture = location.hash === "#capture";

  document.title = spec.name;
  document.querySelector("h1").textContent = spec.name;
  document.body.classList.toggle("capture", capture);
  await preloadRiders(spec);
  // Only the offline sequence renderer opts into this bridge. It caches
  // display transforms, never a live rig, a mixer or a WebGL resource.
  const sequence = capture && window.lowPolySequence === true;
  let saved, sample, restored;
  function captureWorld(placed, sourceFrame, actorFrame, evaluate) {
    const nodes = [];
    for (const { object } of placed.values()) object.traverse(node => nodes.push(node));
    if (saved) {
      if (saved.sourceFrame !== sourceFrame || saved.actorFrame !== actorFrame ||
          saved.values.length !== nodes.length*10 || !saved.values.every(Number.isFinite))
        throw Error('Amostra de mundo incompatível.');
      nodes.forEach((node,i) => {
        node.position.fromArray(saved.values, i*10);
        node.quaternion.fromArray(saved.values, i*10+3);
        node.scale.fromArray(saved.values, i*10+7);
      });
      sample = saved;
      restored = true;
    } else {
      evaluate();
      const values = [];
      for (const node of nodes) values.push(...node.position, ...node.quaternion, ...node.scale);
      sample = {sourceFrame, actorFrame, values};
    }
  }
  const viewer = createScene(canvas, spec, {mask:capture && window.lowPolyMask, profile:capture,
    captureWorld:sequence && spec.direction && !spec.direction.continuation ? captureWorld : undefined});
  const {width: renderWidth, height, frames, fps} = viewer;
  document.body.style.setProperty("--scene-ratio", renderWidth / height);
  seek.max = frames;
  seek.disabled = toggle.disabled = frames === 1;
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
  window.lowPolyMetadata = Object.freeze({ width: renderWidth, height, frames, fps });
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
  // A capture-only bridge. Pose, visibility and PNG come from one draw,
  // before the browser can present or clear the drawing buffer.
  if (capture) window.lowPolyTakeSample = ({ frame, camera, mode, rules, crop_width }) => {
    pause();
    if (!spec.direction && viewer.cameraKey !== camera) throw Error('Câmera inativa.');
    if (viewer.getViewMode() !== mode) viewer.setViewMode(mode);
    const authored = editorialFrameAt(frame, spec.animation?.editorial_reverse);
    viewer.draw(authored, camera);
    const pose = viewer.getCameraPose();
    const width = crop_width ?? renderWidth;
    if (canvas.width !== renderWidth || canvas.height !== height || viewer.renderer.getContext().isContextLost())
      throw Error('Imagem indisponível.');
    function image() {
      const copy = document.createElement('canvas');
      copy.width = width;
      copy.height = height;
      copy.getContext('2d').drawImage(canvas, (width-renderWidth)/2, 0);
      return copy.toDataURL('image/png');
    }
    const png = image();
    const rows = viewer.readGestureVisibility(rules, { cropWidth: width });
    if (image() !== png || viewer.renderer.getContext().isContextLost() ||
        viewer.getViewMode() !== mode || JSON.stringify(viewer.getCameraPose()) !== JSON.stringify(pose))
      throw Error('Amostra instável.');
    return { frame, authored, camera, mode, pose, width, height, rows, png };
  };
  if (sequence) {
    window.lowPolySequenceFrame = ({ frame, camera, world }) => {
      if (!spec.direction && camera !== viewer.cameraKey) throw Error('Câmera inativa.');
      restored = false;
      saved = world;
      const before = viewer.getEvaluationCounts().world;
      try {
        viewer.draw(editorialFrameAt(frame, spec.animation?.editorial_reverse), camera);
        return { restored, evaluations:viewer.getEvaluationCounts().world-before,
          world:world ? undefined : sample, legend:viewer.getLegend(), pose:viewer.getCameraPose() };
      } finally { saved = undefined; }
    };
    window.lowPolySequenceEvaluations = () => viewer.getEvaluationCounts().world;
    window.lowPolySequenceDispose = () => viewer.dispose();
  }
  window.lowPolyReady = true;
}

start().catch((error) => {
  window.lowPolyError = error instanceof Error ? error.message : String(error);
  const message = document.querySelector("#error");
  message.textContent = "Não foi possível abrir a cena. " + window.lowPolyError;
  message.hidden = false;
});
