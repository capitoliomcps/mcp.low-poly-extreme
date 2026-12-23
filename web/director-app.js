import { attachReview } from './review-notes.js';
import { openCinemaLab } from './cinema-lab.js';
import { Vector3 } from 'three';
import { attachTimeline } from './timeline.js';
import { App } from '@modelcontextprotocol/ext-apps';
import { createScene } from './scene.js';
import { preloadRiders } from './rider.js';
import { setUniversalAssetProvider } from './universal-characters.js';
import { setLibraryVehicleProvider } from './library-vehicles.js';
import { attachEmptyMonitor } from './empty-monitor.js';
import { attachPathEditor } from './path-editor.js';
import { attachPathLibrary } from './path-library.js';
import { attachProjectPicker } from './project-picker.js';
import { attachProjectAssets } from './project-assets.js';
import { attachSceneManager, copyRequestId } from './scene-manager.js';
import { attachAppearanceControls } from './appearance-controls.js';
import { attachCameraCards } from './camera-cards.js';
import { attachChoreographyControls } from './choreography-controls.js';
import { attachDepthControls } from './depth-controls.js';
import { attachDropEditor } from './drop-editor.js';
import { attachPropEditor } from './prop-editor.js';
import { attachVehicleResponseControls } from './vehicle-response-controls.js';
import { attachWorldProfileControls } from './world-profile-controls.js';
import { attachObjectSpeedControls, rhythmFrame } from './object-speed-controls.js';
import { sourceFrameAt } from './motion-offsets.js';
import { describeTransportClock, editorialFrameAt } from './transport-clock.js';
import { version } from '../package.json';

const app = new App({ name: 'LOW-POLY Extreme', version });
const panel = Object.fromEntries(
  [...document.querySelectorAll('[id]')].map((element) => [element.id, element]),
);
const mimeTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const maxBytes = 5 * 1024 * 1024;
// Panel polling: fast after a change or user activity, slower while idle or off screen, paused while hidden.
const POLL_FAST = 1000;
const POLL_IDLE = 5000;
const POLL_OFFSCREEN = 30000;
const POLL_ERROR = 30000;
// The host lost this widget's conversation: polling cannot recover it, only reopening the monitor can.
const EXPIRED_APPROVAL = /approval request is no longer active/i;
const LOST_HOST_STATE = /widget state not found|conversation state not found|could not persist the model context/i;
const contextReferences = new Map();
const thumbnails = new Map();

let reviewDesk;
let project;
let followScene;
let sceneId;
let revision;
let failedRevision;
let canvas;
let viewer;
let sceneSpec;
let displayedSpec;
let frames = 1;
let fps = 24;
let currentFrame = 1;
let playback;
let reversePlayback = false;
let editorialPreview = false;
let editorialBusy = false;
let connected = false;
let stopped = false;
let pollTimer;
let pollDelay = POLL_FAST;
let pollFingerprint;
let polling = false;
let onscreen = true;
let hostLost = false;
let readingFiles = false;
let manuallySwitched = false;
let pendingNewScene = false;
let knownSceneIdsBeforeNew = new Set();
let pendingDuplicate = null;
let duplicating = false;
let sceneRequest = 0;
let references = [];
let scope = 0;
let renderRequest = 0;
let loadingRevision;
let exporting = false;
let pathEditing = false;
let propEditor;
let vehicleResponse;
let vehicleResponseAvailable = false;
let worldProfile;
let worldRules;
let objectSpeed;
let objectSpeedEditableIds = [];
let propEditableIds = [];
let motionEditableIds = [];
let poseEditableIds = [];
// The path editor's local rehearsal: a draft route shown in the viewer, never published before Aplicar.
let rehearsal = { key: undefined, path: null, clear: false, view: 'plan', swapped: false };
let exportedVideo;
let exportedPrompt;
const projectPicker = attachProjectPicker({
  onSetupChange: () => {
    if (connected && !hostLost && !stopped && choosingProject()) status('Escolha o projeto', true);
    wakePoll();
  },
  panel, currentProject: () => project,
  call: async (name, args) => structured(await callTool(name, args, 30000)),
  async onOpen(name, location) {
    const state = structured(await callTool('get_low_poly_director_state', { project: name, panel_format: true }));
    if (stopped) return;
    if (state?.project !== name || !state.project_location) throw new Error('O projeto não pôde ser aberto.');
    manuallySwitched = true;
    setProject(name, undefined);
    if (location) projectPicker.update(location);
    await applyState(state);
    notifyDirectionContext();
  },
  onChange: updateControls,
});
function activeDraftReason() {
  if (reviewDesk?.active) return 'Feche a revisão de quadro antes de trocar de cena.';
  if (exporting) return 'Aguarde a exportação do vídeo terminar antes de trocar de cena.';
  if (editorialBusy) return 'Aguarde o salvamento da montagem terminar antes de trocar de cena.';
  if (pathEditor.active) return 'Aplique ou cancele o percurso em edição antes de trocar de cena.';
  if (dropEditor.active) return 'Aplique ou cancele o ajuste de queda em aberto antes de trocar de cena.';
  if (propEditor?.active) return 'Aplique ou cancele o movimento de peça em aberto antes de trocar de cena.';
  if (objectSpeed?.active) return 'Aplique ou cancele o ajuste de ritmo em aberto antes de trocar de cena.';
  if (worldProfile?.active) return 'Aplique ou cancele o perfil de mundo em aberto antes de trocar de cena.';
  if (vehicleResponse?.active) return 'Aplique ou cancele a reação do carro em aberto antes de trocar de cena.';
  if (cameraCards.drafts.size > 0) return 'Salve ou cancele o card de câmera em edição antes de trocar de cena.';
  return '';
}
const projectAssets = attachProjectAssets({
  context: () => ({ project, scene_id: sceneId, revision, scope, spec: sceneSpec,
    available: connected && !hostLost && !stopped && !duplicating && !pendingNewScene && !editorialPreview }),
  blocked: activeDraftReason,
  call: async (name, args) => structured(await callTool(name, args, 30000)),
  applyState,
});
const sceneManager = attachSceneManager({
  panel,
  call: async (name, args) => structured(await callTool(name, args, 30000)),
  getContext: () => ({
    connected,
    project,
    projectReady: projectPicker.ready,
    sceneId,
    sceneName: sceneSpec?.name,
    revision,
    followScene,
    pendingNewScene,
    duplicating,
    draftReason: activeDraftReason,
    canReviewRevision: Boolean(viewer && displayedSpec === sceneSpec && !editorialPreview &&
      !hostLost && !stopped && failedRevision !== revision),
  }),
  onSelectScene: switchToScene,
  onNewScene: enterNewScene,
  onDuplicate: duplicateScene,
  onRenamedActive(updated) {
    if (!updated || updated.scene_id !== sceneId) return;
    panel['scene-label'].textContent = updated.title || sceneSpec?.name || updated.scene_id;
    if (sceneSpec?.name) panel['scene-label'].title = sceneSpec.name;
  },
  onArchivedActive(catalogResult) {
    const nextActive = catalogResult?.scenes?.[0]?.scene_id;
    if (nextActive) {
      void switchToScene(nextActive);
      return;
    }
    manuallySwitched = true;
    sceneRequest += 1;
    pendingNewScene = false;
    knownSceneIdsBeforeNew = new Set();
    followScene = undefined;
    resetSceneState({
      keepEnvironmentRefs: true,
      emptyCaption: 'Todas as cenas estão arquivadas',
    });
    sceneManager.setStatus('Todas as cenas estão arquivadas. Use Gerir cenas para restaurar ou clique em Nova cena.');
    pollFingerprint = undefined;
    updateControls();
    notifyDirectionContext();
    wakePoll();
  },
  onSyncControls: updateControls,
});
const appearanceControls = attachAppearanceControls({
  panel, context: () => ({ project, scene_id: sceneId, base_revision: revision }),
  call: async (name, args) => structured(await callTool(name, name === 'set_low_poly_appearance' ? { ...args, panel_format: true } : args, 120000)),
  async onResult(result) {
    await applyState(result);
    notifyDirectionContext();
  },
});
const cameraCards = attachCameraCards({
  panel, context: () => ({ project, scene_id: sceneId, revision, frames, fps }),
  call: async (name, args) => structured(await callTool(name, args, 30000)),
  seek: (seconds) => seekFrame(1 + seconds * fps),
  onChange: () => notifyDirectionContext(),
});
const choreographyControls = attachChoreographyControls({
  panel, context: () => ({ project, scene_id: sceneId, revision, fps, pathEditing }),
  call: async (name, args) => structured(await callTool(name, args, 120000)),
  seek: (frame) => seekFrame(frame),
});
const depthControls = attachDepthControls({
  panel, context: () => ({ project, scene_id: sceneId, revision, pathEditing: pathEditing || propEditor?.active || vehicleResponse?.active || worldProfile?.active || objectSpeed?.active, exporting }),
  getViewer: () => viewer,
  call: async (name, args) => structured(await callTool(name, args, 1200000)),
  canDownload: () => Boolean(app.getHostCapabilities()?.downloadFile),
  async download(file) {
    const result = await app.downloadFile({ contents: [{ type: 'resource_link', ...file }] }, { timeout: 60000 });
    if (result.isError) throw new Error('O download foi cancelado ou recusado.');
  },
  onBusy: () => updateControls(),
});
const releaseArtwork = attachEmptyMonitor(panel['empty-art']);
const dropEditor = attachDropEditor({
  panel, getView: () => ({ canvas, view: viewer }), getSpec: () => sceneSpec,
  canEdit: () => connected && !editorialPreview && !editorialBusy && !pathEditing && !worldProfile?.active && !objectSpeed?.active && !stopped && !sceneSpec?.physics_carry,
  isPlaying: () => playback !== undefined,
  pause, sync: updateControls, redraw: () => { draw(currentFrame); updateControls(); },
  play: () => { draw(1); play(); },
  call: async (name, args) => structured(await callTool(name, {
    project, scene_id: sceneId, base_revision: revision, ...args,
  }, 120000)),
  applyState,
});
dropEditor.reset();
propEditor = attachPropEditor({
  panel, getView: () => ({ canvas, view: viewer }), getSpec: () => sceneSpec,
  getEditableIds: () => propEditableIds,
  getMotionEditableIds: () => motionEditableIds,
  getPoseEditableIds: () => poseEditableIds,
  getFrame: () => currentFrame, getFrames: () => frames, seek: seekFrame,
  canEdit: () => connected && Boolean(viewer) && !editorialPreview && !editorialBusy && !pathEditing && !vehicleResponse?.active && !worldProfile?.active && !objectSpeed?.active && !stopped && !sceneSpec?.physics_drop,
  isPlaying: () => playback !== undefined,
  pause, sync: updateControls, redraw: () => draw(currentFrame),
  play: () => { if (reversePlayback ? currentFrame > 1 : currentFrame < frames) play(); },
  call: async (name, args) => structured(await callTool(name, {
    project, scene_id: sceneId, base_revision: revision, ...args,
  }, 120000)),
  async applyState(state) {
    await applyState(state, { acceptPropRevision: true });
    notifyDirectionContext();
  },
});

async function previewImpactDraft(result, isCurrent) {
  const draft = await unpackScene(result);
  if (!isCurrent()) return null;
  if (!draft || !Array.isArray(result?.contacts?.contacts)) throw new Error('O servidor não retornou o ensaio completo.');
  swapViewer(draft);
  const impacts = [
    ...Object.values(draft.impact_poses?.tracks ?? {}).flat().map(item => item.impact_at),
    ...(draft.impact_poses?.vehicle_collisions ?? []).map(item => item.at),
  ].filter(Number.isFinite);
  const at = Math.min(...impacts);
  let frame = 1;
  if (Number.isFinite(at)) {
    while (frame < frames && sourceFrameAt(frame, fps, draft.animation?.speed_windows) < at) frame++;
  }
  seekFrame(Math.max(1, frame - fps / 2));
  play();
  return { hasVehicleTracks: Object.keys(draft.impact_poses?.vehicle_tracks ?? {}).length > 0 };
}

vehicleResponse = attachVehicleResponseControls({
  panel, pause, sync: updateControls,
  getContext: () => ({
    project, sceneId, revision, available: vehicleResponseAvailable, enabled: Boolean(sceneSpec?.vehicle_impact_response),
    blocked: !viewer || !connected || stopped || exporting || pathEditing || propEditor.active || dropEditor.active || Boolean(worldProfile?.active) || Boolean(objectSpeed?.active),
  }),
  call: async (name, args) => structured(await callTool(name, args, 120000)),
  async showPreview(result, isCurrent) {
    const preview = await previewImpactDraft(result, isCurrent);
    return Boolean(preview?.hasVehicleTracks);
  },
  restorePreview() { swapViewer(sceneSpec); },
  applyState: state => applyState(state),
});

worldProfile = attachWorldProfileControls({
  panel, pause, sync: updateControls,
  getContext: () => ({
    project, sceneId, revision,
    available: Boolean(worldRules),
    worldRules,
    sceneProfile: sceneSpec?.world_profile ?? 'studio',
    sceneOverrides: sceneSpec?.world_rule_overrides ?? {},
    blocked: !viewer || !connected || stopped || exporting || pathEditing || propEditor.active || dropEditor.active || Boolean(vehicleResponse?.active) || Boolean(objectSpeed?.active),
  }),
  call: async (name, args) => structured(await callTool(name, {
    project, scene_id: sceneId, base_revision: revision, ...args,
  }, 120000)),
  showPreview: previewImpactDraft,
  restorePreview() { swapViewer(sceneSpec); },
  async applyState(state) {
    await applyState(state);
    notifyDirectionContext();
  },
});

objectSpeed = attachObjectSpeedControls({
  panel, pause, sync: updateControls,
  getContext: () => ({
    project, sceneId, revision, sceneSpec, currentFrame,
    editableIds: objectSpeedEditableIds,
    blocked: !viewer || !connected || stopped || exporting || pathEditing || propEditor.active || dropEditor.active || Boolean(vehicleResponse?.active) || Boolean(worldProfile?.active),
  }),
  call: async (name, args) => structured(await callTool(name, {
    project, scene_id: sceneId, base_revision: revision, ...args,
  }, 120000)),
  async showPreview(result, isCurrent, seekSeconds, targetId) {
    const draft = await unpackScene(result);
    if (!isCurrent()) return null;
    if (!draft || !Array.isArray(result?.contacts?.contacts)) {
      throw new Error('O servidor não retornou o ensaio completo.');
    }
    await preloadRiders(draft);
    if (!isCurrent()) return null;
    swapViewer(draft);
    if (Number.isFinite(seekSeconds)) {
      const frame = rhythmFrame(draft, targetId, seekSeconds);
      seekFrame(Math.max(1, frame));
    }
    play();
    return { contacts: result.contacts };
  },
  restorePreview() { swapViewer(sceneSpec); },
  async applyState(state) {
    await applyState(state);
    notifyDirectionContext();
  },
});

const pathEditor = attachPathEditor({
  stage: panel.stage, getViewer: () => viewer, getScene: () => sceneSpec, getRevision: () => revision,
  getFrame: () => currentFrame,
  onStart() {
    pause();
    propEditor.reset();
    viewer?.setDropPreview();
    dropEditor.reset();
    pathEditing = true;
    for (const region of document.querySelectorAll('.transport,#guide-toggle')) region.inert = true;
    updateControls();
  },
  onExit() {
    endRehearsal();
    pathEditing = false;
    for (const region of document.querySelectorAll('.transport,#guide-toggle')) region.inert = false;
    updateControls();
    draw(currentFrame);
  },
  onPreview({ key, path, clear = false, redirect = false }) {
    if (redirect) {
      if (rehearsal.swapped) swapViewer(sceneSpec);
      rehearsal.swapped = false;
      rehearsal.key = key;
      return;
    }
    if (rehearsal.key && rehearsal.key !== key) showPublishedRoute(rehearsal.key);
    rehearsal.key = key;
    rehearsal.path = path;
    rehearsal.clear = clear;
    const accepted = applyRehearsal();
    // Let the editor clear a rejected preview before the library queries currentForSave.
    queueMicrotask(() => pathLibrary?.render());
    return accepted;
  },
  onView(mode, key, redirectFrame) {
    rehearsal.view = mode;
    if (rehearsal.key && rehearsal.key !== key) {
      showPublishedRoute(rehearsal.key);
      rehearsal.path = null;
      rehearsal.clear = false;
    }
    rehearsal.key = key;
    // Plan: the canvas shows the map, so the transport rests. Scene: play and scrub the draft through the camera.
    if (mode === 'plan') pause();
    panel.transport.inert = mode === 'plan';
    if (pathEditor.redirecting) {
      if (mode === 'plan' && redirectFrame !== undefined) {
        seekFrame(redirectFrame);
        pathEditor.redraw();
      }
      updateControls();
      return;
    }
    const through = mode === 'scene' ? rehearsalSpec(key) : null;
    if (through) { swapViewer(through); rehearsal.swapped = true; }
    else if (rehearsal.swapped) { swapViewer(sceneSpec); rehearsal.swapped = false; }
    applyRehearsal();
    updateControls();
  },
  async onRehearseRedirect(target, frame, points, baseRevision) {
    const initialScope = scope;
    const initialScene = sceneId;
    const result = structured(await callTool('rehearse_low_poly_route_redirect', {
      project, scene_id: initialScene, base_revision: baseRevision, object_id: target.slice(7), frame, points,
    }, 120000));
    const spec = await unpackScene(result);
    if (initialScope !== scope || stopped || initialScene !== sceneId || baseRevision !== revision) {
      throw new Error('A cena mudou durante o ensaio. Abra Trajetória novamente.');
    }
    if (!spec || !Array.isArray(result?.contacts?.contacts)) throw new Error('A simulação do desvio não retornou uma prévia completa.');
    const id = target.slice(7);
    const start = spec.route_redirects?.[id]?.at(-1)?.at ?? 1;
    const impacted = Object.entries(spec.impact_poses?.tracks ?? {}).filter(([, tracks]) =>
      tracks.some(track => track.car_id === id && track.impact_at >= start));
    const simulated = new Set(impacted.map(([object]) => object));
    for (const { a, b, at } of spec.impact_poses?.vehicle_collisions ?? []) {
      if (at < start) continue;
      if (a === id) simulated.add(b);
      if (b === id) simulated.add(a);
    }
    const relevant = item => item.a === id && !simulated.has(item.b) || item.b === id && !simulated.has(item.a);
    const contact = result.contacts.contacts.find(item => item.end_frame >= frame && relevant(item));
    const between = result.contacts.between_frames?.find(item => item.screen_frame >= frame && relevant(item));
    const summary = [];
    if (simulated.size) summary.push('Impacto simulado na rota do carro.');
    if (between && (!contact || between.screen_frame < Math.max(Math.ceil(frame), contact.start_frame))) {
      const obstacle = between.a === id ? between.b : between.a;
      summary.push(`Possível contato com ${obstacle} entre os quadros ${between.start_frame} e ${between.end_frame}.`);
    } else if (contact) {
      const obstacle = contact.a === id ? contact.b : contact.a;
      summary.push(`Possível contato com ${obstacle} no quadro ${Math.max(Math.ceil(frame), contact.start_frame)}.`);
    }
    if (!summary.length) summary.push('A checagem não encontrou contato no desvio.');
    return { spec, message: summary.join(' ') + ' Confira o ensaio antes de aplicar.' };
  },
  onEditScene: pause,
  onShowRedirect({ spec }, frame) {
    swapViewer(spec);
    rehearsal.swapped = true;
    seekFrame(Math.max(1, frame - fps / 2));
    play();
  },
  async onApply(target, points, curve, baseRevision, rehearsed) {
    const currentScope = scope;
    // The editor sends the revision the drawing started on; the backend refuses it if the scene moved on.
    if (!baseRevision) throw new Error('A revisão de origem do traçado é desconhecida. Redesenhe sobre a cena atual.');
    if (curve?.redirect !== undefined) {
      const result = structured(await callTool('apply_low_poly_route_redirect', {
        project, scene_id: sceneId, base_revision: baseRevision, object_id: target.slice(7), frame: curve.redirect, points,
      }, 120000));
      if (!result?.revision) throw new Error('O desvio não foi gravado.');
      if (scope !== currentScope || stopped || sceneId !== result.scene_id) return;
      await applyState(result);
      if (scope !== currentScope || stopped || sceneId !== result.scene_id) return;
      if (revision !== result.revision) throw new Error('O desvio foi salvo, mas o monitor não conseguiu abrir a nova revisão.');
      notifyDirectionContext({ target, revision: result.revision, points: points.length });
      return;
    }
    if (curve?.reset) {
      const reset = structured(await callTool('reset_low_poly_trajectory', {
        project, scene_id: sceneId, target, base_revision: baseRevision, to: curve.reset,
        ...(curve.initialRevision ? { expected_initial_revision: curve.initialRevision } : {}),
      }, 120000));
      if (!reset?.revision) throw new Error('A volta à trajetória inicial não foi confirmada.');
      lastApplied = { key: rehearsal.key, rehearsed, stored: reset.scene?.ground_paths?.[rehearsal.key] ?? null };
      if (scope !== currentScope || stopped || sceneId !== reset.scene_id) return;
      await applyState(reset);
      notifyDirectionContext({ target, revision: reset.revision, reset: curve.reset });
      return;
    }
    if (curve?.restore) {
      const restored = structured(await callTool('restore_low_poly_trajectory', {
        project, scene_id: sceneId, entry_id: curve.restore, base_revision: baseRevision,
        ...(curve.libraryVersion == null ? {} : { expected_library_version: curve.libraryVersion }),
      }, 120000));
      if (!restored?.revision) throw new Error('A volta ao trajeto salvo não foi confirmada.');
      lastApplied = { key: rehearsal.key, rehearsed, stored: restored.scene?.ground_paths?.[rehearsal.key] ?? null };
      if (scope !== currentScope || stopped || sceneId !== restored.scene_id) return;
      await applyState(restored);
      notifyDirectionContext({ target, revision: restored.revision, restored: curve.restore });
      return;
    }
    const result = structured(await callTool('apply_low_poly_path', {
      project, scene_id: sceneId, base_revision: baseRevision, target, points,
      interpolation: curve?.interpolation ?? 'linear', ...(curve?.handles ? { handles: curve.handles } : {}),
      ...(curve?.looks ? { looks: curve.looks } : {}),
      ...(curve?.aim ? { aim: curve.aim, aim_yaw: curve.aim_yaw ?? 0, aim_pitch: curve.aim_pitch ?? 0 } : {}),
    }, 120000));
    lastApplied = { key: rehearsal.key, rehearsed, stored: result?.scene?.ground_paths?.[rehearsal.key] };
    if (!result?.revision) throw new Error('A gravação da trajetória não foi confirmada.');
    if (scope !== currentScope || stopped || sceneId !== result.scene_id) return;
    await applyState(result);
    notifyDirectionContext({ target, revision: result.revision, points: points.length, interpolation: curve?.interpolation ?? 'linear' });
  },
});
let lastApplied;

// Scene spec that looks through the camera being edited, when it is not the active one.
function rehearsalSpec(key) {
  if (!sceneSpec || !key || !(key === 'camera' || key.startsWith('camera:'))) return null;
  const active = sceneSpec.active_camera ? 'camera:' + sceneSpec.active_camera : 'camera';
  return key === active ? null : { ...sceneSpec, active_camera: key === 'camera' ? null : key.slice(7) };
}

function showPublishedRoute(key) {
  viewer?.setGroundPath(key, sceneSpec?.ground_paths?.[key] ?? null);
}

// Same evaluator and clock as the export: the draft path is set on the engine and the frame is redrawn.
function applyRehearsal() {
  if (!viewer || !sceneSpec || !rehearsal.key) return false;
  // A legacy viewer only mounts its active camera. The plan draws the other
  // camera's draft itself until onView mounts that camera for playback.
  const mapOnly = rehearsal.view === 'plan' && !sceneSpec.direction && rehearsalSpec(rehearsal.key);
  if (!mapOnly) {
    const path = rehearsal.clear ? null : rehearsal.path ?? sceneSpec.ground_paths?.[rehearsal.key] ?? null;
    let accepted;
    try {
      accepted = viewer.setGroundPath(rehearsal.key, path, !rehearsal.clear && !rehearsal.path);
    } catch (error) {
      console.warn(error.message);
    }
    if (!accepted) {
      rehearsal.path = null;
      rehearsal.clear = false;
      return false;
    }
  }
  if (rehearsal.view === 'scene') draw(currentFrame);
  else {
    viewer.pose(currentFrame);
    pathEditor.redraw();
  }
  return true;
}

// Cancel or Apply: the viewer goes back to the published scene (Apply then receives the new revision).
function endRehearsal() {
  if (rehearsal.swapped) swapViewer(sceneSpec);
  else if (rehearsal.key) showPublishedRoute(rehearsal.key);
  rehearsal = { key: undefined, path: null, clear: false, view: 'plan', swapped: false };
}

const pathLibrary = attachPathLibrary({
  panel, context: () => ({ project, scene_id: sceneId }), editor: pathEditor,
  call: async (name, args) => structured(await callTool(name, args, 30000)),
});
panel['path-toggle'].addEventListener('click', () => { if (pathEditor.active) void pathLibrary.refresh(true); else pathLibrary.render(); });

const secondsLabel = (seconds) => seconds.toLocaleString('pt-BR', { maximumFractionDigits: 2 }) + ' s';

// Keep the overlays within the actual camera image, including vertical formats and letterboxing.
function fitGuides() {
  const visibleCanvas = canvas?.getBoundingClientRect();
  const top = visibleCanvas ? Math.max(0, (panel.stage.clientHeight - visibleCanvas.height) / 2) : 0;
  const left = visibleCanvas ? Math.max(0, (panel.stage.clientWidth - visibleCanvas.width) / 2) : 0;
  panel.stage.style.setProperty('--guide-top', top + 'px');
  panel.stage.style.setProperty('--guide-left', left + 'px');
}
const sizeObserver = new ResizeObserver(fitGuides);
sizeObserver.observe(panel.stage);

function aspectLabel(width, height) {
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return (width / a) + ':' + (height / a);
}

function status(text, online = false) {
  if (panel.connection.textContent !== text) panel.connection.textContent = text;
  panel.connection.dataset.connected = String(online);
  choreographyControls.refresh(connected && online);
  depthControls.refresh(connected && online);
}

function message(element, text = '', error = false) {
  element.textContent = text;
  element.hidden = !text;
  element.dataset.error = String(error);
}

function updateControls() {
  panel['review-open'].disabled = !viewer || !connected || !revision || !sceneId || editorialPreview || stopped || hostLost;
  panel.scrubber.disabled = !viewer || frames <= 1;
  panel.play.disabled = panel.scrubber.disabled || !dropEditor.canPlay || propEditor?.canPlay === false;
  panel['play-reverse'].disabled = panel.scrubber.disabled || !dropEditor.canPlay || propEditor?.canPlay === false;
  panel['play-reverse'].setAttribute('aria-pressed', String(reversePlayback));
  panel['step-back'].disabled = !viewer || currentFrame <= 1;
  panel['step-next'].disabled = !viewer || currentFrame >= frames;
  panel.scrubber.max = frames;
  panel.dropzone.disabled = !connected || !project || !projectPicker.ready || readingFiles;
  panel['export-mp4'].disabled = !connected || !viewer || !revision || exporting || editorialBusy || pathEditing || depthControls.busy ||
    dropEditor.active || Boolean(propEditor?.active) || Boolean(vehicleResponse?.active) || Boolean(worldProfile?.active) || Boolean(objectSpeed?.active);
  const editingAssembly = editorialPreview || editorialBusy;
  panel['path-toggle'].inert = editingAssembly || Boolean(propEditor?.active || vehicleResponse?.active || worldProfile?.active || objectSpeed?.active);
  for (const id of ['prop-toggle', 'object-speed-toggle', 'world-profile-toggle', 'vehicle-response-toggle', 'choreography-panel']) panel[id].inert = editingAssembly;
  panel['cards-panel'].inert = editingAssembly || document.body.classList.contains('monitor-expanded');
  panel['card-marks'].hidden = editorialPreview;
  panel.stage.dataset.propEdit = String(Boolean(propEditor?.enabled));
  dropEditor.refresh();
  propEditor?.refresh();
  vehicleResponse?.refresh();
  worldProfile?.refresh();
  objectSpeed?.refresh();
  appearanceControls.refresh(connected);
  cameraCards.setConnected(connected);
  choreographyControls.refresh(connected && panel.connection.dataset.connected === 'true');
  depthControls.refresh(connected && panel.connection.dataset.connected === 'true');
  updateEditorialControls();
  updateTransportReadout();
  sceneManager?.refresh();
  projectAssets.refresh();
}

function resetExport() {
  exportedVideo = undefined;
  exportedPrompt = undefined;
  panel['export-result'].hidden = true;
  panel['download-mp4'].hidden = true;
  panel['download-prompt'].hidden = true;
  panel['export-contacts'].hidden = true;
  panel['export-location'].hidden = true;
  panel['export-location'].textContent = '';
}

async function exportMp4() {
  if (panel['export-mp4'].disabled) return;
  const selected = { project, scene_id: sceneId, revision, video: true };
  const currentScope = scope;
  exporting = true;
  resetExport();
  panel['export-result'].hidden = false;
  panel['export-result'].dataset.error = 'false';
  panel['export-status'].textContent = 'Gerando o vídeo da revisão ' + selected.revision.slice(0, 7) + '… Você pode continuar trabalhando.';
  panel['export-mp4'].textContent = 'Gerando MP4…';
  panel['export-mp4'].setAttribute('aria-busy', 'true');
  updateControls();
  try {
    const result = structured(await callTool('export_low_poly_scene', selected, 1200000));
    if (scope !== currentScope || stopped || sceneId !== selected.scene_id) return;
    if (!result?.artifacts?.video?.path) throw new Error('O arquivo MP4 não foi confirmado.');
    exportedVideo = result.download;
    exportedPrompt = result.prompt_download;
    const included = cameraCards.deck.cards.filter((card) => card.enabled).length;
    panel['export-status'].textContent = 'MP4 e prompt.txt prontos · revisão ' + selected.revision.slice(0, 7) +
      ' · ' + included + (included === 1 ? ' card de câmera' : ' cards de câmera');
    panel['export-location'].textContent = 'Salvos em ' + result.artifacts.video.path +
      (result.artifacts.prompt ? '  ·  ' + result.artifacts.prompt.path : '');
    panel['export-location'].hidden = false;
    panel['download-mp4'].hidden = !exportedVideo || !app.getHostCapabilities()?.downloadFile;
    panel['download-prompt'].hidden = !exportedPrompt || !app.getHostCapabilities()?.downloadFile;
    const contacts = result.contacts;
    panel['export-contacts'].hidden = !contacts || contacts.ok !== false;
    panel['export-contacts'].textContent = contacts?.ok === false
      ? 'Atenção: possíveis contatos entre objetos neste vídeo. Confira os quadros indicados. ' + contacts.summary.join(' ') : '';
  } catch (error) {
    if (scope !== currentScope || stopped || sceneId !== selected.scene_id) return;
    panel['export-result'].dataset.error = 'true';
    panel['export-status'].textContent = 'Não foi possível exportar o MP4. ' + error.message;
  } finally {
    exporting = false;
    panel['export-mp4'].textContent = 'Exportar MP4';
    panel['export-mp4'].setAttribute('aria-busy', 'false');
    updateControls();
  }
}

async function downloadPrompt() {
  if (!exportedPrompt || panel['download-prompt'].disabled) return;
  const file = exportedPrompt;
  panel['download-prompt'].disabled = true;
  try {
    const result = await app.downloadFile({ contents: [{ type: 'resource_link', ...file }] }, { timeout: 60000 });
    if (result.isError) throw new Error('O download foi cancelado ou recusado.');
  } catch (error) {
    panel['export-result'].dataset.error = 'true';
    panel['export-status'].textContent = error.message + ' O prompt.txt continua salvo no local indicado.';
  } finally {
    panel['download-prompt'].disabled = false;
  }
}

async function downloadMp4() {
  if (!exportedVideo || panel['download-mp4'].disabled) return;
  const currentScope = scope;
  const video = exportedVideo;
  panel['download-mp4'].disabled = true;
  panel['download-mp4'].textContent = 'Baixando…';
  panel['export-result'].dataset.error = 'false';
  try {
    const result = await app.downloadFile({ contents: [{ type: 'resource_link', ...video }] }, { timeout: 120000 });
    if (result.isError) throw new Error('O download foi cancelado ou recusado.');
    if (scope === currentScope && !stopped && video === exportedVideo) {
      panel['export-status'].textContent = 'MP4 pronto. Download solicitado.';
    }
  } catch (error) {
    if (scope === currentScope && !stopped && video === exportedVideo) {
      panel['export-result'].dataset.error = 'true';
      panel['export-status'].textContent = error.message + ' O MP4 continua salvo no local indicado.';
    }
  } finally {
    panel['download-mp4'].disabled = false;
    panel['download-mp4'].textContent = 'Baixar MP4';
  }
}

function timecodeFromSeconds(seconds) {
  const centiseconds = Math.floor(Math.max(0, seconds * 100) + 1e-9);
  const pad = (number) => String(number).padStart(2, '0');
  return pad(Math.floor(centiseconds / 6000)) + ':' +
    pad(Math.floor(centiseconds / 100) % 60) + '.' + pad(centiseconds % 100);
}

function timecode(frame) {
  return timecodeFromSeconds((frame - 1) / fps);
}

function formatClockNumber(value) {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
}

function activeAnimation() {
  return displayedSpec?.animation ?? sceneSpec?.animation ?? { frames, fps };
}

function authoredMonitorFrame() {
  return editorialFrameAt(currentFrame, editorialPreview ? activeAnimation().editorial_reverse : null);
}

function updateEditorialControls() {
  const available = Boolean(viewer && frames > 1);
  const busy = !connected || !revision || editorialBusy || exporting || pathEditing || dropEditor.active ||
    propEditor?.active || vehicleResponse?.active || worldProfile?.active || objectSpeed?.active;
  const saved = sceneSpec?.animation?.editorial_reverse;
  const choreography = Boolean(sceneSpec?.choreography);
  panel['editorial-controls'].hidden = !available;
  panel['editorial-start'].max = frames - 1;
  panel['editorial-end'].max = frames;
  for (const id of ['editorial-start', 'editorial-end', 'editorial-mark-start', 'editorial-mark-end', 'editorial-save']) {
    panel[id].disabled = !available || Boolean(busy) || choreography;
  }
  panel['editorial-preview'].disabled = !saved || Boolean(busy);
  panel['editorial-preview'].setAttribute('aria-pressed', String(editorialPreview));
  panel['editorial-preview'].textContent = editorialPreview ? 'Voltar à ordem da cena' : 'Ver montagem';
  panel['editorial-clear'].disabled = !saved || Boolean(busy);
  panel['editorial-badge'].hidden = !saved;
  if (saved) panel['editorial-badge'].textContent = editorialPreview
    ? `Montagem · reverso q${saved.start_frame}–${saved.end_frame}`
    : `MP4 · reverso salvo q${saved.start_frame}–${saved.end_frame}`;
}

async function saveEditorialReverse(interval) {
  const currentScope = scope;
  pause();
  editorialBusy = true;
  message(panel['editorial-status'], 'Salvando montagem…');
  updateControls();
  try {
    const result = structured(await callTool('apply_low_poly_editorial_reverse', {
      project, scene_id: sceneId, base_revision: revision, interval,
    }, 120000));
    if (scope !== currentScope || stopped) return;
    if (!result?.revision || !(result.scene || result.scene_gzip)) throw new Error('O servidor não confirmou a revisão.');
    await applyState(result);
    if (scope !== currentScope || stopped) return;
    if (revision !== result.revision) throw new Error('A revisão foi gravada, mas o monitor não conseguiu abrir a montagem.');
    editorialPreview = Boolean(interval);
    draw(interval ? interval.start_frame : currentFrame);
    notifyDirectionContext();
    message(panel['editorial-status'], interval ? 'Reverso aplicado ao MP4.' : 'Ordem original restaurada no MP4.');
  } catch (error) {
    if (scope === currentScope && !stopped) message(panel['editorial-status'], error.message, true);
  } finally {
    if (scope === currentScope) {
      editorialBusy = false;
      updateControls();
    }
  }
}

// DOM only. Markers never enter the renderer, depth buffer or exported frames.
const markers = panel['contact-markers'];
const markerToggle = panel['contact-toggle'];
function drawContacts(pair) {
  markers.replaceChildren();
  markerToggle.hidden = !pair?.contacts;
  if (!canvas || markerToggle.hidden || markerToggle.getAttribute('aria-pressed') !== 'true') return;
  const frame = canvas.getBoundingClientRect(), stage = panel.stage.getBoundingClientRect();
  for (const c of pair.contacts) {
    if (c.force_n <= 0) continue;
    const p = new Vector3().fromArray(c.point).project(viewer.camera);
    if (Math.max(Math.abs(p.x),Math.abs(p.y),Math.abs(p.z)) > 1) continue;
    const dot = document.createElement('span');
    dot.dataset.state = c.state;
    dot.style.left = (frame.left-stage.left+frame.width*(p.x+1)/2)+'px';
    dot.style.top = (frame.top-stage.top+frame.height*(1-p.y)/2)+'px';
    dot.textContent = c.force_n.toFixed(1)+' N';
    markers.append(dot);
  }
}
markerToggle.addEventListener('click',()=>{
  markerToggle.setAttribute('aria-pressed',String(markerToggle.getAttribute('aria-pressed')!=='true'));
  drawContacts(viewer?.getPairState?.());
});
new ResizeObserver(()=>drawContacts(viewer?.getPairState?.())).observe(panel.stage);

function updateTransportReadout() {
  const screenOut = panel['screen-frame'];
  const sourceOut = panel['source-frame'];
  const monitorBadge = panel['monitor-state'];
  const worldBadge = panel['world-clock-state'];
  const reverseBadge = panel['reverse-badge'];
  const contactOut = panel['soft-contact-state'];
  const contact = viewer?.getSoftContactState();
  const fall = viewer?.getFallState?.();
  const pair = viewer?.getPairState?.();
  drawContacts(pair);
  contactOut.hidden = !contact && !fall && !pair;
  if (pair) {
    const labels = {
      support: 'Apoio', step: 'Passo', fall: 'Queda',
      walk: 'Marcha', run: 'Corrida', stumble: 'Tropeço',
      still: 'Parado', recover: 'Recuperação', rise: 'Levantar',
      kneel: 'Ajoelhar', assist: 'Amparo',
    };
    const force = Number.isFinite(pair.force_n) ? pair.force_n : 0;
    const floors = pair.floor_m ?? [];
    contactOut.value = pair.phases.map(p => labels[p] ?? p).join(' / ') + ' · ' + force.toFixed(1) + ' N';
    if (pair.authority) contactOut.value += pair.authority === 'reference' ? ' · Guiada' : ' · Física';
    contactOut.title = pair.actors.map((actor, i) => actor + ' · ' + (labels[pair.phases[i]] ?? pair.phases[i]) +
      ' · piso ' + (((Number.isFinite(floors[i]) ? floors[i] : 0)) * 1000).toFixed(2) + ' mm').join(' / ');
    if (pair.contacts) {
      const active = pair.contacts.filter(c => c.force_n > 0);
      const states = { stick: 'aderência', slip: 'deslizamento', cap: 'limite de compressão' };
      contactOut.value += ' · ' + active.length + (active.length === 1 ? ' contato' : ' contatos');
      if (active.some(c => c.state === 'slip')) contactOut.value += ' · deslizando';
      for (const c of active) contactOut.title += '\n' + c.a + ' ↔ ' + c.b + ' · ' + (states[c.state] ?? c.state) +
        ' · ' + c.force_n.toFixed(1) + ' N · ' + c.depth_m.map(d => (d * 1000).toFixed(2)).join(' / ') + ' mm';
    }
  } else contactOut.removeAttribute('title');
  if (fall) contactOut.value = fall.phase==='gait' ? 'Marcha dirigida' : fall.phase==='step' ? 'Passo assistido' : 'Queda articulada · '+fall.seconds.toFixed(2)+' s';
  if (contact) {
    const label = { idle: 'Mãos em repouso', approach: 'Aproximação', contact: 'Contato', separate: 'Separação' };
    contactOut.value = label[contact.phase];
    if (contact.phase === 'contact') {
      const error = Math.max(contact.palm_gap_m, contact.palm_lateral_offset_m);
      contactOut.value = error > .005 || contact.axial_overlap_m > .002
        ? `Contato fora da tolerância · ${formatClockNumber(Math.max(error, contact.axial_overlap_m) * 100)} cm`
        : `Contato · compressão ${formatClockNumber(contact.compression * 100)}%`;
    }
    const load = contact.response;
    contactOut.title = 'Compressão da mão na direção do contato. Tempo-fonte da cena.';
    if (load?.step) {
      contactOut.value = {shift:'Transferência de peso',back:'Passo de recuo',
        brace:'Apoio recuperado',return:'Retorno do pé'}[load.step.phase];
      contactOut.title = 'Recuo assistido do pé direito. Pé esquerdo apoiado.';
    } else if (load && contact.phase === 'contact') {
      const stats = contact.palms.map(p=>p.stance).filter(Boolean);
      if (load.missed) contactOut.value = 'Palmas fora de alcance';
      else if (stats.some(s=>s.margin_m<0)) contactOut.value = 'Pressão fora da base';
      else if (Math.max(contact.palm_gap_m,contact.palm_lateral_offset_m)<=.005 && contact.axial_overlap_m<=.002) contactOut.value = 'Pressão · '+formatClockNumber(load.force_n)+' N';
      contactOut.title = 'Força estimada. '+stats.map((s,i)=>
        'Ator '+(i+1)+' · carga E/D '+s.foot_share.map(x=>Math.round(x*100)+'%').join('/')).join(' · ');
    }
  }
  const seat = viewer?.getSeatState?.();
  if (seat) {
    contactOut.hidden = false;
    const issue = seat.issues[0];
    const state = seat.seatGap <= .003 ? 'Assento' : 'Piso';
    contactOut.value = (issue ? issue.surface + ' · ' + issue.reason : state + ' · apoio geométrico') + ' · carga não verificada';
    const hit = seat.issues.find(i => i.triangles);
    contactOut.title = seat.actor + (hit ? ' · ' + hit.surface + ' · triângulos em invasão: ' + hit.triangles : '') +
      ' · vértices ao assento ' + (1000 * seat.seatGap).toFixed(1) + ' mm · ' +
      seat.feet.map(f => f.side + ' ' + (f.state === 'plant' ? 'apoio' : 'passo')).join(' / ');
  }
  const flightOut = panel['flight-state'];
  const flight = viewer?.getFlightState();
  flightOut.hidden = !flight;
  if (flight) {
    if (flight.phase === 'runway') flightOut.value = `Decolagem · corrida a ${formatClockNumber(flight.speed)} m/s`;
    else if (flight.phase === 'rollout') flightOut.value = `Pouso · frenando a ${formatClockNumber(flight.speed)} m/s`;
    else flightOut.value = flight.landed
      ? `No solo · toque em ${secondsLabel(flight.touchdown_seconds)} fonte`
      : `Em voo · Z ${formatClockNumber(flight.position[2])} m · ${formatClockNumber(flight.speed)} m/s`;
    flightOut.title = 'Altura em relação ao piso e velocidade em relação ao chão, no tempo-fonte.';
  }
  if (!viewer) {
    screenOut.value = '—';
    sourceOut.value = '—';
    delete screenOut.dataset.screenFrame;
    delete sourceOut.dataset.sourceFrame;
    monitorBadge.hidden = true;
    monitorBadge.dataset.state = 'idle';
    worldBadge.hidden = true;
    worldBadge.dataset.rateKind = 'normal';
    reverseBadge.hidden = true;
    return;
  }
  const clock = describeTransportClock(currentFrame, activeAnimation(), authoredMonitorFrame());
  screenOut.value = `q${formatClockNumber(clock.screenFrame)} / ${clock.frames} · ${timecodeFromSeconds(clock.screenSeconds)}`;
  screenOut.dataset.screenFrame = String(clock.screenFrame);
  sourceOut.value = `q${formatClockNumber(clock.sourceFrame)} · ${timecodeFromSeconds(clock.sourceSeconds)}`;
  sourceOut.dataset.sourceFrame = String(clock.sourceFrame);

  monitorBadge.hidden = false;
  if (playback !== undefined) {
    monitorBadge.dataset.state = reversePlayback ? 'playing-reverse' : 'playing';
    monitorBadge.textContent = reversePlayback ? 'Reproduzindo em reverso' : 'Reproduzindo';
    monitorBadge.title = reversePlayback
      ? 'Reprodução reversa local no monitor (apenas prévia).'
      : 'Reprodução normal no monitor.';
  } else {
    monitorBadge.dataset.state = 'paused';
    monitorBadge.textContent = 'Pausa do monitor';
    monitorBadge.title = 'Pausa local do monitor: não altera a cena nem entra no vídeo exportado.';
  }

  worldBadge.hidden = false;
  worldBadge.dataset.rateKind = clock.rateKind;
  worldBadge.dataset.rate = String(clock.rate);
  if (clock.rateKind === 'frozen') {
    worldBadge.textContent = 'Parada do mundo · 0× no vídeo';
    worldBadge.title = 'Janela de 0× gravada na cena: o tempo-fonte não avança aqui e essa parada entra no vídeo exportado.';
  } else if (clock.rateKind === 'slow') {
    worldBadge.textContent = `Câmera lenta · ${formatClockNumber(clock.rate)}× no vídeo`;
    worldBadge.title = 'Janela de câmera lenta gravada na cena; altera o vídeo exportado.';
  } else if (clock.rateKind === 'fast') {
    worldBadge.textContent = `Acelerado · ${formatClockNumber(clock.rate)}× no vídeo`;
    worldBadge.title = 'Janela acelerada gravada na cena; altera o vídeo exportado.';
  } else {
    worldBadge.textContent = 'Mundo em 1× · no vídeo';
    worldBadge.title = 'Velocidade normal do mundo na cena.';
  }
  reverseBadge.hidden = !reversePlayback;
}

function draw(frame, refreshControls = false) {
  currentFrame = Math.min(Math.max(frame, 1), frames);
  if (refreshControls) updateControls();
  const authoredFrame = authoredMonitorFrame();
  viewer?.draw(authoredFrame);
  panel.scrubber.value = Math.floor(currentFrame);
  panel.timecode.value = timecode(currentFrame);
  const frameNumber = Math.floor(currentFrame);
  cameraCards.time((authoredFrame - 1) / fps);
  if (pathEditing) pathEditor.frameChanged();
  panel['frame-value'].value = viewer ? String(frameNumber).padStart(String(frames).length, '0') + ' / ' + frames : '—';
  panel.scrubber.style.setProperty('--progress', (frames > 1 ? (frameNumber - 1) / (frames - 1) * 100 : 0) + '%');
  panel['step-back'].disabled = !viewer || currentFrame <= 1;
  panel['step-next'].disabled = !viewer || frameNumber >= frames;
  const lens = viewer ? Number(viewer.camera.getFocalLength().toFixed(1)).toLocaleString('pt-BR') + ' mm' : '—';
  if (panel['shot-lens'].textContent !== lens) panel['shot-lens'].textContent = lens;
  panel.scrubber.setAttribute('aria-valuetext', 'Quadro ' + Math.floor(currentFrame) + ' de ' + frames);
  updateTransportReadout();
  objectSpeed?.syncClock();
}

function pause() {
  cancelAnimationFrame(playback);
  playback = undefined;
  panel.play.dataset.playing = 'false';
  panel.play.setAttribute('aria-label', 'Reproduzir');
  updateTransportReadout();
}

function play() {
  if (!viewer || frames <= 1) return;
  if (reversePlayback) {
    if (currentFrame <= 1) draw(frames);
  } else if (currentFrame >= frames) {
    draw(1);
  }
  const from = currentFrame;
  const started = performance.now();
  panel.play.dataset.playing = 'true';
  panel.play.setAttribute('aria-label', 'Pausar');
  function tick(now) {
    const elapsed = Math.max(0, now - started) * fps / 1000;
    draw(reversePlayback ? from - elapsed : from + elapsed);
    if (reversePlayback ? currentFrame > 1 : currentFrame < frames) playback = requestAnimationFrame(tick);
    else {
      pause();
      updateControls();
      if (propEditor.enabled) draw(currentFrame);
    }
  }
  playback = requestAnimationFrame(tick);
  updateControls();
}

function releaseView() {
  pause();
  if (!viewer) return;
  propEditor.reset();
  dropEditor.reset();
  const geometries = new Set();
  const materials = new Set();
  viewer.scene.traverse((object) => {
    if (object.geometry) geometries.add(object.geometry);
    if (Array.isArray(object.material)) object.material.forEach((material) => materials.add(material));
    else if (object.material) materials.add(object.material);
    object.shadow?.dispose();
  });
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  viewer.dispose();
  viewer.renderer.forceContextLoss();
  sizeObserver.unobserve(canvas);
  canvas.remove();
  viewer = undefined;
  canvas = undefined;
  displayedSpec = undefined;
}

function mountViewer(spec) {
  const nextCanvas = document.createElement('canvas');
  nextCanvas.setAttribute('aria-label', 'Cena 3D ' + spec.name);
  const { width = 960, height = 540 } = spec;
  const scale = Math.min(1, 1280 / Math.max(width, height));
  const nextView = createScene(nextCanvas, { ...spec, width: Math.round(width * scale), height: Math.round(height * scale) });
  return { nextCanvas, nextView };
}

function swapViewer(spec) {
  if (!spec) return;
  const { nextCanvas, nextView } = mountViewer(spec);
  releaseView();
  canvas = nextCanvas;
  viewer = nextView;
  displayedSpec = spec;
  depthControls.apply();
  canvas.style.setProperty('--scene-ratio', String(viewer.width / viewer.height));
  panel.stage.insertBefore(canvas, panel['path-canvas']);
  sizeObserver.observe(canvas);
  draw(currentFrame);
  pathEditor.redraw();
}

function showScene(state) {
  const spec = state.scene;
  const sameScene = sceneId === state.scene_id;
  if (!sameScene) {
    reversePlayback = false;
    editorialPreview = false;
    resetExport();
  }
  const resume = sameScene && playback !== undefined;
  const seconds = sameScene ? (currentFrame - 1) / fps : 0;
  const { width = 960, height = 540 } = spec;
  const { nextCanvas, nextView } = mountViewer(spec);
  vehicleResponse.reset();
  worldProfile.reset();
  objectSpeed.reset();

  if (!sameScene && pathEditor.active) pathEditor.cancel();
  // A new revision ends any rehearsal view through another camera; the editor decides about its draft.
  rehearsal.swapped = false;
  releaseView();
  canvas = nextCanvas;
  viewer = nextView;
  sceneSpec = spec;
  displayedSpec = spec;
  worldRules = Object.hasOwn(state, 'world_rules') ? state.world_rules : undefined;
  vehicleResponseAvailable = worldRules ? false : (state.vehicle_response_available ?? Boolean(spec.vehicle_impact_response));
  objectSpeedEditableIds = state.object_speed_editable_ids ?? [];
  propEditableIds = state.prop_editable_ids ?? [];
  motionEditableIds = state.motion_editable_ids ?? [];
  poseEditableIds = state.pose_editable_ids ?? [];
  frames = spec.animation?.frames ?? 1;
  fps = spec.animation?.fps ?? 24;
  const edit = spec.animation?.editorial_reverse;
  if (!edit) editorialPreview = false;
  panel['editorial-start'].value = edit?.start_frame ?? 1;
  panel['editorial-end'].value = edit?.end_frame ?? frames;
  message(panel['editorial-status'], edit ? `Reverso salvo nos quadros ${edit.start_frame} a ${edit.end_frame}.`
    : spec.choreography ? 'O contrato de coreografia protege a ordem da cena.' : '');
  canvas.style.setProperty('--scene-ratio', String(viewer.width / viewer.height));
  panel.stage.append(canvas);
  sizeObserver.observe(canvas);
  if (pathEditor.active && rehearsal.key && !pathEditor.redirecting) {
    if (rehearsal.view === 'scene' && rehearsalSpec(rehearsal.key)) { swapViewer(rehearsalSpec(rehearsal.key)); rehearsal.swapped = true; }
    applyRehearsal();
  }
  panel.stage.dataset.hasScene = 'true';
  panel.stage.dataset.dropEdit = String(Boolean(spec.physics_drop && !spec.physics_carry));
  panel.stage.dataset.empty = String(spec.preset === 'studio' && !spec.objects?.length && !spec.camera &&
    !spec.light_rig && !spec.scenery?.groups?.length && spec.lighting === 'clay' &&
    !Object.values(spec.palette ?? {}).some(Boolean) && !spec.animation?.camera_orbit && !spec.active_camera &&
    !Object.keys(spec.ground_paths ?? {}).length);
  panel['empty-stage'].hidden = true;
  panel['stage-caption'].textContent = 'Palco vazio';
  const catalogEntry = sceneManager.activeScenes.find(item => item.scene_id === state.scene_id);
  const readableName = spec.name.replace(/[-_]+/g, ' ');
  const fallbackLabel = readableName.charAt(0).toLocaleUpperCase('pt-BR') + readableName.slice(1);
  panel['scene-label'].textContent = catalogEntry?.title && catalogEntry.title !== spec.name
    ? catalogEntry.title
    : fallbackLabel;
  panel['scene-label'].title = spec.name;
  panel['frame-rate'].textContent = fps + ' fps';
  panel.resolution.textContent = width + ' × ' + height;
  panel.aspect.textContent = aspectLabel(width, height);
  panel['shot-duration'].textContent = secondsLabel(frames / fps);
  const cameras = [{id:null, name:'Principal'}, ...(spec.cameras ?? [])];
  panel['camera-count'].textContent = cameras.length + (cameras.length === 1 ? ' câmera' : ' câmeras');
  panel['camera-list'].textContent = cameras.map(c => c.name + (c.id === (spec.active_camera ?? null) ? ' · ativa' : '')).join('  /  ');
  const lastTime = (frames - 1) / fps;
  panel['timeline-mid'].textContent = secondsLabel(lastTime / 2);
  panel['timeline-end'].textContent = secondsLabel(lastTime);
  panel.revision.value = 'rev ' + state.revision.slice(0, 7);
  panel.revision.title = state.revision;
  panel.revision.hidden = false;
  sceneId = state.scene_id;
  revision = state.revision;
  updateControls();
  draw(1 + seconds * fps);
  pathEditor.refresh();
  if (resume && (reversePlayback ? currentFrame > 1 : currentFrame < frames)) play();
}

function resetSceneState({ keepEnvironmentRefs = true, emptyCaption } = {}) {
  if (pathEditor.active) pathEditor.cancel();
  rehearsal = { key: undefined, path: null, clear: false, view: 'plan', swapped: false };
  appearanceControls.reset();
  cameraCards.reset();
  choreographyControls.reset();
  depthControls.reset();
  pathLibrary.reset();
  scope += 1;
  renderRequest += 1;
  loadingRevision = undefined;
  sceneId = revision = failedRevision = undefined;
  resetExport();
  reversePlayback = false;
  editorialPreview = false;
  editorialBusy = false;
  releaseView();
  sceneSpec = undefined;
  worldRules = undefined;
  vehicleResponseAvailable = false;
  vehicleResponse.reset();
  worldProfile.reset();
  objectSpeed.reset();
  objectSpeedEditableIds = [];
  propEditableIds = [];
  motionEditableIds = [];
  poseEditableIds = [];
  pathEditor.refresh();
  panel['scene-label'].textContent = pendingNewScene ? 'Nova cena' : 'Prévia da cena';
  panel['scene-label'].removeAttribute('title');
  panel.stage.dataset.empty = 'true';
  panel.stage.dataset.hasScene = 'false';
  panel.stage.dataset.dropEdit = 'false';
  panel['stage-caption'].textContent = emptyCaption ?? (pendingNewScene ? 'Palco vazio · nova cena' : 'Aguardando uma cena');
  panel['camera-count'].textContent = 'Câmeras';
  panel['camera-list'].textContent = '—';
  panel['quality-review'].hidden = true;
  for (const id of ['frame-rate', 'resolution', 'aspect', 'shot-duration', 'timeline-mid', 'timeline-end']) {
    panel[id].textContent = '—';
  }
  panel.revision.hidden = true;
  panel['empty-stage'].hidden = false;
  panel['editorial-badge'].hidden = true;
  panel['soft-contact-state'].hidden = true;
  markerToggle.setAttribute('aria-pressed','false');
  drawContacts(null);
  panel['flight-state'].hidden = true;
  message(panel['editorial-status']);
  if (keepEnvironmentRefs) {
    references = references.filter(ref => !ref.scene_id);
  } else {
    references = [];
    thumbnails.clear();
  }
  showReferences();
  frames = 1;
  fps = 24;
  draw(1);
  message(panel['scene-error']);
}

function setProject(name, pinnedScene) {
  if (project === name && followScene === pinnedScene && !pendingNewScene) return;
  pendingNewScene = false;
  knownSceneIdsBeforeNew = new Set();
  pendingDuplicate = null;
  duplicating = false;
  sceneRequest += 1;
  clearTake();
  project = name;
  projectPicker.reset();
  sceneManager.reset();
  followScene = pinnedScene;
  resetSceneState({ keepEnvironmentRefs: false });
  panel['project-name'].textContent = 'Projeto ' + name;
  panel.project.hidden = false;
  message(panel['upload-status']);
  updateControls();
  pollFingerprint = undefined;
  wakePoll();
}

async function switchToScene(targetSceneId) {
  const currentProject = project;
  const req = ++sceneRequest;
  manuallySwitched = true;
  pendingNewScene = false;
  knownSceneIdsBeforeNew = new Set();
  pendingDuplicate = null;
  duplicating = false;
  followScene = targetSceneId;
  sceneManager.clearNotice();
  sceneManager.setStatus('');
  resetSceneState({ keepEnvironmentRefs: true });
  updateControls();
  pollFingerprint = undefined;
  const state = structured(await callTool('get_low_poly_director_state', {
    project: currentProject, scene_id: targetSceneId, panel_format: true,
  }, 30000));
  if (stopped || project !== currentProject || req !== sceneRequest || followScene !== targetSceneId) return;
  if (state?.scene_id && state.scene_id !== targetSceneId) {
    throw new Error('Cena não encontrada neste projeto.');
  }
  await applyState(state);
  if (stopped || project !== currentProject || req !== sceneRequest) return;
  notifyDirectionContext();
  wakePoll();
}

function enterNewScene() {
  manuallySwitched = true;
  sceneRequest += 1;
  knownSceneIdsBeforeNew = new Set([
    ...sceneManager.knownIds,
    ...(sceneId ? [sceneId] : []),
  ]);
  pendingNewScene = true;
  pendingDuplicate = null;
  duplicating = false;
  followScene = undefined;
  sceneManager.clearNotice();
  sceneManager.setStatus('Palco vazio pronto para criar uma nova cena pelo chat.');
  resetSceneState({ keepEnvironmentRefs: true, emptyCaption: 'Palco vazio · nova cena' });
  pollFingerprint = undefined;
  updateControls();
  notifyDirectionContext();
  wakePoll();
}

function isRpcTimeout(error) {
  return /timeout|timed out|exceeded|aborted|-32001/i.test(error?.message || String(error || ''));
}

reviewDesk = attachReview(panel,
  async (name,args) => structured(await callTool(name,args,30000)),
  () => wakePoll(0));
panel['review-open'].onclick = () => {
  const blocked = activeDraftReason();
  if (blocked) return sceneManager.setStatus(blocked);
  if (!viewer || !connected || !revision || !sceneId || editorialPreview || stopped || hostLost ||
      loadingRevision || pendingNewScene || duplicating || displayedSpec !== sceneSpec || failedRevision === revision) {
    return sceneManager.setStatus('Volte à revisão salva e aguarde o monitor carregar para anotar.');
  }
  seekFrame(Math.round(currentFrame));
  reviewDesk.open({project,frame:currentFrame,canvas,jump:seekFrame,
    layers:[{scene_id:sceneId,revision,camera:sceneSpec.active_camera ?? null,start:1,end:frames}]});
};
panel['cinema-lab'].onclick = () => { pause(); openCinemaLab(); };
attachTimeline(panel, () => {
  const blocked = activeDraftReason();
  if (blocked) { sceneManager.setStatus(blocked); return null; }
  if (!sceneId || !revision || !connected || stopped || hostLost) return null;
  pause();
  return {project,scene_id:sceneId,revision,frames,first:editorialFrameAt(Math.round(currentFrame),
    editorialPreview ? null : sceneSpec?.animation?.editorial_reverse)};
}, async (name,args) => structured(await callTool(name,args,30000)), unpackScene, reviewDesk.open);

let continuationSource;
const continuationDialog = panel['continue-dialog'];
function describeContinuation() {
  const remaining = continuationSource.frames - panel['continue-frame'].valueAsNumber + 1;
  const motion = panel['continue-mode'].value === 'motion';
  const picking = panel['continue-selection'].value === 'some';
  panel['continue-objects'].hidden = !picking;
  panel['continue-objects'].required = picking;
  if (panel['continue-mode'].value === 'vehicles') {
    const included = panel['continue-selection'].value === 'all' || (picking &&
      Array.from(panel['continue-objects'].selectedOptions).some(o => sceneSpec.impact_poses?.vehicle_tracks?.[o.value]));
    panel['continue-submit'].disabled = !included;
    panel['continue-note'].textContent = included
      ? 'Após a colisão, carros e peças físicas continuam a 1× com câmera fixa. Leve todos para preservar a cadeia de impactos. Se retirar objetos ou cortar entre passos físicos, a trajetória pode mudar.'
      : 'Inclua um carro com reação física.';
    return;
  }
  if (panel['continue-mode'].value === 'flight') {
    const selection = panel['continue-selection'].value;
    const included = selection === 'all' || (picking && Array.from(panel['continue-objects'].selectedOptions)
      .some(o => o.value === sceneSpec.flight?.object_id));
    panel['continue-submit'].disabled = !included;
    panel['continue-note'].textContent = included
      ? sceneSpec.flight.model === 'flight-2'
        ? 'A corrida, o voo ou a frenagem continuam a 1×. Câmera e demais objetos ficam fixos.'
        : 'Escolha um quadro antes do pouso. O voo segue a 1× com a velocidade física, mesmo em reverso ou câmera lenta. Câmera e demais objetos ficam fixos.'
      : 'Inclua o objeto em voo na seleção.';
    return;
  }
  panel['continue-submit'].disabled = motion && remaining < 2;
  panel['continue-note'].textContent = motion
    ? remaining < 2 ? 'Escolha um quadro anterior para manter o movimento.'
    : 'Serão copiados até ' + Math.min(240, remaining) + ' quadros em keyframes. A reação dos carros ficará desligada para evitar uma segunda colisão simulada.'
    : 'A câmera ativa e os objetos ficarão parados. A cena original será preservada.';
}
panel['continue-scene'].onclick = () => {
  const blocked = activeDraftReason();
  if (blocked) return sceneManager.setStatus(blocked);
  pause();
  continuationSource = {project, sceneId, revision, frames, scope};
  panel['continue-form'].reset();
  panel['continue-mode'].querySelector('[value="vehicles"]').hidden =
    !Object.keys(sceneSpec.impact_poses?.vehicle_tracks ?? {}).length;
  panel['continue-mode'].querySelector('[value="flight"]').hidden =
    !sceneSpec.flight;
  panel['continue-source'].textContent = sceneManager.titleFor(sceneId, sceneSpec?.name) + ' · ' + frames + ' quadros';
  panel['continue-objects'].replaceChildren(...sceneSpec.objects.map(obj => new Option(obj.id, obj.id)));
  panel['continue-frame'].max = frames;
  panel['continue-frame'].value = Math.round(currentFrame);
  panel['continue-timeline'].value = editorialPreview ? 'video' : 'scene';
  describeContinuation();
  continuationDialog.showModal();
};
panel['continue-form'].oninput = describeContinuation;
panel['continue-cancel'].onclick = () => continuationDialog.close();
panel['continue-form'].onsubmit = event => {
  event.preventDefault();
  const source = continuationSource;
  continuationDialog.close();
  if (source.scope !== scope || source.project !== project || source.sceneId !== sceneId ||
      source.revision !== revision || activeDraftReason() || !connected || hostLost || stopped || duplicating)
    return sceneManager.setStatus('A cena mudou. Confira o quadro e reabra a continuação.');
  const title = panel['continue-title'].value.trim();
  void duplicateScene({scene_id:sceneId, base_revision:revision, continuation:{
    ...(panel['continue-selection'].value === 'all' ? {} : {object_ids:panel['continue-selection'].value === 'empty'
      ? [] : Array.from(panel['continue-objects'].selectedOptions, item => item.value)}),
    frame:panel['continue-frame'].valueAsNumber, timeline:panel['continue-timeline'].value,
    mode:panel['continue-mode'].value, ...(title ? {title} : {}),
  }}).catch(error => sceneManager.setStatus(error.message));
};

async function duplicateScene({
  continuation,
  scene_id: sourceSceneId,
  base_revision: sourceRevision,
  result: precomputed,
  timedOut = false,
  copyRequest = copyRequestId(),
  etagBefore: passedEtag,
} = {}) {
  const currentProject = project;
  const req = ++sceneRequest;
  const etagBefore = passedEtag ?? sceneManager.etag;
  duplicating = true;
  pendingDuplicate = null;
  sceneManager.setStatus(continuation ? 'Criando continuação…' : 'Duplicando cena (aguardando aprovação e prévia)…');
  updateControls();
  try {
    if (timedOut) throw new Error('Request timed out');
    const dup = precomputed ?? structured(await callTool(continuation ? 'continue_low_poly_scene' : 'duplicate_low_poly_scene', {
      ...continuation,
      project: currentProject, scene_id: sourceSceneId, base_revision: sourceRevision, copy_request: copyRequest,
    }, 60000));
    if (stopped || project !== currentProject || req !== sceneRequest) return;
    if (dup?.catalog) sceneManager.update({ ...dup.catalog, project: currentProject });
    const newSceneId = dup?.scene_id;
    if (!newSceneId) throw new Error('A duplicação não retornou o identificador da nova cena.');
    duplicating = false;
    if (activeDraftReason()) {
      sceneManager.setStatus('Cópia disponível no seletor. A edição atual foi preservada.');
      return;
    }
    manuallySwitched = true;
    pendingNewScene = false;
    knownSceneIdsBeforeNew = new Set();
    followScene = newSceneId;
    sceneManager.clearNotice();
    resetSceneState({ keepEnvironmentRefs: true });
    updateControls();
    pollFingerprint = undefined;
    const state = structured(await callTool('get_low_poly_director_state', {
      project: currentProject, scene_id: newSceneId, panel_format: true,
    }, 30000));
    if (stopped || project !== currentProject || req !== sceneRequest || followScene !== newSceneId) return;
    await applyState(state);
    if (stopped || project !== currentProject || req !== sceneRequest) return;
    sceneManager.setStatus((continuation ? 'Continuação criada · ' : 'Cena duplicada: ') + sceneManager.titleFor(newSceneId, state?.scene?.name) + '.');
    notifyDirectionContext();
    wakePoll();
  } catch (error) {
    if (stopped || project !== currentProject || req !== sceneRequest) return;
    if (isRpcTimeout(error)) {
      pendingDuplicate = { copyRequest, etagBefore, req, continuation };
      duplicating = false;
      sceneManager.setStatus(continuation ? 'Conferindo se a continuação foi criada…' : 'A duplicação pode estar em andamento no servidor (aguardando aprovação/prévia); monitorando o catálogo…');
      updateControls();
      wakePoll(0);
      return;
    }
    throw error;
  } finally {
    if (req === sceneRequest) {
      duplicating = false;
      updateControls();
    }
  }
}

function structured(result) {
  if (result.structuredContent) return result.structuredContent;
  const block = result.content?.find((item) => item.type === 'text');
  try {
    return block ? JSON.parse(block.text) : undefined;
  } catch {
    return undefined;
  }
}

async function callTool(name, args, timeout = 10000) {
  const result = await app.callServerTool({ name, arguments: args }, { timeout }).catch(error => {
    if (EXPIRED_APPROVAL.test(error?.message ?? String(error))) loseHost(error);
    throw error;
  });
  if (result.isError) {
    const raw = result.content?.find((item) => item.type === 'text')?.text;
    const detail = raw ? raw.replace(/^Error executing tool \S+:\s*/, '') : '';
    if (EXPIRED_APPROVAL.test(detail)) loseHost(detail);
    throw new Error(detail || 'A operação não pôde ser concluída.');
  }
  return result;
}

setUniversalAssetProvider(async name => {
  const result = structured(await callTool('get_low_poly_universal_asset', { name }, 60000));
  if (!result?.data_base64) throw new Error('Personagem universal indisponível: ' + name);
  const binary = atob(result.data_base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
});

setLibraryVehicleProvider(async asset_id => {
  const result = structured(await callTool('get_low_poly_local_vehicle_asset', { asset_id }, 60000));
  if (!result?.data_base64) throw new Error('Veículo local indisponível: ' + asset_id);
  const binary = atob(result.data_base64);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
});

async function unpackScene(state) {
  if (!state?.scene_gzip) return state?.scene;
  const bytes = Uint8Array.from(atob(state.scene_gzip), c => c.charCodeAt(0));
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
}

async function applyState(state, { acceptPropRevision = false } = {}) {
  if (!state || reviewDesk?.active) return;
  if (state.catalog && state.catalog.project === project) {
    sceneManager.update({ ...state.catalog, project });
    if (!state.scene) return;
  }
  if (state.project && state.project !== project) return;
  const isDirectorPayload = Object.hasOwn(state, 'revision')
    || Object.hasOwn(state, 'project_location')
    || Boolean(state.scene || state.scene_gzip);
  if (!isDirectorPayload) {
    if (Array.isArray(state.scenes) || state.scenes_etag !== undefined || state.etag !== undefined) {
      sceneManager.update(state);
      if (state.scene?.scene_id === sceneId && state.scene.title) {
        panel['scene-label'].textContent = state.scene.title;
      }
    }
    return;
  }
  if (state.scene_gzip) {
    const initialScope = scope;
    state = { ...state, scene: await unpackScene(state) };
    if (initialScope !== scope || stopped || reviewDesk?.active) return;
  }
  projectPicker.update(state.project_location);
  sceneManager.update(state);

  if (pendingDuplicate) {
    const tracker = pendingDuplicate;
    const etagUpdated = !tracker.etagBefore || (typeof state.scenes_etag === 'string' && state.scenes_etag !== tracker.etagBefore);
    const createdId = etagUpdated ? state.scenes?.find(item => item.copy_request === tracker.copyRequest)?.scene_id : null;
    if (createdId) {
      pendingDuplicate = null;
      if (activeDraftReason() || panel['assets-dialog'].open) {
        sceneManager.setStatus('Cópia disponível no seletor. A edição atual foi preservada.');
        return;
      }
      sceneManager.clearNotice();
      void switchToScene(createdId).then(() => {
        if (!stopped && sceneId === createdId) {
          sceneManager.setStatus((tracker.continuation ? 'Continuação criada · ' : 'Cena duplicada: ') + sceneManager.titleFor(createdId, sceneSpec?.name) + '.');
        }
      });
      return;
    }
  }

  let adoptedNewScene = false;
  if (pendingNewScene) {
    const newId = sceneManager.findNewSceneId(knownSceneIdsBeforeNew, state);
    if (!newId) {
      if (Array.isArray(state.references)) {
        const envRefs = state.references.filter(ref => !ref.scene_id);
        if (JSON.stringify(references) !== JSON.stringify(envRefs)) {
          references = envRefs;
          showReferences();
        }
      }
      if (Array.isArray(state.pending_appearance)) {
        const freshPending = state.pending_appearance.filter(item => !knownSceneIdsBeforeNew.has(item.scene_id));
        if (freshPending.length) {
          appearanceControls.update({ project: state.project, scene_id: freshPending[0].scene_id, pending_appearance: freshPending });
        }
      }
      updateControls();
      return;
    }
    pendingNewScene = false;
    knownSceneIdsBeforeNew = new Set();
    followScene = newId;
    adoptedNewScene = true;
    sceneManager.setStatus('');
    if (state.scene_id !== newId || !state.scene) {
      void switchToScene(newId);
      return;
    }
  }

  if (followScene && state.scene_id && followScene !== state.scene_id) {
    return;
  }
  if (!followScene && state.scene_id) {
    followScene = state.scene_id;
  }
  if (!state.scene_id && !state.scene && (state.archived_scene_count ?? 0) > 0 && !followScene) {
    if (sceneId) resetSceneState({ keepEnvironmentRefs: true, emptyCaption: 'Todas as cenas estão arquivadas' });
    else panel['stage-caption'].textContent = 'Todas as cenas estão arquivadas';
    sceneManager.setStatus('Todas as cenas estão arquivadas. Use Gerir cenas para restaurar ou clique em Nova cena.');
    if (Array.isArray(state.references)) {
      const envRefs = state.references.filter(ref => !ref.scene_id);
      if (JSON.stringify(references) !== JSON.stringify(envRefs)) {
        references = envRefs;
        showReferences();
      }
    }
    updateControls();
    return;
  }
  if (sceneId && state.scene_id && sceneId !== state.scene_id) {
    resetSceneState({ keepEnvironmentRefs: true });
  }

  const review = state.visual_review;
  panel['quality-review'].hidden = !review;
  if (review) {
    const warning = review.warnings?.[0];
    panel['quality-review'].dataset.needsRefinement = String(review.status !== 'ready');
    panel['quality-review'].textContent = warning
      ? 'Revisão da cena · ' + warning
      : 'Revisão da cena · enquadramento e estrutura conferidos. Compare com as referências visuais.';
  }
  appearanceControls.update(state);
  cameraCards.update(state);
  choreographyControls.update(state);
  depthControls.update(state);
  pathLibrary.update(state);
  if (Array.isArray(state.references)) {
    const nextReferences = state.references;
    if (JSON.stringify(references) !== JSON.stringify(nextReferences)) {
      references = nextReferences;
      showReferences();
    }
  }
  if (state.revision === revision) {
    if (Array.isArray(state.object_speed_editable_ids)) objectSpeedEditableIds = state.object_speed_editable_ids;
    if (Array.isArray(state.prop_editable_ids)) propEditableIds = state.prop_editable_ids;
    if (Array.isArray(state.motion_editable_ids)) motionEditableIds = state.motion_editable_ids;
    if (Array.isArray(state.pose_editable_ids)) poseEditableIds = state.pose_editable_ids;
    if (Object.hasOwn(state, 'world_rules')) worldRules = state.world_rules;
    if (worldRules) vehicleResponseAvailable = false;
    else if (typeof state.vehicle_response_available === 'boolean') vehicleResponseAvailable = state.vehicle_response_available;
    propEditor.refresh();
    vehicleResponse.refresh();
    worldProfile.refresh();
    objectSpeed.refresh();
  }
  if (!state.scene || !state.revision || state.revision === (failedRevision ?? revision) || state.revision === loadingRevision) return;
  if (propEditor.active && !acceptPropRevision) return;
  const request = ++renderRequest;
  loadingRevision = state.revision;
  try {
    if (state.scene.physics_drop) {
      const poses = structured(await callTool('get_low_poly_drop_poses', {
        project: state.project, scene_id: state.scene_id, revision: state.revision,
      }, 30000));
      if (poses?.object !== state.scene.physics_drop) throw new Error('As poses da caixa não estão disponíveis.');
      state = { ...state, scene: { ...state.scene, physics_poses: poses } };
    }
    await preloadRiders(state.scene);
    if (reviewDesk?.active) return;
    if (stopped || request !== renderRequest || (followScene && state.scene_id !== followScene) || propEditor.active && !acceptPropRevision) return;
    showScene(state);
    failedRevision = undefined;
    message(panel['scene-error']);
    if (adoptedNewScene) notifyDirectionContext();
  } catch (error) {
    if (stopped || request !== renderRequest) return;
    failedRevision = state.revision;
    message(panel['scene-error'], 'Não foi possível visualizar esta revisão. ' + error.message, true);
  } finally {
    if (request === renderRequest) loadingRevision = undefined;
  }
}

function choosingProject() {
  return !panel['project-start'].hidden || !panel['project-form'].hidden;
}

function pollPaused() {
  return reviewDesk?.active || stopped || hostLost || !connected || !project || choosingProject() || document.visibilityState === 'hidden';
}

function schedulePoll(delay = pollDelay) {
  clearTimeout(pollTimer);
  pollTimer = undefined;
  if (pollPaused()) return;
  pollTimer = setTimeout(poll, onscreen ? delay : Math.max(delay, POLL_OFFSCREEN));
}

// Back to the fast cadence; an in-flight poll schedules the next one itself.
function wakePoll(delay = POLL_FAST) {
  pollDelay = POLL_FAST;
  if (!polling) schedulePoll(delay);
}

function loseHost(error) {
  const reason = error?.message ?? String(error);
  const expired = EXPIRED_APPROVAL.test(reason);
  if (!expired && !LOST_HOST_STATE.test(reason)) return false;
  hostLost = true;
  clearTimeout(pollTimer);
  pollTimer = undefined;
  status(expired ? 'Aprovação expirada · reabra o monitor' : 'Painel desatualizado · reabra o monitor');
  return true;
}

async function poll() {
  pollTimer = undefined;
  if (polling || pollPaused()) return;
  polling = true;
  const currentScope = scope;
  const seenRevision = failedRevision ?? revision;
  const args = { project, panel_format: true };
  if (followScene) args.scene_id = followScene;
  if (seenRevision) args.after_revision = seenRevision;
  try {
    const state = structured(await callTool('get_low_poly_director_state', args));
    if (scope === currentScope && !stopped && !hostLost && !choosingProject()) {
      const fingerprint = JSON.stringify(state);
      pollDelay = fingerprint === pollFingerprint ? Math.min(Math.round(pollDelay * 1.6), POLL_IDLE) : POLL_FAST;
      pollFingerprint = fingerprint;
      if ((failedRevision ?? revision) === seenRevision) await applyState(state);
      // A context rejection can arrive while the state is applied; it outranks this poll's success.
      if (!hostLost) status('Ao vivo', true);
    }
  } catch (error) {
    if (scope === currentScope && !stopped && !hostLost && !loseHost(error)) {
      pollDelay = Math.min(Math.max(pollDelay * 2, 2 * POLL_FAST), POLL_ERROR);
      status('Reconectando');
    }
  } finally {
    polling = false;
  }
  schedulePoll();
}

function showReferences() {
  panel['reference-count'].hidden = panel['reference-list'].hidden = references.length === 0;
  panel['reference-count'].textContent = references.length;
  panel['reference-list'].replaceChildren(...references.map((reference) => {
    const row = document.createElement('li');
    const uri = thumbnails.get(reference.id);
    const label = document.createElement('button');
    label.type = 'button';
    label.textContent = (reference.kind === 'trajectory' ? 'Trajetória' : 'Ambiente') + ' · ' + reference.name;
    if (reference.notes) row.title = reference.notes;
    label.disabled = Boolean(uri);
    if (uri) {
      const preview = document.createElement('img');
      preview.alt = '';
      preview.src = uri;
      preview.loading = 'lazy';
      row.append(preview);
    } else {
      label.title = 'Ver miniatura';
      label.addEventListener('click', () => loadThumbnail(reference.id, label));
    }
    row.append(label);
    return row;
  }));
}

async function loadThumbnail(id, button) {
  const currentScope = scope;
  button.disabled = true;
  try {
    const result = await callTool('get_low_poly_reference', { project, reference_id: id });
    const image = result.content?.find((item) => item.type === 'image' && mimeTypes.has(item.mimeType));
    if (!image) throw new Error('A miniatura está indisponível.');
    if (scope === currentScope && !stopped) {
      thumbnails.set(id, 'data:' + image.mimeType + ';base64,' + image.data);
      showReferences();
    }
  } catch (error) {
    if (scope === currentScope && !stopped) message(panel['upload-status'], error.message, true);
    button.disabled = false;
  }
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(new Error('Não foi possível ler ' + file.name + '.'));
    reader.readAsDataURL(file);
  });
}

function fileMime(file) {
  if (file.type) return file.type;
  const extension = file.name.split('.').pop().toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[extension];
}

async function attachFiles(files) {
  if (panel.dropzone.disabled || !files.length) return;
  const currentScope = scope;
  const uploadProject = project;
  const kind = panel['reference-kind'].value;
  const notes = kind === 'trajectory' ? panel['reference-notes'].value.trim() : '';
  const referenceScene = kind === 'trajectory' ? sceneId : undefined;
  const uploaded = [];
  const errors = [];
  readingFiles = true;
  updateControls();
  message(panel['upload-status'], 'Anexando…');
  try {
    for (const file of files) {
      if (scope !== currentScope || stopped) break;
      const mime = fileMime(file);
      try {
        if (!mimeTypes.has(mime) || !file.size || file.size > maxBytes) {
          throw new Error('Escolha PNG, JPEG ou WebP de até 5 MB.');
        }
        const data = await readImage(file);
        if (scope !== currentScope || stopped) break;
        const result = await callTool('attach_low_poly_reference', {
          project: uploadProject, name: file.name, mime_type: mime, data_base64: data, kind, notes, scene_id: referenceScene,
        }, 30000);
        const reference = structured(result);
        if (!reference?.id) throw new Error('A referência não foi confirmada.');
        uploaded.push(reference);
        contextReferences.set(uploadProject + '/' + reference.id, {
          project: uploadProject, id: reference.id, name: reference.name, kind, notes, scene_id: referenceScene,
        });
        if (scope === currentScope && !stopped) {
          thumbnails.set(reference.id, 'data:' + mime + ';base64,' + data);
          references = [...references.filter((entry) => entry.id !== reference.id), reference];
          showReferences();
        }
      } catch (error) {
        errors.push(file.name + ' — ' + error.message);
      }
    }
    if (uploaded.length && !stopped) {
      if (scope === currentScope) notifyDirectionContext();
    }
    if (scope === currentScope && !stopped) {
      message(panel['upload-status'], [
        uploaded.length === 1 ? '1 referência anexada.' : uploaded.length ? uploaded.length + ' referências anexadas.' : '',
        ...errors,
      ].filter(Boolean).join(' '), errors.length > 0);
    }
  } finally {
    readingFiles = false;
    updateControls();
  }
}

function notifyDirectionContext(trajectory) {
  if (hostLost || stopped) return;
  const projectRefs = [...contextReferences.values()].filter(
    ref => ref.project === project && (!ref.scene_id || (!pendingNewScene && ref.scene_id === sceneId)),
  );
  if (pendingNewScene) {
    app.updateModelContext({
      content: [{
        type: 'text',
        text: `A pessoa pediu uma NOVA CENA em palco vazio no projeto "${project}". Use compose_low_poly_scene ou create_low_poly_scene para criar uma cena separada; não revise nem sobrescreva nenhuma cena anterior. Leia referências de ambiente do projeto com get_low_poly_reference.`,
      }],
      structuredContent: {
        project,
        project_folder: projectPicker.folder,
        new_scene_requested: true,
        scene_id: undefined,
        revision: undefined,
        pinned_scene_id: undefined,
        scenes_version: sceneManager.version,
        appearance: undefined,
        trajectory: undefined,
        camera_cards: [],
        references: projectRefs,
      },
    }, { timeout: 4000 }).catch(loseHost);
    return;
  }
  app.updateModelContext({
    content: [{
      type: 'text',
      text: `Direção do painel${sceneId ? ` (cena ${sceneId})` : ''}. Leia referências com get_low_poly_reference, aparências Clay/Color com get_low_poly_appearance, câmeras e percursos com get_low_poly_trajectory e cards de movimento de câmera com get_camera_cards.`,
    }],
    structuredContent: {
      project,
      project_folder: projectPicker.folder,
      new_scene_requested: false,
      pinned_scene_id: followScene,
      appearance: appearanceControls.summary,
      scene_id: sceneId,
      revision,
      trajectory,
      camera_cards: cameraCards.deck.cards.map(({ id, text, start, end, enabled }) => ({ id, text, start, end, enabled })),
      references: projectRefs,
    },
  }, { timeout: 4000 }).catch(loseHost);
}

function togglePlay() {
  if (playback === undefined) {
    if (dropEditor.canPlay && propEditor.canPlay) play();
  } else {
    pause();
    updateControls();
    if (propEditor.enabled) draw(currentFrame);
  }
}

function toggleReverse() {
  if (panel['play-reverse'].disabled) return;
  const wasPlaying = playback !== undefined;
  reversePlayback = !reversePlayback;
  if (wasPlaying) {
    pause();
    play();
  } else {
    updateControls();
  }
}

function seekFrame(frame) {
  if (!viewer) return;
  pause();
  draw(frame, true);
}

function expandMonitor(expanded) {
  document.body.classList.toggle('monitor-expanded', expanded);
  for (const outside of document.querySelectorAll('.masthead,.scene-heading,.sidebar,#project-form,.camera-cards')) {
    outside.inert = expanded || (outside === panel['cards-panel'] && (editorialPreview || editorialBusy));
  }
  const button = panel['display-mode'];
  button.setAttribute('aria-pressed', String(expanded));
  button.title = expanded ? 'Restaurar monitor (Esc)' : 'Ampliar monitor';
  button.setAttribute('aria-label', expanded ? 'Restaurar monitor' : 'Ampliar monitor');
  button.focus({ preventScroll: true });
}

panel['display-mode'].addEventListener('click', () => expandMonitor(!document.body.classList.contains('monitor-expanded')));
panel['guide-toggle'].addEventListener('click', () => {
  const guides = String(panel.stage.dataset.guides !== 'true');
  panel.stage.dataset.guides = guides;
  panel['guide-toggle'].setAttribute('aria-pressed', guides);
});
panel['step-back'].addEventListener('click', () => seekFrame(Math.ceil(currentFrame) - 1));
panel['step-next'].addEventListener('click', () => seekFrame(Math.floor(currentFrame) + 1));
panel.preview.addEventListener('keydown', (event) => {
  if (pathEditor.active) return;
  if (event.key === 'Escape' && document.body.classList.contains('monitor-expanded')) {
    event.preventDefault();
    expandMonitor(false);
    return;
  }
  if (!viewer || event.target !== panel.preview || event.metaKey || event.ctrlKey || event.altKey) return;
  const destinations = { ArrowLeft: Math.ceil(currentFrame) - 1, ArrowRight: Math.floor(currentFrame) + 1, Home: 1, End: frames };
  if (Object.hasOwn(destinations, event.key)) seekFrame(destinations[event.key]);
  else if (event.key === ' ') togglePlay();
  else return;
  event.preventDefault();
});
panel.play.addEventListener('click', togglePlay);
panel['play-reverse'].addEventListener('click', toggleReverse);
panel['editorial-mark-start'].addEventListener('click', () => {
  panel['editorial-start'].value = Math.min(frames - 1, Math.floor(currentFrame));
});
panel['editorial-mark-end'].addEventListener('click', () => {
  panel['editorial-end'].value = Math.max(2, Math.floor(currentFrame));
});
panel['editorial-preview'].addEventListener('click', () => {
  pause();
  editorialPreview = !editorialPreview;
  draw(currentFrame, true);
});
panel['editorial-save'].addEventListener('click', () => {
  const start_frame = panel['editorial-start'].valueAsNumber;
  const end_frame = panel['editorial-end'].valueAsNumber;
  if (!Number.isInteger(start_frame) || !Number.isInteger(end_frame) || start_frame < 1 || start_frame >= end_frame || end_frame > frames) {
    message(panel['editorial-status'], 'Marque pelo menos dois quadros dentro do take.', true);
    return;
  }
  void saveEditorialReverse({ start_frame, end_frame });
});
panel['editorial-clear'].addEventListener('click', () => void saveEditorialReverse(null));
panel['export-mp4'].addEventListener('click', () => void exportMp4());
panel['download-mp4'].addEventListener('click', () => void downloadMp4());
panel['download-prompt'].addEventListener('click', () => void downloadPrompt());
panel.scrubber.addEventListener('input', () => {
  seekFrame(panel.scrubber.valueAsNumber);
});
panel.dropzone.addEventListener('click', () => panel['reference-input'].click());
panel['reference-kind'].addEventListener('change', () => {
  const trajectory = panel['reference-kind'].value === 'trajectory';
  panel['trajectory-notes'].hidden = !trajectory;
  panel.dropzone.querySelector('strong').textContent = trajectory ? 'Adicionar referência Trajetória' : 'Adicionar imagem';
});
panel['reference-input'].addEventListener('change', () => {
  const files = [...panel['reference-input'].files];
  panel['reference-input'].value = '';
  void attachFiles(files);
});
panel.dropzone.addEventListener('dragover', (event) => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = panel.dropzone.disabled ? 'none' : 'copy';
  if (!panel.dropzone.disabled) panel.dropzone.dataset.dragging = 'true';
});
panel.dropzone.addEventListener('dragleave', (event) => {
  if (!panel.dropzone.contains(event.relatedTarget)) panel.dropzone.dataset.dragging = 'false';
});
panel.dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  panel.dropzone.dataset.dragging = 'false';
  void attachFiles([...event.dataTransfer.files]);
});

// A take is a separate still viewer. Never pass its payload to applyState,
// setProject, the transport clock or the live scene.
let takeSequence = 0, takeTimer, takeExpiry;
function clearTake() {
  takeSequence++;
  clearTimeout(takeTimer);
  clearTimeout(takeExpiry);
  panel['take-image'].hidden = panel['take-stop'].hidden = panel['take-frames'].hidden = true;
  panel['take-image'].removeAttribute('src');
  panel['take-frames'].onchange = null;
  panel['take-frames'].replaceChildren();
  panel['take-job'].value = '';
  panel['take-status'].textContent = 'Cole o identificador do ensaio neste projeto.';
}
async function showTake(jobId, cancel = false) {
  clearTake();
  panel['take-preview'].open = true;
  const seq = takeSequence, args = { project, job_id: jobId };
  const active = () => !stopped && seq === takeSequence && project === args.project;
  const note = panel['take-status'], select = panel['take-frames'], image = panel['take-image'];
  const unavailable = () => {
    if (!active()) return;
    clearTake();
    note.textContent = 'Ensaio indisponível ou expirado. Mantenha a proposta no chat deste projeto.';
  };
  if (!/^[0-9a-f]{32}$/.test(jobId)) return unavailable();
  panel['take-job'].value = jobId;
  note.textContent = 'Consultando ensaio…';
  try {
    const caps = structured(await callTool('get_low_poly_capabilities', {}))?.cinema;
    if (!active()) return;
    if (!caps?.panel) return unavailable();
    const refresh = async () => {
      const report = structured(await callTool(cancel ? 'cancel_low_poly_take_job' : 'get_low_poly_take_job', args));
      cancel = false;
      if (!active()) return;
      if (!report?.temporary_take || report.project !== project || report.job_id !== jobId) return unavailable();
      const remaining = Date.parse(report.expires_at) - Date.now();
      if (!(remaining > 0)) return unavailable();
      clearTimeout(takeExpiry);
      takeExpiry = setTimeout(unavailable, remaining);
      if (['running','queued'].includes(report.status)) {
        note.textContent = 'Ensaio em andamento · ' + report.progress.percent + '%';
        panel['take-stop'].hidden = false;
        takeTimer = setTimeout(() => refresh().catch(unavailable), 1200);
        return;
      }
      panel['take-stop'].hidden = true;
      if (report.status !== 'succeeded') {
        note.textContent = report.status === 'interrupted' ? 'Ensaio interrompido.' : 'A captura falhou.';
        return;
      }
      const labels = {passed:'passou',failed:'falhou',inconclusive:'inconclusiva',not_run:'não executada'};
      const roles = {displayed:'exibida', declared:'declarada', alternative:'alternativa', source_layer:'camada de origem'};
      const transitions = {black:'preto',white:'branco',dissolve:'dissolução'};
      const {technical, by_role, preferred_by_role, mixed_outputs} = report.result;
      const summary = ['Visibilidade na seleção'];
      for (const [kind, readings] of [['Obrigatória', by_role], ['Preferencial (não bloqueia)', preferred_by_role]]) {
        for (const role of ['displayed','declared','alternative']) {
          const visibility = readings === by_role ? 'required' : 'preferred';
          if (report.result.windows.some(w => w.role === role && w.rule.visibility === visibility))
            summary.push(kind + ' · ' + roles[role] + ' ' + labels[readings[role]]);
        }
      }
      if (mixed_outputs.length) summary.push('Transição sem composição · saída inconclusiva');
      if (summary.length === 1) summary.push(labels[technical]);
      summary.push('Parecer artístico pendente');
      note.textContent = summary.join(' · ');
      const rank = c => Math.min(...c.occurrences.flatMap(o => o.roles.map(role =>
        ['displayed','source_layer','declared','alternative'].indexOf(role))));
      const captures = [...report.result.captures].sort((a,b) => rank(a)-rank(b));
      if (!captures.length) return;
      for (const c of captures) {
        const positions = c.occurrences.map(o => [
          o.output_frame ? 'saída Q'+o.output_frame : 'fora da montagem', o.clip && 'trecho '+o.clip,
          o.roles.map(r => roles[r]).join('/'), o.transition && transitions[o.transition],
          o.layer && (o.layer === 'incoming' ? 'entrada' : 'saída da camada'),
        ].filter(Boolean).join(' '));
        const label = [c.scene_id, c.revision, ...positions, 'origem Q'+c.frame, c.camera, c.mode, c.width+'×'+c.height,
          c.format === 'crop' ? 'recorte' : '', ...c.rows.map(r => [r.event, r.anchor,
            r.visibility === 'preferred' ? 'preferencial' : 'obrigatória', labels[r.status]].join(' '))].filter(Boolean).join(' · ');
        select.add(new Option(label, c.artifact_id));
      }
      select.hidden = false;
      let request = 0;
      const showImage = async () => {
        const artifact_id = select.value, turn = ++request;
        image.hidden = true;
        image.removeAttribute('src');
        const expected = captures.find(c => c.artifact_id === artifact_id);
        const result = await callTool('get_low_poly_take_job', {...args,artifact_id});
        if (!active() || request !== turn) return;
        const data = structured(result);
        const png = result.content?.find(item => item.type === 'image' && item.mimeType === 'image/png');
        if (data?.project !== project || data.job_id !== jobId || data.target_hash !== report.target_hash ||
            data.result?.captures?.[0]?.artifact_id !== artifact_id || !png) return unavailable();
        const bytes = Uint8Array.from(atob(png.data), char => char.charCodeAt(0));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        if (!active() || request !== turn) return;
        const hash = Array.from(digest, byte => byte.toString(16).padStart(2,'0')).join('');
        if (hash !== expected.sha256 || hash !== data.result.captures[0].sha256) return unavailable();
        image.src = 'data:image/png;base64,' + png.data;
        image.hidden = false;
      };
      select.onchange = () => showImage().catch(unavailable);
      await showImage();
    };
    await refresh();
  } catch { unavailable(); }
}
panel['take-open'].onclick = () => showTake(panel['take-job'].value.trim());
panel['take-stop'].onclick = () => showTake(panel['take-job'].value.trim(), true);
panel['take-job'].oninput = () => {
  const value = panel['take-job'].value;
  clearTake();
  panel['take-job'].value = value;
};

app.ontoolinput = ({ arguments: args }) => {
  if (args?.job_id || args?.plan_hash || args?.target?.kind) return;
  if (manuallySwitched || !args || args.new_project && !args.parent_folder) return;
  setProject(typeof args.project === 'string' ? args.project : 'default', args.scene_id ?? undefined);
};
app.ontoolresult = (result) => {
  if (reviewDesk.active) return;
  const state = structured(result);
  if (state?.temporary_take) {
    if (state.project === project && state.job_id) void showTake(state.job_id);
    return;
  }
  if (state?.project_setup) {
    if (!project) setProject('default', undefined);
    void projectPicker.showProjects(true);
    return;
  }
  if (!manuallySwitched && state?.project) {
    const pinned = Object.hasOwn(state, 'follow_scene_id') ? (state.follow_scene_id ?? followScene) : followScene;
    setProject(state.project, pinned);
  }
  void applyState(state);
  wakePoll();
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') wakePoll(0);
  else schedulePoll();
});
// Activity inside the panel proves it is on screen, whatever the visibility observer last reported.
for (const type of ['pointerdown', 'keydown']) {
  document.addEventListener(type, () => { onscreen = true; wakePoll(); }, { capture: true, passive: true });
}
// An older monitor scrolled out of the conversation keeps a slow heartbeat instead of a fast one.
const presence = 'IntersectionObserver' in window ? new IntersectionObserver(([entry]) => {
  const returning = entry.isIntersecting && !onscreen;
  onscreen = entry.isIntersecting;
  if (returning) wakePoll(0);
}) : undefined;
presence?.observe(document.documentElement);
app.onteardown = () => {
  stopped = true;
  clearTake();
  clearTimeout(pollTimer);
  presence?.disconnect();
  pathEditor.dispose();
  panel['review-dialog'].close();
  document.getElementById('cinema-dialog')?.close();
  panel['timeline-dialog'].close();
  projectPicker.dispose();
  sceneManager.dispose();
  projectAssets.close();
  appearanceControls.dispose();
  choreographyControls.dispose();
  depthControls.dispose();
  releaseView();
  sizeObserver.disconnect();
  releaseArtwork();
  return {};
};

if (window.parent === window) {
  status('Abra pelo chat');
} else {
  app.connect().then(() => {
    connected = true;
    if (choosingProject() && !hostLost) status('Escolha o projeto', true);
    if (!project) setProject('default', undefined);
    updateControls();
    wakePoll(0);
  }).catch(() => status('Sem conexão'));
}
