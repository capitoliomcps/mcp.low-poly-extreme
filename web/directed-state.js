// One root per actor, optional performance windows in the shared source clock.
// Scene JSON and rigs belong to one build. No world state is shared across builds.
import { compileSegments, segmentAt } from './directed-segments.js';
import { sourceFrameAt } from './motion-offsets.js';
import { editorialFrameAt, roundSourceFrame } from './transport-clock.js';
import { sampleGroundPath } from './ground-path.js';
import { sampleChannels } from './choreography.js';
import { walkingPhase } from './walking.js';
import { planWalk } from './ual-transition.js';

const pathKey = id => id === 'camera' ? 'object:camera' : id;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keysOnly = (item, names) => item && Object.keys(item).every(key => names.includes(key));
const populated = value => value && Object.keys(value).length > 0;

function travels(spec, obj) {
  return Object.hasOwn(spec.ground_paths ?? {}, pathKey(obj.id))
    || obj.keyframes?.some(k => k.location?.slice(0, 2).some((x, i) => x !== (obj.location?.[i] ?? 0)));
}

// Mirror scene_spec.vehicle_pair without loading the Node simulator. Resumed
// vehicles and solids with pose events are already excluded independently.
function activeCarPair(spec) {
  if ((spec.preset ?? 'studio') !== 'studio' || spec.choreography || spec.physics_drop || spec.physics_carry) return false;
  const profile = spec.world_profile ?? 'studio';
  const response = spec.world_rule_overrides?.vehicle_impact_response
    ?? (profile === 'studio' ? spec.vehicle_impact_response : profile === 'realistic');
  return response === true && spec.objects.filter(obj => obj.kind === 'car' && travels(spec, obj)).length >= 2;
}

export function worldFrame(spec, authored) {
  const { fps, speed_windows } = spec.animation;
  return roundSourceFrame(sourceFrameAt(authored, fps, speed_windows));
}

// Camera and props have been sampled on the new timeline. The directed rigs
// still use the full original trajectory, including the steps outside the cut.
export function cutFrame(cut, frame) {
  return cut.mode === 'pose' ? cut.frame : cut.frame + (frame - 1);
}

function cutAuthored(cut, frame) {
  const original = cutFrame(cut, frame);
  return cut.timeline === 'scene' ? original : editorialFrameAt(original, cut.animation.editorial_reverse);
}

export function performanceFrame(cut, frame) {
  return worldFrame(cut, cutAuthored(cut, frame));
}

function localClock(spec, sourceFrame, id) {
  const { fps } = spec.animation;
  const windows = spec.object_speed_windows;
  const localFrame = windows && Object.hasOwn(windows, id)
    ? roundSourceFrame(sourceFrameAt(sourceFrame, fps, windows[id])) : sourceFrame;
  return { localFrame, seconds: (localFrame - 1) / fps };
}

// draw() already receives authored frames from entry.js and timeline-preview.js.
export function directedClock(spec, frame, actor) {
  const { frames, editorial_reverse: edit } = spec.animation;
  if (!Number.isFinite(frame) || frame < 1 || frame > frames) throw Error('Quadro de tela inválido.');
  if (edit && spec.choreography) throw Error(`Reverso protegido ${actor} [Q${edit.start_frame}, Q${edit.end_frame + 1}).`);
  const cut = spec.direction?.continuation;
  const authoredFrame = cut ? cutAuthored(cut, frame) : editorialFrameAt(frame, edit);
  const sourceFrame = worldFrame(cut ?? spec, authoredFrame);
  return { authoredFrame, sourceFrame, ...localClock(spec, sourceFrame, actor) };
}

function validateWindows(windows, limit, id, fps) {
  let last = 0;
  if (!Array.isArray(windows) || windows.length > (id ? 12 : 60) || (id && !windows.length)) {
    throw Error(`Janelas inválidas ${id ?? 'globais'}.`);
  }
  for (const { start, end, rate } of windows) {
    if (![start, end, rate].every(Number.isFinite) || start < last || end <= start || rate < 0 || rate > 4
        || end > limit + (id ? 1e-9 : 0) || (id && end - start < 1 / fps - 1e-9)) {
      throw Error(`Velocidade inválida ${id ?? 'global'} [${start}, ${end}) s.`);
    }
    last = end;
  }
}

// Check authored cues before looking at the compiled tracks: a freeze may have
// collapsed two distinct instructions into a single key in a supplied document.
function cueChannels(spec) {
  const channels = new Map();
  for (const event of spec.choreography?.plan?.events ?? []) {
    for (const cue of event.cues ?? []) {
      const frame = worldFrame(spec, 1 + cue.at * spec.animation.fps);
      for (const [name, value] of Object.entries(cue)) {
        if (value == null || name === 'target' || name === 'at') continue;
        const key = cue.target + '.' + name;
        if (!channels.has(key)) channels.set(key, new Map());
        const values = channels.get(key), previous = values.get(frame);
        if (previous && !same(previous.value, value)) {
          const interval = [previous.at, cue.at].sort((a, b) => a - b);
          throw Error(`Cues conflitantes ${previous.id}, ${event.id} em ${key} [${interval.join(', ')}] s, fonte Q${frame}.`);
        }
        values.set(frame, { value, id: event.id, at: cue.at });
      }
    }
  }
  return channels;
}

function actorTrack(spec, entry, walk, channels, span) {
  const id = entry.id, target = 'object:' + id;
  const events = spec.choreography?.plan?.events ?? [];
  const event = events.find(e => e.id === walk.event);
  const tracks = (spec.choreography?.tracks ?? []).filter(t => t.target === target);
  if (walk.event != null && !event?.participants.includes(target)) throw Error(`Evento inválido ${walk.event} para ${id} ${span}.`);
  if (tracks.length > 1) throw Error(`Escrita dupla ${id} ${span}.`);
  const track = tracks[0];
  const keys = track?.keys ?? [];
  const location = entry.location ?? [0, 0, 0];
  const marks = channels.get(target + '.location');
  const trajectory = Object.hasOwn(spec.ground_paths ?? {}, pathKey(id))
    || entry.keyframes?.some(k => k.location && !same(k.location, location));
  if ((marks || keys.some(k => k.location)) && (trajectory || walk.root !== 'choreography')) {
    throw Error(`Raiz dupla ${id} ${events.map(e => e.id).join(', ')} ${span}.`);
  }
  if (walk.root === 'choreography' && !event?.cues?.some(c => c.target === target && c.location)) {
    throw Error(`Raiz sem marca ${id} ${walk.event} ${span}.`);
  }
  for (const name of ['location', 'rotation_z', 'pitch', 'roll']) {
    const base = name === 'location' ? location : entry[name] ?? 0;
    const expected = new Map(channels.get(target + '.' + name));
    if (expected.size && !expected.has(1)) expected.set(1, { value: base });
    const actual = keys.filter(k => k[name] != null);
    if (name !== 'location' && actual.length && entry.keyframes?.some(k => k[name] != null && k[name] !== base)) {
      throw Error(`Escrita dupla ${id}.${name} ${span}.`);
    }
    if (expected.size !== actual.length || actual.some((k, i) =>
      (i && k.frame <= actual[i - 1].frame) || !same(k[name], expected.get(k.frame)?.value))) {
      throw Error(`Trilha desatualizada ${id}.${name} ${span}.`);
    }
  }
  return track;
}

function validateClock(animation) {
  const { fps, frames, editorial_reverse: edit } = animation ?? {};
  if (!Number.isInteger(fps) || fps < 1 || fps > 60 || !Number.isInteger(frames) || frames < 1 || frames > 1800) {
    throw Error('Relógio inválido.');
  }
  if (edit && !(Number.isInteger(edit.start_frame) && Number.isInteger(edit.end_frame)
      && edit.start_frame >= 1 && edit.start_frame < edit.end_frame && edit.end_frame <= frames)) throw Error('Reverso inválido.');
  validateWindows(animation.speed_windows ?? [], frames / fps);
}

export function validateDirection(spec) {
  const { direction, animation, choreography, object_speed_windows: local = {} } = spec;
  const { fps, frames, editorial_reverse: edit } = animation ?? {};
  const span = `[Q1, Q${frames + 1})`;
  if (!keysOnly(direction, ['version', 'performances', 'pairs', 'continuation', 'coverage', 'bindings']) || direction.version !== 'direction/1'
      || !Array.isArray(direction.performances) || !direction.performances.length || direction.performances.length > 250
      || (direction.pairs !== undefined && !Array.isArray(direction.pairs)) || direction.pairs?.length > 125) throw Error('direction/1 inválida.');
  for (const [name, limit] of [['coverage', 160], ['bindings', 125]]) {
    const list = direction[name];
    if (list !== undefined && (!Array.isArray(list) || !list.length || list.length > limit)) throw Error('direction/1 inválida.');
  }
  validateClock(animation);
  const cut = direction.continuation;
  if (cut != null) {
    if (!keysOnly(cut, ['animation', 'timeline', 'frame', 'frames', 'mode'])
        || !keysOnly(cut.animation, ['fps', 'frames', 'editorial_reverse', 'speed_windows', 'camera_orbit'])
        || !['video', 'scene'].includes(cut.timeline) || !['pose', 'motion'].includes(cut.mode)
        || !Number.isInteger(cut.frame) || cut.frame < 1 || cut.frames !== frames || cut.animation.fps !== fps
        || frames > cut.animation.frames || cutFrame(cut, frames) > cut.animation.frames
        || (cut.mode === 'motion' && (frames < 2 || frames > 240)) || choreography || edit || animation.speed_windows?.length) {
      throw Error(`Continuação dirigida incompatível com o relógio ou a coreografia ${span}.`);
    }
    validateClock(cut.animation);
    const { camera_orbit: orbit = 0 } = cut.animation;
    if (!Number.isFinite(orbit) || Math.abs(orbit) > 3600) throw Error('Órbita da câmera inválida na origem do recorte.');
    const { editorial_reverse: reverse, speed_windows: windows = [] } = cut.animation;
    if ((reverse != null && !keysOnly(reverse, ['start_frame', 'end_frame']))
        || windows.some(w => !keysOnly(w, ['start', 'end', 'rate']))) {
      throw Error('Continuação dirigida com dados de origem inválidos.');
    }
  }
  if (new Set(spec.objects.map(o => o.id)).size !== spec.objects.length) throw Error('Objeto duplicado.');
  const actors = new Map(spec.objects.filter(o => o.kind === 'actor').map(o => [o.id, o]));
  if (edit && choreography) {
    const ids = (choreography.plan?.events ?? []).map(e => e.id);
    throw Error(`Reverso protegido ${ids} ${[...actors.keys()]} [Q${edit.start_frame}, Q${edit.end_frame + 1}).`);
  }
  const links = [...(direction.pairs ?? [])];
  for (const contact of [spec.body_interaction, spec.soft_contact]) {
    if (contact?.actors?.length === 2) links.push(contact.actors);
  }
  for (const pair of links) {
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0] === pair[1] || !pair.every(id => actors.has(id))) {
      throw Error(`Dupla inválida ${pair} ${span}.`);
    }
    if (pair.some(id => Object.hasOwn(local, id))) throw Error(`Relógio comum obrigatório na dupla ${pair} ${span}.`);
  }
  if (activeCarPair(spec)) throw Error(`direction/1 não admite impactos simulados ${span}.`);
  if (spec.physics_drop || spec.physics_carry || spec.flight || spec.fall || spec.body_interaction || spec.soft_contact
      || spec.architecture || spec.impact_poses || [spec.route_redirects, spec.motion_offsets, spec.pose_events,
        spec.vehicle_resume, spec.prop_resume, spec.crowds].some(populated)) throw Error(`direction/1 só admite marcha isolada ${span}.`);
  if (choreography && (choreography.version !== 'choreography/1' || !choreography.plan)) throw Error('Coreografia inválida.');
  if (Object.keys(local).length > 16) throw Error('Excesso de relógios individuais.');
  for (const [id, windows] of Object.entries(local)) {
    const obj = actors.get(id);
    if (!obj || choreography || spec.world_profile === 'realistic' || !travels(spec, obj)) {
      throw Error(`Relógio individual indisponível ${id} ${span}.`);
    }
    validateWindows(windows, (worldFrame(cut ?? spec, cut?.animation.frames ?? frames) - 1) / fps, id, fps);
  }
  const walks = new Map(), channels = cueChannels(spec);
  const models = ['universal_pro', 'universal_female', 'universal_male', 'male', 'female'];
  for (const walk of direction.performances) {
    if (walk && Object.hasOwn(walk, 'clip')) {
      if (!walk.event || !walk.interval) throw Error('Atuação inválida em direction/1.');
      continue;
    }
    if (!keysOnly(walk, ['actor', 'event', 'root']) || !['choreography', 'trajectory'].includes(walk.root)) {
      throw Error('Atuação inválida em direction/1.');
    }
    const id = walk.actor, obj = actors.get(id);
    if (walks.has(id)) throw Error(`Raiz dupla ${id} ${span}.`);
    if (!obj || (obj.actor?.pose ?? 'standing') !== 'standing' || obj.actor?.motion || obj.captured_walk
        || obj.project_asset || !models.includes(obj.actor?.model ?? 'universal_pro')
        || (obj.scale && (obj.scale.length !== 3 || !obj.scale.every(s => Number.isFinite(s) && s > 0 && s === obj.scale[0])))
        || !['walk', 'run'].includes(obj.actor?.gait ?? 'walk')) {
      throw Error(`Marcha UAL indisponível para ${id} ${span}.`);
    }
    walks.set(id, { root: walk.root, track: actorTrack(spec, obj, walk, channels, span) });
  }
  for (const id of actors.keys()) if (!walks.has(id)) throw Error(`Atuação ausente ${id} ${span}.`);
  compileSegments(spec, walks, q => worldFrame(spec, q));
  return walks;
}

// Smooth keys interpolate each coordinate separately. Measure that curve, not
// the interpolation of the distances at the keys. Linear and Bézier ground
// routes use the editor's own arc tables.
function keyPath(track, smooth, sample) {
  const keyframes = [{ frame: 1, position: track[0].location }];
  for (let i = 1; i < track.length; i++) {
    const start = track[i - 1].frame, end = track[i].frame;
    // Equal endpoints have zero tangents on both axes. Subdividing a hold
    // away from the origin could turn roundoff into spurious tiny steps.
    const moves = track[i].location.slice(0, 2).some((v, j) => v !== track[i - 1].location[j]);
    const steps = smooth && moves ? 64 : 1;
    for (let j = 1; j <= steps; j++) {
      const frame = j === steps ? end : start + (end - start) * j / steps;
      keyframes.push({ frame, position: sample(frame).location });
    }
  }
  return { keyframes };
}

export function directedSampler(spec, entry, walk, route, track, frameAt) {
  const smooth = entry.interpolation === 'smooth';
  const sample = frame => frameAt(track, frame, smooth);
  const path = route ?? (walk.root === 'choreography'
    ? { keyframes: walk.track.keys.filter(k => k.location).map(k => ({ frame: k.frame, position: k.location })) }
    : keyPath(track, smooth, sample));
  const phase = walkingPhase(entry.id);
  const gait = entry.actor?.gait ?? 'walk';
  function poseAt(frame) {
    const pose = { ...sample(frame), ...sampleChannels(walk.track, frame) };
    if (route) {
      const { position } = sampleGroundPath(route, frame);
      pose.location = [position[0], position[1], pose.location[2]];
    }
    return pose;
  }
  const original = spec.direction.continuation ?? spec;
  const { fps, frames } = original.animation;
  const end = localClock(spec, worldFrame(original, frames), entry.id).localFrame;
  const plan = !entry.actor?.seat_exit && gait === 'walk' && planWalk(path, poseAt, fps, end, entry.scale?.[0] ?? 1, phase, 1.30);
  return (sourceFrame, scale) => {
    const { localFrame, seconds } = localClock(spec, sourceFrame, entry.id);
    const pose = poseAt(localFrame);
    const { travelled } = sampleGroundPath(path, localFrame);
    const moving = sampleGroundPath(path, localFrame + .01).travelled
      - sampleGroundPath(path, localFrame - .01).travelled > 1e-8;
    const state = { pose, sourceFrame, localFrame, seconds, travelled, scale, distance: travelled / scale, phase, gait, moving };
    if (walk.score) state.performance = segmentAt(walk.score, localFrame, fps);
    if (plan) state.transition = plan(localFrame, state.distance);
    return state;
  };
}
