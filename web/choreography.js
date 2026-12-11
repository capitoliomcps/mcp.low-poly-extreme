import * as THREE from 'three';
import { walkingPhase } from './walking.js';

const radians = Math.PI / 180;
const vector = ([x, y, z]) => new THREE.Vector3(x, z, -y);

// Keys are sparse: a location cue never restarts a separately authored angle or lens channel.
export function sampleChannels(track, frame) {
  const channels = new Map();
  for (const key of track?.keys ?? []) {
    for (const [name, value] of Object.entries(key)) {
      if (name !== 'frame' && value != null) {
        if (!channels.has(name)) channels.set(name, []);
        channels.get(name).push([key.frame, value]);
      }
    }
  }
  const result = {};
  for (const [name, keys] of channels) {
    let lo = keys[0], hi = keys.at(-1);
    if (frame <= lo[0]) hi = lo;
    else if (frame >= hi[0]) lo = hi;
    else for (let i = 1; i < keys.length; i++) {
      if (keys[i][0] >= frame) { lo = keys[i - 1]; hi = keys[i]; break; }
    }
    const amount = hi[0] === lo[0] ? 0 : (frame - lo[0]) / (hi[0] - lo[0]);
    const interpolate = (a, b) => a + (b - a) * amount;
    result[name] = Array.isArray(lo[1]) ? lo[1].map((n, i) => interpolate(n, hi[1][i])) : interpolate(lo[1], hi[1]);
  }
  return result;
}

export function installArticulations(object, entry) {
  for (const articulation of entry.articulations ?? []) {
    const group = new THREE.Group();
    group.name = 'Junta ' + articulation.id;
    group.userData.articulationId = articulation.id;
    group.userData.articulationAxis = vector(articulation.axis ?? [0, 0, 1]).normalize();
    group.userData.articulationLimits = articulation.limits ?? [-180, 180];
    group.position.copy(vector(articulation.pivot));
    const parts = object.children.filter(child => articulation.parts.includes(child.userData.partIndex));
    object.add(group);
    for (const part of parts) {
      // Geometry vertices are already in object coordinates. Subtract the pivot once, before rotating.
      object.remove(part); group.add(part); part.position.sub(group.position);
    }
    group.quaternion.setFromAxisAngle(group.userData.articulationAxis, (articulation.angle ?? 0) * radians);
  }
}

function findWithin(root, predicate) {
  let found;
  root?.traverse(node => { if (!found && predicate(node)) found = node; });
  return found;
}

function travelled(track, frame, entry) {
  const keys = (track.keys ?? []).filter(key => key.location != null);
  const baseHeading = { keys: [{ frame: 1, rotation_z: entry.rotation_z ?? 0 }, ...(entry.keyframes ?? [])] };
  let distance = 0, signed = 0;
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1], b = keys[i];
    const t = Math.max(0, Math.min(1, (frame - a.frame) / (b.frame - a.frame)));
    const dx = (b.location[0] - a.location[0]) * t, dy = (b.location[1] - a.location[1]) * t, dz = (b.location[2] - a.location[2]) * t;
    // Past path length must not change when the vehicle turns later. Use each segment's own heading.
    const middle = (a.frame + b.frame) / 2;
    const heading = (sampleChannels(track, middle).rotation_z ?? sampleChannels(baseHeading, middle).rotation_z) * radians;
    const length = Math.hypot(dx, dy, dz);
    distance += length;
    signed += (dx * Math.cos(heading) + dy * Math.sin(heading) < 0 ? -1 : 1) * length;
    if (frame <= b.frame) break;
  }
  return { distance, signed };
}

export function createChoreography(spec, placed, cameraKey) {
  const tracks = spec.choreography?.tracks ?? [];
  const objectTracks = tracks.filter(track => track.target.startsWith('object:'));
  const cameraTrack = tracks.find(track => track.target === cameraKey);
  function resetObjects() {
    for (const track of objectTracks) {
      const item = placed.get(track.target.slice(7));
      if (!item) continue;
      item.object.position.copy(vector(item.entry.location ?? [0, 0, 0]));
      item.object.rotation.set((item.entry.roll ?? 0) * radians, (item.entry.rotation_z ?? 0) * radians,
        (item.entry.pitch ?? 0) * radians, 'YZX');
    }
  }
  function applyObjects(frame) {
    for (const track of tracks) {
      const [kind, id, jointId] = track.target.split(':');
      const item = placed.get(id);
      if (!item || kind === 'camera') continue;
      const values = sampleChannels(track, frame);
      if (kind === 'object') {
        if (values.location) item.object.position.copy(vector(values.location));
        for (const [channel, axis] of [['roll', 'x'], ['rotation_z', 'y'], ['pitch', 'z']]) {
          if (values[channel] != null) item.object.rotation[axis] = values[channel] * radians;
        }
        if (values.location) {
          const travel = travelled(track, frame, item.entry);
          for (const child of item.object.children) {
            for (const axle of child.userData.axles ?? []) axle.group.rotation.z = -travel.signed / (axle.radius * item.object.scale.x);
            if (child.userData.updateWalk) {
              const before = sampleChannels(track, frame - .001).location;
              const after = sampleChannels(track, frame + .001).location;
              const moving = before && after && Math.hypot(after[0] - before[0], after[1] - before[1]) > 1e-9;
              child.userData.updateWalk(travel.distance / item.object.scale.x, walkingPhase(id), moving);
            }
          }
        }
      } else if (kind === 'joint') {
        const group = findWithin(item.object, node => node.userData.articulationId === jointId);
        if (group && values.angle != null) {
          const [minimum, maximum] = group.userData.articulationLimits;
          group.quaternion.setFromAxisAngle(group.userData.articulationAxis,
            THREE.MathUtils.clamp(values.angle, minimum, maximum) * radians);
        }
      } else if (kind === 'rider') {
        findWithin(item.object, node => typeof node.userData.updateRider === 'function')?.userData.updateRider(values);
      }
    }
  }
  return { resetObjects, applyObjects, cameraPose: frame => sampleChannels(cameraTrack, frame) };
}

export function screenToSourceFrame(seconds, spec) {
  const fps = spec.animation?.fps ?? 24;
  let frame = 1 + seconds * fps;
  for (const { start, end, rate } of spec.animation?.speed_windows ?? []) {
    frame += fps * Math.max(0, Math.min(seconds, end) - start) * (rate - 1);
  }
  return frame;
}

export function choreographyMoments(spec) {
  const plan = spec.choreography?.plan;
  if (!plan) return [];
  return [...new Set([
    ...(plan.events ?? []).flatMap(event => [event.setup_at, event.at, event.resolve_at]),
    ...(plan.visibility ?? []).map(rule => rule.at), ...(plan.clearances ?? []).map(rule => rule.at),
  ])].sort((a, b) => a - b);
}

export function auditChoreography(view, spec) {
  const report = { version: 'choreography-review/1', applicable: Boolean(spec.choreography), status: 'ready', checks: [], warnings: [], captures: [],
    scope: 'Motor real e relógio global. Folgas usam envelopes de peças, não distância exata entre triângulos; câmera usa raio de 0,1 m. Oclusão é estimada por 9 raios, com limite de 25% de amostras bloqueadas; legibilidade semântica exige inspeção. Instantes interiores são amostrados exatamente; o limite final usa o último quadro codificado e é sinalizado.' };
  if (!spec.choreography) return report;
  const plan = spec.choreography.plan ?? {}, fps = spec.animation?.fps ?? 24, frames = spec.animation?.frames ?? 1;
  const lastTime = (frames - 1) / fps;
  const check = item => {
    report.checks.push(item);
    if (!item.ok) report.warnings.push(item.message);
  };
  const invalidNumbers = [];
  function inspectNumbers(value, path) {
    if (typeof value === 'number' && !Number.isFinite(value)) invalidNumbers.push(path);
    else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) inspectNumbers(child, path + '.' + key);
  }
  inspectNumbers(spec.choreography, 'choreography'); inspectNumbers(spec.animation, 'animation');
  const requiredNumbers = [
    ...(plan.events ?? []).flatMap((event, index) => ['setup_at', 'at', 'resolve_at'].map(field => [event[field], `events.${index}.${field}`])),
    ...(plan.visibility ?? []).map((rule, index) => [rule.at, `visibility.${index}.at`]),
    ...(plan.clearances ?? []).map((rule, index) => [rule.at, `clearances.${index}.at`]),
    ...(plan.motions ?? []).flatMap((rule, index) => ['start', 'end', 'max_speed'].map(field => [rule[field], `motions.${index}.${field}`])),
  ];
  for (const [value, path] of requiredNumbers) if (!Number.isFinite(value)) invalidNumbers.push(path);
  if (invalidNumbers.length) {
    check({ kind: 'invalid_numeric', ok: false, fields: [...new Set(invalidNumbers)], message: 'A coreografia contém número obrigatório ausente, NaN ou infinito; nenhuma aprovação numérica foi emitida.' });
    report.status = 'review'; return report;
  }
  check({ kind: 'numeric_inputs', ok: true, message: 'Os parâmetros numéricos da coreografia são finitos.' });
  const clamped = new Set();
  function drawAt(at) {
    const sampled = Math.max(0, Math.min(lastTime, at));
    if (Math.abs(sampled - at) > 1e-8 && !clamped.has(at)) {
      clamped.add(at);
      check({ kind: 'encoded_endpoint', at, sampled_at: sampled, ok: false,
        message: `O instante ${at}s usa o último quadro codificado em ${sampled}s; não foi certificado o limite exato.` });
    }
    view.draw(1 + sampled * fps);
    view.scene.updateMatrixWorld(true); view.camera.updateMatrixWorld(true);
    view.scene.traverse(node => { if (node.isSkinnedMesh) { node.skeleton.update(); node.computeBoundingBox(); } });
    return sampled;
  }
  function selection(target) {
    if (target === view.cameraKey) return { node: view.camera, camera: true };
    if (target === 'camera' || target.startsWith('camera:')) return null;
    const [kind, id, part] = target.split(':');
    const root = view.scene.children.find(node => node.name === id);
    if (!root) return null;
    if (kind === 'object') return { node: root };
    const node = findWithin(root, item => kind === 'part' ? item.userData.partIndex === Number(part)
      : kind === 'joint' ? item.userData.articulationId === part : kind === 'rider' && item.userData.lowPolyRider);
    return node ? { node } : null;
  }
  function bounds(selected) {
    if (!selected) return null;
    if (selected.camera) return [...view.camera.position.toArray(), view.camera.getFocalLength()].every(Number.isFinite)
      ? new THREE.Box3().setFromCenterAndSize(view.camera.position, new THREE.Vector3(.2, .2, .2)) : null;
    const box = new THREE.Box3().setFromObject(selected.node, true);
    return box.isEmpty() || ![...box.min.toArray(), ...box.max.toArray()].every(Number.isFinite) ? null : box;
  }
  function position(target) {
    const selected = selection(target);
    return selected?.node.getWorldPosition(new THREE.Vector3());
  }
  function corners(box) {
    const points = [box.getCenter(new THREE.Vector3())];
    for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) points.push(new THREE.Vector3(x, y, z));
    return points;
  }
  for (const at of choreographyMoments(spec)) drawAt(at);
  for (const event of plan.events ?? []) {
    for (const [phase, at] of [['setup', event.setup_at], ['action', event.at], ['aftermath', event.resolve_at]]) {
      const sampled_at = drawAt(at);
      const participants = (event.participants ?? []).map(target => {
        const selected = selection(target), box = bounds(selected);
        const finite = Boolean(selected && box && selected.node.matrixWorld.elements.every(Number.isFinite));
        return { target, resolved: Boolean(selected), finite };
      });
      const ok = participants.length > 0 && participants.every(participant => participant.resolved && participant.finite);
      check({ kind: 'event_moment', event_id: event.id, phase, at, sampled_at, ok, participants,
        scope: 'Geometria e estado amostrados; a prosa causal não foi certificada semanticamente.',
        message: ok ? `Estado dos participantes de ${event.id} amostrado na fase ${phase}.` : `Participante ausente ou estado inválido em ${event.id}, fase ${phase}.` });
    }
  }
  for (const rule of plan.visibility ?? []) {
    const sampled_at = drawAt(rule.at), selected = selection(rule.target), box = bounds(selected);
    if (!box || selected.camera) { check({ kind: 'visibility', target: rule.target, at: rule.at, sampled_at, ok: false, message: `Alvo ${rule.target} ausente, não amostrado ou sem representação visível nesta câmera.` }); continue; }
    const matrix = new THREE.Matrix4().multiplyMatrices(view.camera.projectionMatrix, view.camera.matrixWorldInverse);
    const inFrustum = new THREE.Frustum().setFromProjectionMatrix(matrix).intersectsBox(box);
    const points = corners(box), projected = points.slice(1).map(point => point.clone().project(view.camera));
    const xs = projected.map(point => THREE.MathUtils.clamp(point.x, -1, 1));
    const ys = projected.map(point => THREE.MathUtils.clamp(point.y, -1, 1));
    const fraction = inFrustum ? (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys)) / 4 : 0;
    const own = new Set(); selected.node.traverse(node => own.add(node));
    const meshes = [];
    view.scene.traverse(node => {
      if (node.isMesh && !own.has(node) && node.visible && (!node.material?.transparent || node.material.opacity > .05)) meshes.push(node);
    });
    let blocked = 0;
    for (const point of points) {
      const delta = point.clone().sub(view.camera.position), distance = delta.length();
      if (distance < 1e-6) continue;
      const ray = new THREE.Raycaster(view.camera.position, delta.normalize(), .001, Math.max(.001, distance - .002));
      if (ray.intersectObjects(meshes, false).length) blocked++;
    }
    const occluded = blocked / points.length;
    const ok = inFrustum && fraction + 1e-9 >= (rule.min_screen_fraction ?? .005)
      && (!rule.require_unoccluded || occluded <= .25);
    check({ kind: 'visibility', target: rule.target, at: rule.at, sampled_at, ok, in_frustum: inFrustum,
      screen_fraction: fraction, occluded_fraction: occluded,
      message: ok ? `${rule.target} tem enquadramento e amostras legíveis em ${rule.at}s.` : `${rule.target} está fora do quadro, pequeno ou ocluído em ${rule.at}s; confira a captura.` });
  }
  for (const rule of plan.clearances ?? []) {
    const sampled_at = drawAt(rule.at), a = bounds(selection(rule.a)), b = bounds(selection(rule.b));
    if (!a || !b) { check({ kind: 'clearance', target: `${rule.a} / ${rule.b}`, at: rule.at, sampled_at, ok: false, message: `Alvo de folga ausente: ${!a ? rule.a : rule.b}.` }); continue; }
    const gaps = ['x', 'y', 'z'].map(axis => Math.max(0, a.min[axis] - b.max[axis], b.min[axis] - a.max[axis]));
    const distance = Math.hypot(...gaps), overlap = a.intersectsBox(b);
    const ok = !overlap && distance + 1e-8 >= (rule.minimum ?? 0) && (rule.maximum == null || distance <= rule.maximum + 1e-8);
    check({ kind: 'clearance', target: `${rule.a} / ${rule.b}`, at: rule.at, sampled_at, ok, distance_m: distance, overlap,
      message: ok ? `Folga aproximada de ${distance.toFixed(3)} m em ${rule.at}s.` : `Folga insuficiente ou fora do intervalo entre ${rule.a} e ${rule.b} em ${rule.at}s.` });
  }
  const continuity = plan.continuity ?? {};
  const cameraTimes = [...new Set([0, ...Array.from({ length: frames }, (_, index) => index / fps),
    ...(plan.events ?? []).flatMap(event => (event.cues ?? []).map(cue => cue.at)), ...choreographyMoments(spec)])].filter(at => at <= lastTime).sort((a, b) => a - b);
  if (continuity.continuous_take) check({ kind: 'continuous_camera', target: continuity.camera ?? 'camera', ok: view.cameraKey === (continuity.camera ?? 'camera'), message: view.cameraKey === (continuity.camera ?? 'camera') ? 'A câmera ativa corresponde ao plano contínuo.' : 'A câmera ativa difere da câmera protegida do plano contínuo.' });
  let previous, peakSpeed = 0, peakTurn = 0, lensOk = true, finite = true, directionValid = true;
  const clipping = [];
  for (const at of cameraTimes) {
    drawAt(at);
    const p = view.camera.position.clone(), q = view.camera.quaternion.clone();
    finite &&= [...p.toArray(), ...q.toArray(), view.camera.getFocalLength()].every(Number.isFinite);
    const pose = view.getCameraPose?.();
    if (pose) directionValid &&= Math.hypot(...pose.location.map((value, i) => value - pose.target[i])) > 1e-7;
    if (continuity.fixed_lens != null && (!Number.isFinite(view.camera.getFocalLength()) || Math.abs(view.camera.getFocalLength() - continuity.fixed_lens) > 1e-6)) lensOk = false;
    if (previous && at > previous.at) {
      peakSpeed = Math.max(peakSpeed, p.distanceTo(previous.p) / (at - previous.at));
      peakTurn = Math.max(peakTurn, q.angleTo(previous.q) / radians / (at - previous.at));
    }
    if (continuity.continuous_take) {
      const cameraBox = bounds({ camera: true });
      for (const entry of spec.objects ?? []) {
        if (entry.kind !== 'mesh') continue;
        const root = selection('object:' + entry.id)?.node;
        root?.traverse(node => {
          if (node.isMesh && node.userData.partIndex != null && cameraBox.intersectsBox(new THREE.Box3().setFromObject(node, true)) && clipping.length < 12) clipping.push({ at, target: `part:${entry.id}:${node.userData.partIndex}` });
        });
      }
    }
    previous = { at, p, q };
  }
  const riderErrors = [];
  for (const at of cameraTimes) {
    drawAt(at);
    view.scene.traverse(node => {
      for (const anchor of node.userData.riderAnchors ?? []) {
        if ((!Number.isFinite(anchor.error_m) || anchor.error_m > .025) && riderErrors.length < 12) riderErrors.push({ at, name: anchor.name, error_m: anchor.error_m });
      }
    });
  }
  if ((spec.choreography.tracks ?? []).some(track => track.target.startsWith('rider:'))) check({ kind: 'rider_anchors', ok: riderErrors.length === 0,
    samples: riderErrors, message: riderErrors.length ? 'A pose do piloto excede o alcance dos vínculos de mãos ou pés; reduza a pose e confira a captura.' : 'Mãos e pés do piloto mantêm seus vínculos dentro de 2,5 cm.' });
  if (continuity.continuous_take) {
    check({ kind: 'camera_finite', ok: finite, message: finite ? 'Posição e orientação da câmera são finitas durante o plano.' : 'A câmera apresenta pose inválida.' });
    check({ kind: 'camera_direction', ok: directionValid, message: directionValid ? 'Posição e mira da câmera permanecem distintas nas amostras.' : 'A câmera cruza uma direção nula: posição e mira coincidem.' });
    check({ kind: 'camera_motion', ok: finite && directionValid, peak_m_s: peakSpeed, peak_degrees_s: peakTurn, samples: cameraTimes.length,
      message: 'Movimento medido nas amostras do plano contínuo; limites não declarados não certificam suavidade perceptiva.' });
    check({ kind: 'camera_clearance', ok: clipping.length === 0, samples: clipping, message: clipping.length ? 'A câmera pode tocar partes de uma parede; confira as passagens indicadas.' : 'Não foram encontrados contatos aproximados da câmera com peças de paredes.' });
  }
  if (continuity.fixed_lens != null) check({ kind: 'fixed_lens', ok: lensOk, expected_mm: continuity.fixed_lens, message: lensOk ? 'A lente declarada permanece fixa.' : 'A lente muda durante o plano protegido.' });
  if (continuity.max_camera_speed != null) check({ kind: 'camera_speed', ok: peakSpeed <= continuity.max_camera_speed + 1e-7, peak_m_s: peakSpeed, message: peakSpeed <= continuity.max_camera_speed + 1e-7 ? 'Velocidade de câmera dentro do limite.' : 'A velocidade da câmera excede o limite declarado.' });
  if (continuity.max_camera_turn_rate != null) check({ kind: 'camera_turn', ok: peakTurn <= continuity.max_camera_turn_rate + 1e-7, peak_degrees_s: peakTurn, message: peakTurn <= continuity.max_camera_turn_rate + 1e-7 ? 'Giro de câmera dentro do limite.' : 'O giro da câmera excede o limite declarado.' });
  for (const rule of plan.motions ?? []) {
    const times = [...new Set([rule.start, rule.end, ...cameraTimes.filter(at => rule.start < at && at < rule.end)])].sort((a, b) => a - b);
    let prior, low = Infinity, high = 0, missing = false;
    for (const at of times) {
      const sampled = drawAt(at), p = position(rule.target);
      if (!p) { missing = true; break; }
      const clock = rule.clock === 'screen' ? sampled : (screenToSourceFrame(sampled, spec) - 1) / fps;
      if (prior && clock > prior.clock + 1e-10) {
        const speed = p.distanceTo(prior.p) / (clock - prior.clock);
        low = Math.min(low, speed); high = Math.max(high, speed);
      }
      prior = { p: p.clone(), clock };
    }
    const measured = Number.isFinite(low), ok = !missing && measured && low + 1e-7 >= (rule.min_speed ?? 0) && high <= rule.max_speed + 1e-7;
    check({ kind: 'motion', target: rule.target, start: rule.start, end: rule.end, clock: rule.clock ?? 'world', ok,
      minimum_m_s: measured ? low : null, maximum_m_s: measured ? high : null,
      message: ok ? `Velocidade de ${rule.target} respeita o intervalo no relógio ${rule.clock ?? 'world'}.` : `Velocidade de ${rule.target} não pôde ser confirmada no intervalo declarado.` });
  }
  report.status = report.warnings.length ? 'review' : 'ready';
  view.draw(1);
  return report;
}
