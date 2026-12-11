import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Object3D, PerspectiveCamera, Vector3 } from 'three';
import { attachPropEditor } from '../web/prop-editor.js';

class MockElement extends EventTarget {
  constructor(id) {
    super();
    this.id = id;
    this.dataset = {};
    this.attributes = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.children = [];
    this.options = [];
    this.captured = new Set();
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name];
  }

  replaceChildren(...items) {
    this.children = items;
    this.options = items;
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 450 };
  }

  setPointerCapture(pointerId) {
    this.captured.add(pointerId);
  }

  hasPointerCapture(pointerId) {
    return this.captured.has(pointerId);
  }

  releasePointerCapture(pointerId) {
    this.captured.delete(pointerId);
  }
}

globalThis.document = {
  activeElement: null,
  createElement: () => ({ value: '', textContent: '' }),
};

function projectClient(camera, threePoint) {
  const projected = threePoint.clone().project(camera);
  return {
    clientX: ((projected.x + 1) / 2) * 800,
    clientY: ((1 - projected.y) / 2) * 450,
  };
}

function pointerEvent(type, { target, ...props } = {}) {
  const event = new Event(type, { cancelable: true });
  Object.assign(event, {
    button: 0,
    pointerId: 1,
    clientX: 400,
    clientY: 225,
    ...props,
  });
  if (target !== undefined) {
    Object.defineProperty(event, 'target', { value: target, configurable: true });
  }
  return event;
}

function createFixture(overrides = {}) {
  const ids = [
    'stage',
    'prop-toggle',
    'prop-controls',
    'prop-status',
    'prop-mode',
    'prop-object',
    'prop-state',
    'prop-state-start',
    'prop-static-fields',
    'prop-height',
    'prop-yaw',
    'prop-interval',
    'prop-start',
    'prop-end',
    'prop-mark-end',
    'prop-cancel',
    'prop-rehearse',
    'prop-apply',
  ];
  const panel = Object.fromEntries(ids.map((id) => [id, new MockElement(id)]));
  panel['prop-mode'].value = overrides.initialMode ?? 'estado';
  const canvas = new MockElement('canvas');

  const camera = new PerspectiveCamera(45, 800 / 450, 0.1, 200);
  camera.position.set(0, 8, 12);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  const spec = overrides.spec ?? {
    name: 'praca',
    preset: 'studio',
    animation: { frames: 120, fps: 24 },
    objects: [
      { id: 'banco_a', kind: 'cube', location: [1, 2, 0.5], rotation_z: 15 },
      { id: 'poste_b', kind: 'pillar', location: [-2, 1, 0], rotation_z: 0 },
      {
        id: 'carro_animado',
        kind: 'car',
        location: [0, 0, 0],
        rotation_z: 0,
        keyframes: [{ frame: 120, location: [10, 0, 0] }],
      },
    ],
  };

  let editableIds = overrides.editableIds ?? ['banco_a', 'poste_b'];
  let motionEditableIds = overrides.motionEditableIds ?? ['carro_animado'];
  let poseEditableIds = overrides.poseEditableIds ?? ['banco_a', 'carro_animado'];
  let canEditFlag = overrides.canEdit ?? true;
  let playing = overrides.playing ?? false;
  let frame = overrides.frame ?? 1;
  let currentSpec = spec;
  let currentRevision = 'rev000000001';

  const logs = {
    drafts: [],
    poseDrafts: [],
    impactDrafts: [],
    poseLookups: [],
    motionDrafts: [],
    motionGuides: [],
    selections: [],
    seeks: [],
    pauses: 0,
    redraws: 0,
    plays: 0,
    syncs: 0,
    calls: [],
    appliedStates: [],
  };

  let nextPick = null;
  let motionDraftValidator = overrides.motionDraftValidator ?? (({ start_frame, end_frame }) => {
    const frames = currentSpec?.animation?.frames ?? 1;
    return start_frame >= 1 && end_frame <= frames && end_frame - start_frame > 2;
  });
  let poseDraftValidator = overrides.poseDraftValidator ?? ((payload) => {
    const targetFrame = payload.at ?? payload.frame;
    const frames = currentSpec?.animation?.frames ?? 1;
    return Number.isFinite(targetFrame) && targetFrame >= 1 && targetFrame <= frames;
  });
  let posePositionImpl = overrides.getPosePosition;
  let motionPreviewFrameImpl = overrides.getMotionPreviewFrame;

  const view = {
    camera,
    scene: new Object3D(),
    setPropDraft(id, pose) {
      logs.drafts.push({ id, pose: pose ? structuredClone(pose) : null });
    },
    setPoseDraft(id, payload) {
      logs.poseDrafts.push({ id, payload: payload ? structuredClone(payload) : null });
      if (!payload) return true;
      return Boolean(poseDraftValidator(payload, id));
    },
    setImpactDraft(impactPoses) {
      logs.impactDrafts.push(impactPoses ? structuredClone(impactPoses) : null);
    },
    getPosePosition(id, screenFrame) {
      logs.poseLookups.push({ id, screenFrame });
      if (posePositionImpl) return posePositionImpl(id, screenFrame);
      const item = currentSpec?.objects?.find((entry) => entry.id === id);
      return item
        ? { location: [...(item.location ?? [0, 0, 0])], rotation_z: item.rotation_z ?? 0 }
        : null;
    },
    setMotionDraft(id, correction) {
      logs.motionDrafts.push({ id, correction: correction ? structuredClone(correction) : null });
      if (!correction) return true;
      return Boolean(motionDraftValidator(correction, id));
    },
    setMotionGuide(offset) {
      logs.motionGuides.push(offset ? [...offset] : null);
    },
    getMotionPosition(id) {
      const item = currentSpec?.objects?.find((entry) => entry.id === id);
      return item?.location ? [...item.location] : [0, 0, 0];
    },
    ...(motionPreviewFrameImpl ? { getMotionPreviewFrame: motionPreviewFrameImpl } : {}),
    setPropSelection(id) {
      logs.selections.push(id);
    },
    pickSceneObject(raycaster) {
      logs.lastRay = raycaster.ray.clone();
      return nextPick;
    },
  };

  let callImpl = async (name, args) => ({
    scene_id: 'praca',
    revision: 'rev000000002',
    scene: {
      ...currentSpec,
      objects: currentSpec.objects.map((obj) =>
        name === 'apply_low_poly_prop_transform' && obj.id === args.object_id
          ? { ...obj, location: args.location, rotation_z: args.rotation_z }
          : obj,
      ),
    },
  });

  let applyStateImpl = async (result) => {
    logs.appliedStates.push(result);
    if (result.scene) currentSpec = result.scene;
    currentRevision = result.revision;
  };

  let controller;
  controller = attachPropEditor({
    panel,
    getView: () => ({ canvas, view }),
    getSpec: () => currentSpec,
    getEditableIds: () => editableIds,
    getMotionEditableIds: () => motionEditableIds,
    getPoseEditableIds: () => poseEditableIds,
    getFrame: () => frame,
    getFrames: () => currentSpec?.animation?.frames ?? 1,
    seek(nextFrame) {
      playing = false;
      frame = nextFrame;
      logs.seeks.push(nextFrame);
      controller.refresh();
    },
    canEdit: () => canEditFlag,
    isPlaying: () => playing,
    pause() {
      playing = false;
      logs.pauses++;
    },
    redraw() {
      logs.redraws++;
    },
    play() {
      playing = true;
      logs.plays++;
    },
    sync() {
      logs.syncs++;
      controller.refresh();
    },
    async call(name, args) {
      logs.calls.push({ name, args });
      return callImpl(name, args);
    },
    async applyState(result) {
      return applyStateImpl(result);
    },
  });

  return {
    panel,
    canvas,
    camera,
    view,
    controller,
    logs,
    setCanEdit(value) {
      canEditFlag = value;
    },
    setPlaying(value) {
      playing = value;
    },
    setFrame(value) {
      frame = value;
    },
    getFrame: () => frame,
    setEditableIds(idsList) {
      editableIds = idsList;
    },
    setMotionEditableIds(idsList) {
      motionEditableIds = idsList;
    },
    setPoseEditableIds(idsList) {
      poseEditableIds = idsList;
    },
    setMotionDraftValidator(fn) {
      motionDraftValidator = fn;
    },
    setPoseDraftValidator(fn) {
      poseDraftValidator = fn;
    },
    setPosePositionImpl(fn) {
      posePositionImpl = fn;
    },
    setSpec(next) {
      currentSpec = next;
    },
    getSpec: () => currentSpec,
    getRevision: () => currentRevision,
    setPick(hit) {
      nextPick = hit;
    },
    setCallImpl(fn) {
      callImpl = fn;
    },
    setApplyStateImpl(fn) {
      applyStateImpl = fn;
    },
    click(id) {
      panel[id].dispatchEvent(new Event('click'));
    },
    setMode(mode) {
      panel['prop-mode'].value = mode;
      panel['prop-mode'].dispatchEvent(new Event('change'));
    },
    selectObject(id) {
      panel['prop-object'].value = id;
      panel['prop-object'].dispatchEvent(new Event('change'));
    },
    setInput(id, value, eventType = 'change') {
      panel[id].value = String(value);
      panel[id].dispatchEvent(new Event(eventType));
    },
    pointerDownAt(threePoint, extra = {}) {
      const client = threePoint ? projectClient(camera, threePoint) : { clientX: 400, clientY: 225 };
      const event = pointerEvent('pointerdown', { target: canvas, ...client, ...extra });
      panel.stage.dispatchEvent(event);
      return event;
    },
    pointerMoveAt(threePoint, extra = {}) {
      const client = projectClient(camera, threePoint);
      panel.stage.dispatchEvent(pointerEvent('pointermove', { ...client, ...extra }));
    },
    pointerUp(extra = {}) {
      panel.stage.dispatchEvent(pointerEvent('pointerup', extra));
    },
  };
}

test('toggle respects canEdit, defaults to Estado, switches to Trecho and Take inteiro, and onPause restores without duplicating sync', () => {
  const f = createFixture({ canEdit: false });
  assert.equal(f.controller.enabled, false);
  assert.equal(f.panel['prop-toggle'].disabled, true);
  assert.equal(f.panel['prop-controls'].hidden, true);

  f.click('prop-toggle');
  assert.equal(f.controller.enabled, false, 'toggle must not open when canEdit() is false');

  f.setCanEdit(true);
  f.controller.refresh();
  assert.equal(f.panel['prop-toggle'].disabled, false);

  f.click('prop-toggle');
  assert.equal(f.controller.enabled, true);
  assert.equal(f.panel['prop-controls'].hidden, false);
  assert.equal(f.panel['prop-toggle'].getAttribute('aria-expanded'), 'true');
  assert.equal(f.panel['prop-mode'].value, 'estado');
  assert.equal(f.panel['prop-state'].hidden, false);
  assert.equal(f.panel['prop-interval'].hidden, true);
  assert.equal(f.panel['prop-static-fields'].hidden, false);
  assert.deepEqual(
    f.panel['prop-object'].options.map((o) => o.value),
    ['', 'banco_a', 'carro_animado'],
  );

  f.setMode('trecho');
  assert.equal(f.panel['prop-mode'].value, 'trecho');
  assert.equal(f.panel['prop-state'].hidden, true);
  assert.equal(f.panel['prop-interval'].hidden, false);
  assert.equal(f.panel['prop-static-fields'].hidden, true);
  assert.deepEqual(
    f.panel['prop-object'].options.map((o) => o.value),
    ['', 'carro_animado'],
  );

  f.setMode('take');
  assert.equal(f.panel['prop-mode'].value, 'take');
  assert.equal(f.panel['prop-state'].hidden, true);
  assert.equal(f.panel['prop-interval'].hidden, true);
  assert.equal(f.panel['prop-static-fields'].hidden, false);
  assert.deepEqual(
    f.panel['prop-object'].options.map((o) => o.value),
    ['', 'banco_a', 'poste_b'],
  );

  f.selectObject('banco_a');
  assert.equal(f.logs.selections.at(-1), 'banco_a');
  assert.equal(f.panel['prop-height'].value, '0.5');
  assert.equal(f.panel['prop-yaw'].value, '15');
  assert.equal(f.controller.active, false);
  assert.equal(f.controller.canPlay, true);

  // Playback hides selection contour; onPause restores and redraws it without calling sync().
  f.setPlaying(true);
  f.controller.refresh();
  assert.equal(f.logs.selections.at(-1), null);
  const syncsBeforePause = f.logs.syncs;
  const redrawsBeforePause = f.logs.redraws;
  f.setPlaying(false);
  f.controller.onPause();
  assert.equal(f.logs.selections.at(-1), 'banco_a');
  assert.equal(f.logs.redraws, redrawsBeforePause + 1);
  assert.equal(f.logs.syncs, syncsBeforePause, 'onPause must not duplicate sync');

  // Closing via toggle clears selection and hides controls.
  f.click('prop-toggle');
  assert.equal(f.controller.enabled, false);
  assert.equal(f.panel['prop-controls'].hidden, true);
  assert.equal(f.logs.selections.at(-1), null);
});

test('Estado mode: drags from getPosePosition at screen frame, updates height/yaw, rehearses with canonical at + contacts without publishing, and applies', async () => {
  const f = createFixture({
    frame: 48,
    getPosePosition: (id, screenFrame) => {
      if (id === 'banco_a' && screenFrame >= 24) {
        return { location: [2, 1, 0.5], rotation_z: 30 };
      }
      return { location: [1, 2, 0.5], rotation_z: 15 };
    },
  });

  f.click('prop-toggle');
  assert.equal(f.panel['prop-state-start'].textContent, '—');

  // Blocked piece shows Estado guidance.
  f.setPick({ id: 'poste_b', point: new Vector3(-2, 0, -1) });
  f.pointerDownAt(new Vector3(-2, 0, -1));
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.match(f.panel['prop-status'].textContent, /Estado/);

  // Click without moving selects and reads published pose at frame 48 via getPosePosition.
  const startThree = new Vector3(2, 0.5, -1); // SceneSpec [2, 1, 0.5]
  f.setPick({ id: 'banco_a', point: startThree });
  f.pointerDownAt(startThree);
  f.pointerUp();
  assert.equal(f.controller.active, false);
  assert.equal(f.panel['prop-state-start'].textContent, '48');
  assert.equal(f.panel['prop-height'].value, '0.5');
  assert.equal(f.panel['prop-yaw'].value, '30');
  assert.ok(f.logs.poseLookups.some((entry) => entry.id === 'banco_a' && entry.screenFrame === 48));
  assert.match(f.panel['prop-status'].textContent, /reposição imediata/i);

  // Dragging in Three (+1.5 X, -2.0 Z) maps to SceneSpec (+1.5 X, +2.0 Y) at frame 48.
  f.pointerDownAt(startThree);
  f.pointerMoveAt(new Vector3(3.5, 0.5, -3)); // x=3.5, y=1+2=3
  f.pointerUp();

  assert.equal(f.controller.active, true);
  assert.equal(f.controller.canPlay, false);
  assert.equal(f.panel['prop-mode'].disabled, true);
  assert.equal(f.panel['prop-rehearse'].disabled, false);
  assert.equal(f.panel['prop-apply'].disabled, true);
  const dragDraft = f.logs.poseDrafts.at(-1);
  assert.equal(dragDraft.id, 'banco_a');
  assert.equal(dragDraft.payload.frame, 48);
  assert.ok(Math.abs(dragDraft.payload.location[0] - 3.5) < 1e-6);
  assert.ok(Math.abs(dragDraft.payload.location[1] - 3) < 1e-6);
  assert.ok(Math.abs(dragDraft.payload.location[2] - 0.5) < 1e-6);
  assert.equal(dragDraft.payload.rotation_z, 30);
  assert.match(f.panel['prop-status'].textContent, /reposição imediata/i);

  // Numeric edits combine with active XY drag and preserve frame 48.
  f.setInput('prop-height', '1.25', 'change');
  f.setInput('prop-yaw', '45', 'input');
  const numDraft = f.logs.poseDrafts.at(-1);
  assert.equal(numDraft.payload.frame, 48);
  assert.ok(Math.abs(numDraft.payload.location[0] - 3.5) < 1e-6);
  assert.ok(Math.abs(numDraft.payload.location[1] - 3) < 1e-6);
  assert.equal(numDraft.payload.location[2], 1.25);
  assert.equal(numDraft.payload.rotation_z, 45);

  // Rehearse calls rehearse_low_poly_pose_event, canonicalizes with { at, location, rotation_z },
  // reports first contact with frame in status without blocking, seeks slightly before frame 48, and plays without publishing.
  f.setCallImpl(async (name, args) => {
    assert.equal(name, 'rehearse_low_poly_pose_event');
    assert.equal(args.object_id, 'banco_a');
    assert.equal(args.frame, 48);
    return {
      scene: { ...f.getSpec() },
      at: 48.25,
      contacts: {
        ok: false,
        contacts: [{ a: 'carro_animado', b: 'banco_a', start_frame: 62, end_frame: 65, worst_frame: 63 }],
        near_misses: [],
        summary: ['Possível contato entre carro_animado e banco_a.'],
      },
      impact_poses: { schema: 1, engine: 'rapier', hz: 240, tracks: [] },
    };
  });

  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(f.logs.appliedStates.length, 0, 'rehearse must not publish');
  assert.deepEqual(f.logs.poseDrafts.at(-1), {
    id: 'banco_a',
    payload: { at: 48.25, location: [dragDraft.payload.location[0], dragDraft.payload.location[1], 1.25], rotation_z: 45 },
  });
  assert.deepEqual(f.logs.impactDrafts.at(-1), { schema: 1, engine: 'rapier', hz: 240, tracks: [] });
  assert.ok(f.logs.seeks.at(-1) >= 1 && f.logs.seeks.at(-1) < 48, 'rehearse seeks slightly before event frame');
  assert.equal(f.logs.plays, 1);
  assert.equal(f.controller.canPlay, true);
  assert.equal(f.panel['prop-apply'].disabled, false, 'contact warning must not block apply');
  assert.equal(f.panel['prop-status'].dataset.error, 'false');
  assert.match(f.panel['prop-status'].textContent, /reposição imediata/i);
  assert.match(f.panel['prop-status'].textContent, /Atenção: possível contato.*carro animado.*banco a.*q63/i);

  // Editing after rehearse re-locks Apply, reverts preview call to screen frame, and clears previous impact draft.
  f.setPlaying(false);
  f.setInput('prop-yaw', '60', 'change');
  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.logs.poseDrafts.at(-1).payload.frame, 48);
  assert.equal(f.logs.impactDrafts.at(-1), null);

  // Rehearse again (no contacts this time) then Apply via apply_low_poly_pose_event.
  f.setCallImpl(async () => ({
    scene: { ...f.getSpec() },
    at: 48.25,
    contacts: { ok: true, contacts: [], near_misses: [], summary: [] },
  }));
  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.panel['prop-apply'].disabled, false);

  f.setPlaying(false);
  f.setCallImpl(async () => ({
    scene_id: 'praca',
    revision: 'rev000000002',
    scene_gzip: 'H4sIAAAAAAAA/fake',
  }));
  let activeDuringApplyState;
  f.setApplyStateImpl(async (result) => {
    activeDuringApplyState = f.controller.active;
    f.logs.appliedStates.push(result);
  });

  f.click('prop-apply');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(activeDuringApplyState, false);
  const applyCall = f.logs.calls.at(-1);
  assert.equal(applyCall.name, 'apply_low_poly_pose_event');
  assert.equal(applyCall.args.object_id, 'banco_a');
  assert.equal(applyCall.args.frame, 48);
  assert.ok(Math.abs(applyCall.args.location[0] - 3.5) < 1e-6);
  assert.ok(Math.abs(applyCall.args.location[1] - 3) < 1e-6);
  assert.equal(applyCall.args.location[2], 1.25);
  assert.equal(applyCall.args.rotation_z, 60);
  assert.deepEqual(f.logs.poseDrafts.at(-1), { id: 'banco_a', payload: null });
  assert.equal(f.logs.impactDrafts.at(-1), null);
  assert.equal(f.controller.active, false);
  assert.equal(f.panel['prop-status'].dataset.error, 'false');
});

test('Estado mode: simulated impact_poses sends setImpactDraft, reports simulated reaction without failure wording, and clears on change/cancel/reset/apply', async () => {
  const f = createFixture({
    frame: 24,
    poseEditableIds: ['cone'],
    spec: {
      name: 'pista',
      preset: 'studio',
      animation: { frames: 120, fps: 24 },
      objects: [
        { id: 'cone', kind: 'cone', location: [0, -3, 0], rotation_z: 0 },
        { id: 'carro', kind: 'car', location: [-10, 0, 0], keyframes: [{ frame: 120, location: [10, 0, 0] }] },
      ],
    },
  });

  f.click('prop-toggle');
  f.selectObject('cone');
  f.setInput('prop-height', '0.1', 'change');

  const impactPayload = {
    schema: 1,
    engine: 'rapier',
    hz: 240,
    tracks: [
      { id: 'cone', impact_at: 49, poses: [[0, 0.1, 0, 0, 0, 0, 1]] },
    ],
  };

  f.setCallImpl(async () => ({
    scene: { ...f.getSpec() },
    at: 24,
    contacts: {
      ok: false,
      contacts: [{ a: 'carro', b: 'cone', start_frame: 49, end_frame: 96, worst_frame: 52 }],
      near_misses: [],
      summary: ['Contato entre carro e cone nos quadros 49-96.'],
    },
    impact_poses: impactPayload,
  }));

  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(f.logs.impactDrafts.at(-1), impactPayload);
  assert.equal(f.panel['prop-status'].dataset.error, 'false');
  assert.equal(f.panel['prop-apply'].disabled, false);
  assert.match(f.panel['prop-status'].textContent, /reação simulada/i);
  assert.match(f.panel['prop-status'].textContent, /carro.*cone.*q52/i);
  assert.doesNotMatch(f.panel['prop-status'].textContent, /Atenção:/);
  assert.doesNotMatch(f.panel['prop-status'].textContent, /falha/i);

  // Dragging / changing draft clears prior impact physics immediately.
  f.setPlaying(false);
  const startThree = new Vector3(0, 0.1, 3);
  f.setPick({ id: 'cone', point: startThree });
  f.pointerDownAt(startThree);
  f.pointerMoveAt(new Vector3(1, 0.1, 2));
  f.pointerUp();
  assert.equal(f.logs.impactDrafts.at(-1), null);

  // A simulated impact and a separate between-frame contact get distinct notices.
  const mappedImpact = {
    schema: 1,
    engine: 'rapier',
    hz: 240,
    tracks: {
      cone: [{ at: 24, hz: 240, impact_at: 50, car_id: 'carro', poses: [[1, 0.1, -1, 0, 0, 0, 1]] }],
    },
  };
  f.setCallImpl(async () => ({
    scene: { ...f.getSpec() },
    at: 24,
    contacts: {
      ok: false,
      contacts: [{ a: 'carro', b: 'cone', start_frame: 50, end_frame: 60, worst_frame: 51 }],
      between_frames: [{ a: 'cone', b: 'poste', start_frame: 80, end_frame: 81, screen_frame: 80.5, source_frame: 80.5 }],
      near_misses: [],
      summary: ['Contatos detectados.'],
    },
    impact_poses: mappedImpact,
  }));
  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.logs.impactDrafts.at(-1), mappedImpact);
  assert.match(f.panel['prop-status'].textContent, /reação simulada.*carro.*cone.*q51/i);
  assert.match(f.panel['prop-status'].textContent, /Atenção: possível contato entre “cone” e “poste” entre os quadros q80 e q81/i);

  // Cancel clears impact draft.
  f.click('prop-cancel');
  assert.equal(f.logs.impactDrafts.at(-1), null);

  // Re-stage, rehearse with impact_poses, then Cancel via reset() clears impact draft.
  f.setInput('prop-yaw', '15', 'change');
  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.logs.impactDrafts.at(-1), mappedImpact);
  f.controller.reset();
  assert.equal(f.logs.impactDrafts.at(-1), null);

  // Re-open, stage, rehearse with impact_poses, then Apply clears impact draft before applyState.
  f.click('prop-toggle');
  f.selectObject('cone');
  f.setInput('prop-yaw', '20', 'change');
  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.logs.impactDrafts.at(-1), mappedImpact);

  f.setPlaying(false);
  f.setCallImpl(async () => ({
    scene_id: 'pista',
    revision: 'rev000000002',
    scene: { ...f.getSpec() },
  }));
  let impactDuringApplyState;
  f.setApplyStateImpl(async () => {
    impactDuringApplyState = f.logs.impactDrafts.at(-1);
  });
  f.click('prop-apply');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(impactDuringApplyState, null);
});

test('Estado mode: numeric start without drag uses getPosePosition, handles invalid setPoseDraft, incomplete/errored rehearse, CAS failure, Cancel and reset', async () => {
  const f = createFixture({
    frame: 30,
    getPosePosition: () => ({ location: [4, -1, 0.75], rotation_z: 20 }),
  });

  f.click('prop-toggle');
  f.selectObject('banco_a');
  assert.equal(f.panel['prop-height'].value, '0.75');
  assert.equal(f.panel['prop-yaw'].value, '20');

  // Direct numeric edit without prior drag creates Estado draft from getPosePosition at frame 30.
  f.setInput('prop-height', '1.5', 'change');
  assert.deepEqual(f.logs.poseDrafts.at(-1), {
    id: 'banco_a',
    payload: { frame: 30, location: [4, -1, 1.5], rotation_z: 20 },
  });

  // Invalid setPoseDraft clears prior preview with null and locks Rehearse/Apply/canPlay.
  f.setPoseDraftValidator(() => false);
  f.setInput('prop-yaw', '90', 'change');
  assert.deepEqual(f.logs.poseDrafts.at(-1), { id: 'banco_a', payload: null });
  assert.equal(f.logs.impactDrafts.at(-1), null);
  assert.equal(f.controller.active, true);
  assert.equal(f.controller.canPlay, false);
  assert.equal(f.panel['prop-rehearse'].disabled, true);
  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.panel['prop-status'].dataset.error, 'true');

  // Recovering validator unlocks Rehearse.
  f.setPoseDraftValidator(() => true);
  f.setInput('prop-yaw', '25', 'change');
  assert.equal(f.panel['prop-rehearse'].disabled, false);
  assert.equal(f.panel['prop-status'].dataset.error, 'false');

  // Incomplete rehearse payload without `at` or `contacts.contacts` refuses rehearsal and keeps Apply locked.
  const draftsBeforeIncomplete = f.logs.poseDrafts.length;
  f.setCallImpl(async () => ({ scene: { ...f.getSpec() }, contacts: { ok: true, contacts: [] } }));
  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.active, true);
  assert.equal(f.controller.canPlay, false);
  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.equal(f.logs.poseDrafts.length, draftsBeforeIncomplete);
  assert.equal(f.logs.impactDrafts.at(-1), null);

  f.setCallImpl(async () => ({ scene: { ...f.getSpec() }, at: 30, contacts: { ok: true } }));
  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.active, true);
  assert.equal(f.controller.canPlay, false);
  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.equal(f.logs.poseDrafts.length, draftsBeforeIncomplete);
  assert.equal(f.logs.impactDrafts.at(-1), null);

  // Server rehearse error keeps draft intact and Apply disabled.
  f.setCallImpl(async () => {
    throw new Error('Instante congelado sem tempo-fonte.');
  });
  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.active, true);
  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.match(f.panel['prop-status'].textContent, /congelado/);
  assert.equal(f.logs.impactDrafts.at(-1), null);

  // Successful rehearse followed by CAS conflict keeps draft intact.
  f.setCallImpl(async () => ({ scene: { ...f.getSpec() }, at: 30, contacts: { ok: true, contacts: [], summary: [] } }));
  f.click('prop-rehearse');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.panel['prop-apply'].disabled, false);

  f.setPlaying(false);
  f.setCallImpl(async () => {
    throw new Error('A cena recebeu outra revisão. Atualize o painel antes de aplicar.');
  });
  f.click('prop-apply');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.active, true);
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.match(f.panel['prop-status'].textContent, /outra revisão/);

  // Cancel restores inputs to published pose at frame 30 and clears draft.
  f.click('prop-cancel');
  assert.equal(f.controller.active, false);
  assert.equal(f.controller.canPlay, true);
  assert.deepEqual(f.logs.poseDrafts.at(-1), { id: 'banco_a', payload: null });
  assert.equal(f.logs.impactDrafts.at(-1), null);
  assert.equal(f.panel['prop-height'].value, '0.75');
  assert.equal(f.panel['prop-yaw'].value, '20');
  assert.equal(f.panel['prop-status'].dataset.error, 'false');

  // Reset from Estado draft clears setPoseDraft(null) and setImpactDraft(null).
  f.setInput('prop-height', '2', 'change');
  assert.equal(f.controller.active, true);
  f.controller.reset();
  assert.equal(f.controller.active, false);
  assert.equal(f.controller.enabled, false);
  assert.deepEqual(f.logs.poseDrafts.at(-1), { id: 'banco_a', payload: null });
  assert.equal(f.logs.impactDrafts.at(-1), null);
  assert.equal(f.panel['prop-mode'].value, 'estado');
});

test('Trecho mode: drags animated car from current start frame, shows guide at start, seeks midpoint on release, supports mark-end/numeric end, rehearses from start, and applies', async () => {
  const f = createFixture({
    initialMode: 'trecho',
    frame: 40,
    getMotionPreviewFrame: (start, end) => start + (end - start) * 0.6, // simulates slow-mo midpoint skew
  });
  f.click('prop-toggle');
  assert.equal(f.panel['prop-start'].textContent, '—');
  assert.equal(f.panel['prop-end'].disabled, true);
  assert.equal(f.panel['prop-mark-end'].disabled, true);

  // Static piece is blocked in Trecho mode with guidance.
  f.setPick({ id: 'banco_a', point: new Vector3(1, 0.5, -2) });
  f.pointerDownAt(new Vector3(1, 0.5, -2));
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.match(f.panel['prop-status'].textContent, /Take inteiro/);

  // Dragging animated car at frame 40 captures start_frame = 40 and shows motion guide while at start.
  const startThree = new Vector3(0, 0, 0);
  f.setPick({ id: 'carro_animado', point: startThree });
  f.pointerDownAt(startThree);
  assert.equal(f.panel['prop-object'].value, 'carro_animado');
  assert.equal(f.panel['prop-start'].textContent, '40');
  assert.equal(f.controller.active, true);

  // Large horizontal drag clamps XY offset to ±1000 m (matching OffsetAxis in scene_spec.py).
  f.pointerMoveAt(new Vector3(5000, 0, -5000));
  assert.deepEqual(f.logs.motionDrafts.at(-1).correction.offset, [1000, 1000]);

  f.pointerMoveAt(new Vector3(2.5, 0, 1.5)); // dx=+2.5, dy=-1.5
  const dragDraft = f.logs.motionDrafts.at(-1);
  assert.equal(dragDraft.id, 'carro_animado');
  assert.equal(dragDraft.correction.start_frame, 40);
  assert.equal(dragDraft.correction.end_frame, 120);
  assert.ok(Math.abs(dragDraft.correction.offset[0] - 2.5) < 1e-6);
  assert.ok(Math.abs(dragDraft.correction.offset[1] - -1.5) < 1e-6);
  assert.ok(Math.abs(f.logs.motionGuides.at(-1)[0] - 2.5) < 1e-6);
  assert.ok(Math.abs(f.logs.motionGuides.at(-1)[1] - -1.5) < 1e-6);

  // Releasing drag clears motion guide and seeks to preview midpoint (40 + 80*0.6 = 88).
  f.pointerUp();
  assert.equal(f.logs.motionGuides.at(-1), null);
  assert.equal(f.logs.seeks.at(-1), 88);
  assert.equal(f.getFrame(), 88);
  assert.equal(f.panel['prop-start'].textContent, '40');
  assert.equal(f.panel['prop-end'].value, '120');
  assert.equal(f.panel['prop-end'].disabled, false);
  assert.equal(f.panel['prop-mark-end'].disabled, false);
  assert.equal(f.panel['prop-mode'].disabled, true, 'mode locked while draft is active');
  assert.match(f.panel['prop-status'].textContent, /pico no meio q88.*retorno suave em q120/i);

  // Mode switch refuses while draft is active.
  f.setMode('take');
  assert.equal(f.panel['prop-mode'].value, 'trecho');
  assert.equal(f.panel['prop-status'].dataset.error, 'true');

  // Marking end via timeline after scrubbing to frame 100.
  f.setFrame(100);
  f.click('prop-mark-end');
  assert.equal(f.panel['prop-end'].value, '100');
  assert.equal(f.logs.motionDrafts.at(-1).correction.end_frame, 100);

  // Editing end numerically to 90; invalid empty input restores 90 on change.
  f.setInput('prop-end', '90', 'change');
  assert.equal(f.logs.motionDrafts.at(-1).correction.end_frame, 90);
  f.setInput('prop-end', '  ', 'change');
  assert.equal(f.panel['prop-end'].value, '90');

  // Rehearse seeks to start_frame (40) and starts playback without server call.
  f.click('prop-rehearse');
  assert.equal(f.logs.calls.length, 0);
  assert.equal(f.logs.seeks.at(-1), 40);
  assert.equal(f.logs.plays, 1);
  assert.equal(f.controller.canPlay, true);
  assert.equal(f.panel['prop-apply'].disabled, false);
  assert.match(f.panel['prop-status'].textContent, /meio q70 atinge o desvio e q90 retorna suavemente/i);

  // Applying sends apply_low_poly_motion_offset with exact start_frame, end_frame, offset.
  f.setPlaying(false);
  f.setCallImpl(async () => ({ scene_id: 'praca', revision: 'rev000000002', scene_gzip: 'H4sIAAAAAAAA/fake' }));
  let activeDuringApplyState;
  f.setApplyStateImpl(async (result) => {
    activeDuringApplyState = f.controller.active;
    f.logs.appliedStates.push(result);
  });

  f.click('prop-apply');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(activeDuringApplyState, false);
  const lastCall = f.logs.calls.at(-1);
  assert.equal(lastCall.name, 'apply_low_poly_motion_offset');
  assert.equal(lastCall.args.object_id, 'carro_animado');
  assert.equal(lastCall.args.start_frame, 40);
  assert.equal(lastCall.args.end_frame, 90);
  assert.ok(Math.abs(lastCall.args.offset[0] - 2.5) < 1e-6);
  assert.ok(Math.abs(lastCall.args.offset[1] - -1.5) < 1e-6);
  assert.deepEqual(f.logs.motionDrafts.at(-1), { id: 'carro_animado', correction: null });
  assert.equal(f.controller.active, false);
  assert.equal(f.panel['prop-status'].dataset.error, 'false');
});

test('Trecho mode blocks a new drag when the retimed source frame reaches the car impact', () => {
  const f = createFixture({ initialMode: 'trecho', frame: 81 });
  f.setSpec({
    ...f.getSpec(),
    animation: { frames: 120, fps: 24, speed_windows: [{ start: 0, end: 4, rate: .5 }] },
    impact_poses: { vehicle_tracks: { carro_animado: { at: 41 } } },
  });
  const start = new Vector3(0, 0, 0);
  f.setPick({ id: 'carro_animado', point: start });
  f.click('prop-toggle');
  f.selectObject('carro_animado');
  assert.match(f.panel['prop-status'].textContent, /Volte a um quadro anterior ao impacto/);
  assert.equal(f.panel['prop-status'].dataset.error, 'true');

  // Screen frame 81 becomes source frame 41. No gesture, preview or draft is started.
  f.pointerDownAt(start);
  f.pointerMoveAt(new Vector3(1, 0, 0));
  f.pointerUp();
  assert.equal(f.canvas.hasPointerCapture(1), false);
  assert.equal(f.controller.active, false);
  assert.deepEqual(f.logs.motionDrafts, []);
  assert.equal(f.panel['prop-rehearse'].disabled, true);
  assert.equal(f.panel['prop-apply'].disabled, true);

  // Screen frame 80 is still before the impact, even though its number exceeds 41.
  f.setFrame(80);
  f.controller.refresh();
  assert.equal(f.panel['prop-status'].dataset.error, 'false');
  f.pointerDownAt(start);
  f.pointerMoveAt(new Vector3(1, 0, 0));
  f.pointerUp();
  assert.equal(f.logs.motionDrafts.at(-1).correction.start_frame, 80);
  assert.ok(f.getFrame() > 81);

  // Moving the playhead beyond the impact does not lock edits to an earlier draft.
  f.pointerDownAt(start);
  assert.equal(f.canvas.hasPointerCapture(1), true);
  f.pointerMoveAt(new Vector3(2, 0, 0));
  f.pointerUp();
  assert.equal(f.logs.motionDrafts.at(-1).correction.start_frame, 80);
  f.click('prop-cancel');
  assert.equal(f.controller.active, false);
  assert.match(f.panel['prop-status'].textContent, /Volte a um quadro anterior ao impacto/);
});

test('Trecho mode: invalid interval (too short, 0x frozen, overlap) clears prior valid draft, locks Rehearse/Apply, and recovers', () => {
  // Without getMotionPreviewFrame, fallback midpoint is (start + end) / 2.
  const f = createFixture({ initialMode: 'trecho', frame: 20 });
  f.setMotionDraftValidator(({ start_frame, end_frame }) => {
    // Reject <= 2 frames or frozen window [50, 70]
    if (end_frame - start_frame <= 2) return false;
    if (end_frame >= 50 && end_frame <= 70) return false;
    return true;
  });

  f.click('prop-toggle');
  const startThree = new Vector3(0, 0, 0);
  f.setPick({ id: 'carro_animado', point: startThree });
  f.pointerDownAt(startThree);
  f.pointerMoveAt(new Vector3(1, 0, 0));
  f.pointerUp();

  // Fallback midpoint (20 + 120) / 2 = 70.
  assert.equal(f.logs.seeks.at(-1), 70);
  assert.equal(f.panel['prop-rehearse'].disabled, false);

  // Move end into frozen 0x window [50, 70] -> setMotionDraft returns false, then controller clears prior valid draft with null.
  f.setInput('prop-end', '60', 'change');
  const rejectedAttempt = f.logs.motionDrafts.at(-2);
  assert.equal(rejectedAttempt.id, 'carro_animado');
  assert.equal(rejectedAttempt.correction.start_frame, 20);
  assert.equal(rejectedAttempt.correction.end_frame, 60);
  assert.ok(Math.abs(rejectedAttempt.correction.offset[0] - 1) < 1e-6);
  assert.ok(Math.abs(rejectedAttempt.correction.offset[1]) < 1e-6);
  assert.deepEqual(f.logs.motionDrafts.at(-1), { id: 'carro_animado', correction: null });
  assert.equal(f.controller.active, true);
  assert.equal(f.controller.canPlay, false);
  assert.equal(f.panel['prop-rehearse'].disabled, true);
  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.match(f.panel['prop-status'].textContent, /Intervalo inválido/);

  // Short interval (<= 2 frames) via mark-end also invalid and clears previous draft.
  f.setFrame(22);
  f.click('prop-mark-end');
  assert.deepEqual(f.logs.motionDrafts.at(-1), { id: 'carro_animado', correction: null });
  assert.equal(f.panel['prop-rehearse'].disabled, true);
  assert.equal(f.panel['prop-status'].dataset.error, 'true');

  // Fixing end frame to 90 restores valid draft and unlocks Rehearse.
  f.setInput('prop-end', '90', 'change');
  assert.equal(f.panel['prop-status'].dataset.error, 'false');
  assert.equal(f.panel['prop-rehearse'].disabled, false);
  assert.equal(f.logs.motionDrafts.at(-1).correction.end_frame, 90);

  // Cancel clears motion draft and guide.
  f.click('prop-cancel');
  assert.equal(f.controller.active, false);
  assert.equal(f.controller.canPlay, true);
  assert.deepEqual(f.logs.motionDrafts.at(-1), { id: 'carro_animado', correction: null });
  assert.equal(f.logs.motionGuides.at(-1), null);
});

test('Take inteiro: 3D picking XY drag maps axes accurately, click-only leaves no draft, blocked and occluded hits behave safely', () => {
  const f = createFixture();
  f.click('prop-toggle');
  f.setMode('take');

  // Click without moving selects without creating a draft.
  const startThree = new Vector3(1, 0.5, -2); // SceneSpec [1, 2, 0.5]
  f.setPick({ id: 'banco_a', point: startThree });
  f.pointerDownAt(startThree);
  assert.equal(f.controller.active, true, 'active during pointer gesture');
  assert.equal(f.controller.canPlay, false, 'cannot play during drag gesture');
  assert.equal(f.canvas.hasPointerCapture(1), true);
  f.pointerUp();
  assert.equal(f.controller.active, false, 'click without drag leaves no draft');
  assert.equal(f.controller.canPlay, true);
  assert.equal(f.logs.selections.at(-1), 'banco_a');
  assert.equal(f.logs.drafts.length, 0);

  // Dragging in Three (+2 X, +3 Z) maps to SceneSpec (+2 X, -3 Y) keeping Z=0.5.
  f.pointerDownAt(startThree);
  f.pointerMoveAt(new Vector3(3, 0.5, 1)); // dx=+2, dz=+3 -> x=3, y=2-3=-1
  f.pointerUp();

  assert.equal(f.controller.active, true);
  assert.equal(f.controller.canPlay, false);
  assert.equal(f.panel['prop-rehearse'].disabled, false);
  assert.equal(f.panel['prop-cancel'].disabled, false);
  assert.equal(f.panel['prop-apply'].disabled, true, 'Apply stays locked before Rehearse');
  const lastDraft = f.logs.drafts.at(-1);
  assert.equal(lastDraft.id, 'banco_a');
  assert.ok(Math.abs(lastDraft.pose.location[0] - 3) < 1e-6);
  assert.ok(Math.abs(lastDraft.pose.location[1] - -1) < 1e-6);
  assert.ok(Math.abs(lastDraft.pose.location[2] - 0.5) < 1e-6);
  assert.equal(lastDraft.pose.rotation_z, 15);

  // Clicking a blocked object explains the rule and preserves the single active draft.
  f.setPick({ id: 'carro_animado', point: new Vector3(0, 0, 0) });
  f.pointerDownAt(new Vector3(0, 0, 0));
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.match(f.panel['prop-status'].textContent, /Regra:.*Valor:.*Correção:/);
  assert.equal(f.panel['prop-object'].value, 'banco_a');
  assert.equal(f.controller.active, true);

  // Occluded / background hit (null) preserves active draft too.
  f.setPick(null);
  f.pointerDownAt(null);
  assert.equal(f.panel['prop-object'].value, 'banco_a');
  assert.equal(f.controller.active, true);

  // Clicking another editable piece refuses to switch while draft is active.
  f.setPick({ id: 'poste_b', point: new Vector3(-2, 0, -1) });
  f.pointerDownAt(new Vector3(-2, 0, -1));
  assert.equal(f.panel['prop-object'].value, 'banco_a');
  assert.match(f.panel['prop-status'].textContent, /rascunho/i);
});

test('Take inteiro: height and yaw fields edit single draft, preserve XY, reject empty/NaN, and Cancel restores rigorously', () => {
  const f = createFixture();
  f.click('prop-toggle');
  f.setMode('take');
  f.selectObject('banco_a');

  f.setInput('prop-height', '2.75', 'change');
  assert.equal(f.logs.pauses, 1);
  assert.equal(f.controller.active, true);
  assert.deepEqual(f.logs.drafts.at(-1), {
    id: 'banco_a',
    pose: { location: [1, 2, 2.75], rotation_z: 15 },
  });

  f.setInput('prop-yaw', '-90', 'input');
  assert.deepEqual(f.logs.drafts.at(-1), {
    id: 'banco_a',
    pose: { location: [1, 2, 2.75], rotation_z: -90 },
  });

  // Emptying a numeric field restores current draft value rather than writing 0/NaN.
  f.setInput('prop-yaw', '   ', 'change');
  assert.equal(f.panel['prop-yaw'].value, '-90');

  // Cancel restores visual pose, inputs, buttons, status and clears active/canPlay.
  f.click('prop-cancel');
  assert.equal(f.controller.active, false);
  assert.equal(f.controller.canPlay, true);
  assert.equal(f.controller.enabled, true);
  assert.deepEqual(f.logs.drafts.at(-1), { id: 'banco_a', pose: null });
  assert.equal(f.panel['prop-height'].value, '0.5');
  assert.equal(f.panel['prop-yaw'].value, '15');
  assert.equal(f.panel['prop-cancel'].disabled, true);
  assert.equal(f.panel['prop-rehearse'].disabled, true);
  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.panel['prop-status'].dataset.error, 'false');
});

test('Take inteiro: Rehearse preserves timeline without server call, unlocks Apply, accepts scene or non-empty scene_gzip, and handles CAS error', async () => {
  const f = createFixture();
  f.click('prop-toggle');
  f.setMode('take');
  f.selectObject('banco_a');
  f.setInput('prop-height', '1.8', 'change');

  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.controller.canPlay, false);

  f.click('prop-rehearse');
  assert.equal(f.logs.calls.length, 0, 'Rehearse must never call the server');
  assert.equal(f.logs.plays, 1, 'Rehearse triggers playback in place');
  assert.equal(f.logs.selections.at(-1), null, 'selection outline hides once rehearsal starts playing');
  assert.equal(f.controller.canPlay, true);
  assert.equal(f.panel['prop-apply'].disabled, false);

  // Editing again invalidates rehearsal and re-locks Apply.
  f.setPlaying(false);
  f.setInput('prop-yaw', '45', 'change');
  assert.equal(f.panel['prop-apply'].disabled, true);
  assert.equal(f.controller.canPlay, false);

  f.click('prop-rehearse');
  assert.equal(f.panel['prop-apply'].disabled, false);

  // Empty scene_gzip or missing revision must NOT clear the draft.
  f.setCallImpl(async () => ({ revision: 'rev000000002', scene_gzip: '' }));
  f.click('prop-apply');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.active, true, 'empty scene_gzip must preserve draft');
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.equal(f.panel['prop-apply'].disabled, false);

  // Server CAS conflict keeps the draft intact and shows error.
  f.setCallImpl(async () => {
    throw new Error('A cena recebeu outra revisão. Atualize o painel antes de aplicar.');
  });
  f.click('prop-apply');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.active, true, 'CAS failure must keep draft');
  assert.equal(f.panel['prop-status'].dataset.error, 'true');
  assert.match(f.panel['prop-status'].textContent, /outra revisão/);
  assert.equal(f.panel['prop-apply'].disabled, false);

  // Successful Apply with scene clears active draft BEFORE applyState.
  let activeDuringApplyState;
  f.setCallImpl(async (name, args) => ({
    scene_id: 'praca',
    revision: 'rev000000002',
    scene: {
      ...f.getSpec(),
      objects: f.getSpec().objects.map((obj) =>
        obj.id === args.object_id
          ? { ...obj, location: args.location, rotation_z: args.rotation_z }
          : obj,
      ),
    },
  }));
  f.setApplyStateImpl(async (result) => {
    activeDuringApplyState = f.controller.active;
    f.setSpec(result.scene);
    f.logs.appliedStates.push(result);
  });

  f.click('prop-apply');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(activeDuringApplyState, false, 'active must be false when applyState runs');
  assert.deepEqual(f.logs.calls.at(-1), {
    name: 'apply_low_poly_prop_transform',
    args: { object_id: 'banco_a', location: [1, 2, 1.8], rotation_z: 45 },
  });
  assert.equal(f.logs.appliedStates.length, 1);
  assert.equal(f.controller.active, false);
  assert.equal(f.controller.canPlay, true);
  assert.deepEqual(f.logs.drafts.at(-1), { id: 'banco_a', pose: null });
  assert.equal(f.panel['prop-height'].value, '1.8');
  assert.equal(f.panel['prop-yaw'].value, '45');

  // Large scene response using non-empty scene_gzip (without scene) is also accepted.
  f.setPlaying(false);
  f.setInput('prop-height', '2.1', 'change');
  f.click('prop-rehearse');
  f.setPlaying(false);
  const gzipPayload = { scene_id: 'praca', revision: 'rev000000003', scene_gzip: 'H4sIAAAAAAAA/fake' };
  f.setCallImpl(async () => gzipPayload);
  f.setApplyStateImpl(async (result) => {
    f.logs.appliedStates.push(result);
  });

  f.click('prop-apply');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.active, false);
  assert.equal(f.logs.appliedStates.at(-1), gzipPayload);
  assert.equal(f.panel['prop-status'].dataset.error, 'false');
});

test('reset releases pointer capture, clears draft and selection, and closes controls', () => {
  const f = createFixture({ initialMode: 'trecho' });
  f.click('prop-toggle');
  const startThree = new Vector3(0, 0, 0);
  f.setPick({ id: 'carro_animado', point: startThree });
  f.pointerDownAt(startThree);
  f.pointerMoveAt(new Vector3(2, 0, 0));
  assert.equal(f.canvas.hasPointerCapture(1), true);
  assert.equal(f.controller.active, true);

  f.controller.reset();
  assert.equal(f.canvas.hasPointerCapture(1), false);
  assert.equal(f.controller.enabled, false);
  assert.equal(f.controller.active, false);
  assert.equal(f.controller.canPlay, true);
  assert.equal(f.panel['prop-controls'].hidden, true);
  assert.deepEqual(f.logs.motionDrafts.at(-1), { id: 'carro_animado', correction: null });
  assert.equal(f.logs.motionGuides.at(-1), null);
  assert.equal(f.logs.impactDrafts.at(-1), null);
  assert.equal(f.logs.selections.at(-1), null);
  assert.equal(f.panel['prop-mode'].value, 'estado');
});
