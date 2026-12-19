import { constrainedActors, usesClips } from '../web/actor-mode.js';
import { motionReview } from './motion-review.mjs';
import { loadPairTrack } from './load-pair-track.mjs';
// Contact check: which scene objects pass through each other, and when.
// Authored paths can overlap. The studio pilot also reads the revision’s simulated poses.
// Compare oriented boxes using the same scene evaluator as the panel and exporter.
import { engine } from './node-scene.mjs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { sourceFrameAt } from '../web/motion-offsets.js';

const SKIP = new Set(['ground', 'water']);
const SOURCE_HZ = 240;
const EPSILON = 1e-8;


function localBox(THREE, node) {
  node.updateMatrixWorld(true);
  const inverse = node.matrixWorld.clone().invert();
  const box = new THREE.Box3();
  const relative = new THREE.Matrix4();
  node.traverse((mesh) => {
    if (!mesh.isMesh || !mesh.geometry) return;
    // Skinned figures (manequim UAL) must be measured in their posed shape, not the bind pose.
    let bounds;
    if (mesh.isSkinnedMesh) {
      mesh.computeBoundingBox();
      bounds = mesh.boundingBox;
    } else {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      bounds = mesh.geometry.boundingBox;
    }
    relative.multiplyMatrices(inverse, mesh.matrixWorld);
    box.union(bounds.clone().applyMatrix4(relative));
  });
  return box;
}

// A normalized skinned vertex is a convex combination of its image under each bone.
// A box containing the bone images bounds the posed mesh without visiting every vertex
// at every source tick. Near a candidate contact the checker still measures the exact posed bounds.
function meshEnvelope(THREE, mesh) {
  if (mesh.isInstancedMesh) return () => new THREE.Box3().setFromObject(mesh);
  if (!mesh.isSkinnedMesh) {
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    return () => mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
  }
  const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
  const exact = () => {
    mesh.computeBoundingBox();
    return mesh.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
  };
  if (mesh.geometry.morphAttributes.position?.length) return exact;
  const { bones, boneInverses } = mesh.skeleton;
  const matrices = boneInverses.map(inverse => inverse.clone().multiply(mesh.bindMatrix));
  const bounds = bones.map(() => new THREE.Box3());
  const vertex = new THREE.Vector3(), point = new THREE.Vector3();
  const indices = new THREE.Vector4(), weights = new THREE.Vector4();
  let weightError = 0;
  for (let i = 0; i < position.count; i++) {
    indices.fromBufferAttribute(skinIndex, i);
    weights.fromBufferAttribute(skinWeight, i);
    weightError = Math.max(weightError, Math.abs(weights.x + weights.y + weights.z + weights.w - 1));
    if (weightError > 1e-6 || Math.min(weights.x, weights.y, weights.z, weights.w) < 0) return exact;
    vertex.fromBufferAttribute(position, i);
    for (let channel = 0; channel < 4; channel++) {
      if (!weights.getComponent(channel)) continue;
      const bone = indices.getComponent(channel);
      bounds[bone].expandByPoint(point.copy(vertex).applyMatrix4(matrices[bone]));
    }
  }
  const active = bounds.map((bounds, i) => ({ bounds, bone: bones[i] })).filter(({ bounds }) => !bounds.isEmpty());
  const box = new THREE.Box3(), boneBox = new THREE.Box3(), transform = new THREE.Matrix4();
  const base = new THREE.Vector3(), error = new THREE.Vector3();
  return () => {
    box.makeEmpty();
    for (const { bounds, bone } of active) {
      transform.multiplyMatrices(mesh.bindMatrixInverse, bone.matrixWorld);
      box.union(boneBox.copy(bounds).applyMatrix4(transform));
    }
    // A nonunit weight sum scales the result around the origin of the inverse bind transform.
    base.setFromMatrixPosition(mesh.bindMatrixInverse);
    error.set(
      Math.max(Math.abs(base.x - box.min.x), Math.abs(base.x - box.max.x)),
      Math.max(Math.abs(base.y - box.min.y), Math.abs(base.y - box.max.y)),
      Math.max(Math.abs(base.z - box.min.z), Math.abs(base.z - box.max.z)),
    ).multiplyScalar(weightError).addScalar(1e-4);
    return box.expandByVector(error).applyMatrix4(mesh.matrixWorld);
  };
}

// OBB.applyMatrix4 adds only the translation to the box centre. A local box whose centre is not the
// origin (most objects: wheels on the ground, meshes drawn away from their pivot) must have its centre
// transformed as a point, and the half sizes scaled per axis. pad adds clearance in metres on every axis.
function worldObb(THREE, OBB, box, matrix, pad = 0) {
  const obb = new OBB();
  box.getCenter(obb.center).applyMatrix4(matrix);
  box.getSize(obb.halfSize).multiplyScalar(0.5);
  const axes = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  matrix.extractBasis(...axes);
  const scales = axes.map((axis) => axis.length() || 1);
  axes.forEach((axis, index) => axis.divideScalar(scales[index]));
  obb.rotation.set(axes[0].x, axes[1].x, axes[2].x, axes[0].y, axes[1].y, axes[2].y, axes[0].z, axes[1].z, axes[2].z);
  obb.halfSize.set(obb.halfSize.x * scales[0] + pad, obb.halfSize.y * scales[1] + pad, obb.halfSize.z * scales[2] + pad);
  return obb;
}

function enclosingBox(THREE, { center, halfSize, rotation }) {
  const m = rotation.elements;
  const { x, y, z } = halfSize;
  const radius = new THREE.Vector3(
    Math.abs(m[0]) * x + Math.abs(m[3]) * y + Math.abs(m[6]) * z,
    Math.abs(m[1]) * x + Math.abs(m[4]) * y + Math.abs(m[7]) * z,
    Math.abs(m[2]) * x + Math.abs(m[5]) * y + Math.abs(m[8]) * z,
  );
  return new THREE.Box3(center.clone().sub(radius), center.clone().add(radius));
}

function sameAxesAndSize(before, after) {
  return before.halfSize.distanceToSquared(after.halfSize) <= EPSILON ** 2
    && before.rotation.elements.every((value, index) => Math.abs(value - after.rotation.elements[index]) <= EPSILON);
}

function sweptBoundsMeet(a, b, nextA, nextB) {
  return ['x', 'y', 'z'].every(axis =>
    Math.max(a.bounds.max[axis], nextA.bounds.max[axis]) >= Math.min(b.bounds.min[axis], nextB.bounds.min[axis])
    && Math.max(b.bounds.max[axis], nextB.bounds.max[axis]) >= Math.min(a.bounds.min[axis], nextA.bounds.min[axis]));
}

// Intersect the time ranges allowed by the 15 separating axes of two translating OBBs.
// The midpoint is a candidate only: the real scene is sampled again at that time.
function sweptWitness(THREE, a, b, nextA, nextB) {
  if (!sameAxesAndSize(a.solid, nextA.solid) || !sameAxesAndSize(b.solid, nextB.solid)) return null;
  const A = a.solid, B = b.solid;
  const offset = B.center.clone().sub(A.center);
  const travel = nextB.solid.center.clone().sub(nextA.solid.center).sub(offset);
  if (travel.lengthSq() <= EPSILON ** 2) return null;
  const axesOf = (obb) => {
    const axes = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    obb.rotation.extractBasis(...axes);
    return axes;
  };
  const u = axesOf(A), v = axesOf(B);
  const axes = [...u, ...v];
  for (const i of u) for (const j of v) axes.push(new THREE.Vector3().crossVectors(i, j));
  let enter = 0, leave = 1;
  for (const axis of axes) {
    if (axis.lengthSq() <= EPSILON ** 2) continue;
    const radius = u.reduce((sum, direction, index) => sum + Math.abs(axis.dot(direction)) * A.halfSize.getComponent(index), 0)
      + v.reduce((sum, direction, index) => sum + Math.abs(axis.dot(direction)) * B.halfSize.getComponent(index), 0);
    const origin = offset.dot(axis), speed = travel.dot(axis);
    if (Math.abs(speed) < EPSILON) {
      if (Math.abs(origin) > radius) return null;
      continue;
    }
    const t1 = (-radius - origin) / speed, t2 = (radius - origin) / speed;
    enter = Math.max(enter, Math.min(t1, t2));
    leave = Math.min(leave, Math.max(t1, t2));
    if (enter >= leave) return null;
  }
  const t = (enter + leave) / 2;
  return t > 0 && t < 1 ? t : null;
}

function intervals(frames, fps) {
  const runs = [];
  for (const frame of frames) {
    const last = runs.at(-1);
    if (last && frame === last.end + 1) last.end = frame;
    else runs.push({ start: frame, end: frame });
  }
  return runs.map(({ start, end }) => ({
    start_frame: start, end_frame: end, frames: end - start + 1,
    start_seconds: +((start - 1) / fps).toFixed(3), end_seconds: +((end - 1) / fps).toFixed(3),
  }));
}

async function main() {
  const { values } = parseArgs({ options: { spec: { type: 'string' }, physics: { type: 'string' }, impacts: { type: 'string' }, clearance: { type: 'string', default: '0' } } });
  if (!values.spec) throw new Error('Uso: node scripts/check-contacts.mjs --spec scene.json [--clearance 0.3]');
  const clearance = Math.max(0, Math.min(5, Number(values.clearance) || 0));
  const spec = JSON.parse(await readFile(values.spec, 'utf8'));
  loadPairTrack(spec, values.spec);
  if (values.physics) spec.physics_poses = JSON.parse(await readFile(values.physics, 'utf8'));
  if (values.impacts) spec.impact_poses = JSON.parse(await readFile(values.impacts, 'utf8'));
  const carry = spec.physics_carry;
  const { THREE, OBB, buildScene, preloadRiders } = await engine();
  await preloadRiders(spec);
  const view = buildScene(spec);
  // Rendering updates bone matrices before drawing. The headless checker must do the same before skin bounds.
  const updatePose = () => {
    view.scene.updateMatrixWorld(true);
    view.scene.traverse(node => { if (node.isSkinnedMesh) node.skeleton.update(); });
  };
  const fps = spec.animation?.fps ?? 24;
  const frames = spec.animation?.frames ?? 1;
  const windows = spec.animation?.speed_windows ?? [];
  const sourceAt = frame => sourceFrameAt(frame, fps, windows);
  const constrained = constrainedActors(spec);
  const moving = new Set([
    // A clip can change the occupied volume without a world-space path.
    ...(spec.objects ?? []).filter(o => o.keyframes?.length || usesClips(o, constrained)).map(o => o.id),
    ...Object.keys(spec.ground_paths ?? {}).filter((k) => !k.startsWith('camera')).map((k) => k.replace(/^object:/, '')),
    ...Object.keys(spec.motion_offsets ?? {}),
    ...Object.keys(spec.object_speed_windows ?? {}),
    ...Object.keys(spec.pose_events ?? {}),
    ...(spec.choreography?.tracks ?? []).filter(t=>!t.target.startsWith('camera')).map(t=>t.target.split(':')[1]),
  ]);
  if (spec.physics_drop) moving.add(spec.physics_drop);
  if (spec.flight) moving.add(spec.flight.object_id);
  for (const id of spec.soft_contact?.actors ?? []) moving.add(id);
  if (carry) moving.add(carry.actor);
  view.draw(1);
  updatePose();
  const items = (spec.objects ?? []).filter((o) => !SKIP.has(o.kind)).map((entry) => {
    const node = view.scene.children.find((child) => child.name === entry.id);
    if (!node) return null;
    const box = localBox(THREE, node);
    if (box.isEmpty()) return null;
    const variableBox = entry.kind === 'actor' || entry.kind === 'motorcycle' || Boolean(entry.articulations?.length);
    const envelopes = [];
    if (variableBox) node.traverse(child => {
      if (child.isMesh && child.geometry) envelopes.push(meshEnvelope(THREE, child));
    });
    return {
      id: entry.id, node, box, posed: entry.kind === 'actor' || !!entry.rider, moving: moving.has(entry.id),
      variableBox, envelopes,
      cuts: (spec.pose_events?.[entry.id] ?? []).map(event => event.at),
    };
  }).filter(Boolean);
  const pairs = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      // A directed pair is audited from physical contacts, not overlapping actor envelopes.
      if (spec.body_interaction?.actors.includes(items[i].id) &&
          spec.body_interaction.actors.includes(items[j].id)) continue;
      if (items[i].moving || items[j].moving) pairs.push([items[i], items[j], [], [], { volume: 0, frame: 0 }]);
    }
  }
  const worldBox = new THREE.Box3();
  const otherBox = new THREE.Box3();
  const size = new THREE.Vector3();
  const vertex = new THREE.Vector3(), toBox = new THREE.Matrix4();
  const inverseBox = new THREE.Matrix4();
  function carryPenetration(actor, cube) {
    let depth = 0;
    inverseBox.copy(cube.matrixWorld).invert();
    const scale = cube.scale;
    actor.traverse(mesh => {
      if (!mesh.isSkinnedMesh) return;
      toBox.multiplyMatrices(inverseBox, mesh.matrixWorld);
      for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
        mesh.getVertexPosition(i, vertex).applyMatrix4(toBox);
        depth = Math.max(depth, Math.min(
          (.5 - Math.abs(vertex.x)) * scale.x,
          Math.min(vertex.y, 1 - vertex.y) * scale.y,
          (.5 - Math.abs(vertex.z)) * scale.z,
        ));
      }
    });
    return depth;
  }
  const anchors = carry ? { hand_error_m: 0, support_error_m: 0 } : null;
  const duration = (sourceAt(frames) - 1) / fps;
  // Bound extra work for exceptionally long or crowded takes. Report the actual rate.
  const auditHz = duration > EPSILON && pairs.length
    ? Math.min(SOURCE_HZ, 24_000 / duration, 4_000_000 / (duration * pairs.length)) : 0;
  const betweenFrames = [];
  let previous = null;
  const localClockJoins = Object.values(spec.object_speed_windows ?? {}).flatMap(windows =>
    windows.flatMap(({ start, end }) => [1 + start * fps, 1 + end * fps]));
  const allCuts = [...new Set([...items.flatMap(item => item.cuts), ...localClockJoins])].sort((left, right) => left - right);

  function screenAtSource(at, frame, firstSource, lastSource) {
    if (!windows.length) return frame - 1 + (at - firstSource) / (lastSource - firstSource);
    let low = frame - 1, high = frame;
    for (let n = 0; n < 40; n++) {
      const mid = (low + high) / 2;
      if (sourceAt(mid) < at) low = mid;
      else high = mid;
    }
    return (low + high) / 2;
  }

  function measure(item, pad = 0) {
    if (item.variableBox) item.box = localBox(THREE, item.node);
    return worldObb(THREE, OBB, item.box, item.node.matrixWorld, pad);
  }

  function auditWindow(frame, first, last) {
    if (!auditHz || last.source - first.source < EPSILON) return;
    const wanted = pairs.filter(([, , contacts]) => {
      const latest = contacts.at(-1);
      return latest !== frame && latest !== frame - 1;
    });
    if (!wanted.length) return;
    const watched = [...new Set(wanted.flatMap(([a, b]) => [a, b]))];
    const from = first.source, to = last.source;
    const cuts = allCuts.filter(cut => cut > from + EPSILON && cut < to - EPSILON);
    const stride = fps / auditHz;
    const samples = [...cuts];
    for (let tick = Math.floor((from - 1) / stride + EPSILON) + 1; 1 + tick * stride < to - EPSILON; tick++) {
      samples.push(1 + tick * stride);
    }
    const moments = samples.sort((a, b) => a - b).filter((at, i, times) => !i || at - times[i - 1] > EPSILON);
    const found = new Set();
    const screen = at => screenAtSource(at, frame, from, to);
    const surfaces = new Map();
    function snapshot(solidById) {
      return new Map(watched.map(item => {
        if (item.variableBox && !solidById) {
          const bounds = new THREE.Box3();
          for (const envelope of item.envelopes) bounds.union(envelope());
          return [item.id, { solid: null, bounds }];
        }
        const solid = solidById?.get(item.id).solid ?? measure(item);
        return [item.id, { solid, bounds: enclosingBox(THREE, solid) }];
      }));
    }
    function poseAt(at) {
      view.draw(screen(at));
      updatePose();
      surfaces.clear();
    }
    function surface(item) {
      if (!surfaces.has(item.id)) surfaces.set(item.id, new THREE.Box3().setFromObject(item.node, item.posed));
      return surfaces.get(item.id);
    }
    function overlaps(a, b, A, B, at) {
      const second = (at - 1) / fps;
      const actor = carry && (a.id === carry.actor ? a : b.id === carry.actor ? b : null);
      if (carry && !actor && second <= carry.walk_at && [a.id, b.id].includes(spec.physics_drop)) return false;
      return A.bounds.intersectsBox(B.bounds)
        && (A.solid ??= measure(a)).intersectsOBB(B.solid ??= measure(b))
        && surface(a).intersectsBox(surface(b))
        && (!actor || carryPenetration(actor.node, (actor === a ? b : a).node) > .002);
    }
    function record(pair, at, method) {
      const [a, b] = pair;
      found.add(pair);
      betweenFrames.push({ a: a.id, b: b.id, source_frame: +at.toFixed(9), screen_frame: +screen(at).toFixed(9),
        start_frame: frame - 1, end_frame: frame, method });
    }
    const ends = snapshot(last.obb);
    let earlier = snapshot(first.obb);
    let previousAt = from;
    for (const at of [...moments, to]) {
      const endpoint = at === to;
      if (!endpoint) poseAt(at);
      const current = endpoint ? ends : snapshot();
      const sweeps = [];
      for (const pair of wanted) {
        if (found.has(pair)) continue;
        const [a, b] = pair;
        const A = current.get(a.id), B = current.get(b.id);
        if (!endpoint && overlaps(a, b, A, B, at)) {
          record(pair, at, 'subframe_sample');
          continue;
        }
        // Do not interpolate a teleport or an object's changing articulated outline.
        if (a.variableBox || b.variableBox || [...a.cuts, ...b.cuts].some(cut => cut > previousAt + EPSILON && cut <= at + EPSILON)) continue;
        const oldA = earlier.get(a.id), oldB = earlier.get(b.id);
        if (!sweptBoundsMeet(oldA, oldB, A, B)) continue;
        const fraction = sweptWitness(THREE, oldA, oldB, A, B);
        if (fraction !== null) sweeps.push([pair, previousAt + (at - previousAt) * fraction]);
      }
      for (const [pair, atWitness] of sweeps) {
        const [a, b] = pair;
        poseAt(atWitness);
        const solidA = measure(a), solidB = measure(b);
        if (overlaps(a, b, { solid: solidA, bounds: enclosingBox(THREE, solidA) },
          { solid: solidB, bounds: enclosingBox(THREE, solidB) }, atWitness)) record(pair, atWitness, 'swept_obb');
      }
      if (found.size === wanted.length) break;
      earlier = current;
      previousAt = at;
    }
  }

  function maxGap(samples) {
    return Math.max(0, ...samples.map(({actual, expected}) =>
      Math.hypot(...actual.map((value, axis) => value - expected[axis]))));
  }
  const interaction = spec.body_interaction && {
    actors:spec.body_interaction.actors, samples:0, peak_force_n:0, peak_impulse_ns:0,
    max_penetration_m:0, floor_m:spec.body_interaction.actors.map(()=>0), phases:spec.body_interaction.actors.map(()=>[]), contact_frames:0,
  };
  const floor = {samples:0, max_penetration_m:0, max_compression_m:0, supported_frames:0};
  const palms = { contact_frames: 0, max_palm_gap_m: 0, max_palm_lateral_offset_m: 0,
    max_axial_overlap_m: 0, peak_compression: 0 };
  for (let frame = 1; frame <= frames; frame++) {
    view.draw(frame);
    updatePose();
    const seconds = (view.getCameraPose().source_frame - 1) / fps;
    if (interaction) {
      const state = view.getPairState();
      if (!state) throw Error('A interação ainda não possui trilhas. Publique a cena no MCP.');
      interaction.samples++;
      const settings = spec.body_interaction.multicontact;
      if (settings) {
        const stats = interaction.multicontact ??= {
          max_active:0, sliding_frames:0, peak_depth_m:0, regions:[], friction_errors:0,
        };
        const active = (state.contacts ?? []).filter(c => c.force_n > 0);
        stats.max_active = Math.max(stats.max_active, active.length);
        stats.sliding_frames += Number(active.some(c => /slip|slid/.test(c.state)));
        for (const c of active) {
          const region = c.a + '/' + c.b;
          if (!stats.regions.includes(region)) stats.regions.push(region);
          stats.peak_depth_m = Math.max(stats.peak_depth_m, ...c.depth_m);
          if (c.tangent_n > settings.static_friction * c.force_n + 1e-5) stats.friction_errors++;
        }
      }
      interaction.peak_force_n = Math.max(interaction.peak_force_n, state.force_n);
      interaction.peak_impulse_ns = Math.max(interaction.peak_impulse_ns, state.impulse_ns);
      interaction.max_penetration_m = Math.max(interaction.max_penetration_m, state.penetration_m);
      interaction.contact_frames += Number(state.force_n > 0);
      for (let i=0; i<interaction.actors.length; i++) {
        interaction.floor_m[i] = Math.max(interaction.floor_m[i], state.floor_m[i]);
        if (interaction.phases[i].at(-1) !== state.phases[i]) interaction.phases[i].push(state.phases[i]);
      }
    }
    const fall=view.getFallState();
    if(fall && fall.phase!=='gait'){
      floor.samples++;
      floor.max_penetration_m=Math.max(floor.max_penetration_m,fall.penetration);
      floor.max_compression_m=Math.max(floor.max_compression_m,fall.compression);
      floor.supported_frames+=Number(fall.clearance<=.003);
    }
    const palmState = view.getSoftContactState();
    if (palmState?.response?.step) {
      const step = palms.recovery ??= {frames:0, max_back_m:0, max_lift_m:0, max_error_m:0};
      step.frames++;
      for (const {step:s} of palmState.palms) {
        step.max_back_m = Math.max(step.max_back_m,s.back_m);
        step.max_lift_m = Math.max(step.max_lift_m,s.lift_m);
        step.max_error_m = Math.max(step.max_error_m,s.support_error_m,s.swing_error_m);
      }
    }
    if (palmState?.phase === 'contact') {
      palms.contact_frames++;
      if (palmState.response) {
        const info = palms.articulated ??= {peak_force_n:0, max_displacement_m:[0,0], missed_frames:0};
        if (palmState.response.missed) info.missed_frames++;
        const incomplete = palmState.response.force_n > .12 &&
          palmState.palms.some(p=>p.deformation.pad_vertices !== 3);
        info.incomplete_frames = (info.incomplete_frames ?? 0) + Number(incomplete);
        if (spec.soft_contact.body_response) {
          info.reach_limited_frames = (info.reach_limited_frames ?? 0) + Number(!!palmState.response.reach_limited);
          info.peak_tilt_rad = Math.max(info.peak_tilt_rad ?? 0,...palmState.palms.map((p,i)=>
            Math.hypot(p.tilt_rad+(palmState.response.correction?.[i][2] ?? 0),palmState.response.correction?.[i][0] ?? 0)));
        }
        if (['balanced','recovery'].includes(spec.soft_contact.body_response)) {
          const stance = info.balance ??= {outside_frames:0, actors:Object.create(null)};
          if (palmState.palms.some(p=>p.stance.margin_m<0)) stance.outside_frames++;
          palmState.palms.forEach(({stance:s},i)=>{
            const id = spec.soft_contact.actors[i];
            const stats = stance.actors[id] ??= {min_margin_m:s.margin_m, peak_share:[0,0]};
            stats.min_margin_m = Math.min(stats.min_margin_m,s.margin_m);
            stats.peak_share = s.foot_share.map((v,j)=>Math.max(v,stats.peak_share[j]));
          });
        }
        const transfer = palmState.response.transfer;
        if (transfer) {
          info.impulse_x_ns = transfer.impulse_x_ns;
          const speeds = info.peak_speed_rad_s ?? [0,0];
          info.peak_speed_rad_s = transfer.speeds.map((w,i)=>Math.max(speeds[i],Math.abs(w)));
          if (palmState.palms.some(p=>p.wrist_error_m > .00001)) info.unresolved = true;
        }
        const arm = palmState.response.arm;
        if (arm) {
          info.limited_frames = (info.limited_frames ?? 0) + Number(arm.limited);
          info.peak_swivel_rad = Math.max(info.peak_swivel_rad ?? 0, Math.abs(arm.swivel_rad));
          info.max_impulse_ns = Math.max(info.max_impulse_ns ?? 0, arm.impulse_x_ns[1]);
        }
        info.peak_force_n = Math.max(info.peak_force_n,palmState.response.force_n);
        palmState.palms.forEach((p,i) => {
          info.max_displacement_m[i] = Math.max(info.max_displacement_m[i],p.deformation.max_displacement_m);
        });
      }
      palms.max_palm_gap_m = Math.max(palms.max_palm_gap_m, palmState.palm_gap_m);
      palms.max_palm_lateral_offset_m = Math.max(palms.max_palm_lateral_offset_m, palmState.palm_lateral_offset_m);
      palms.max_axial_overlap_m = Math.max(palms.max_axial_overlap_m, palmState.axial_overlap_m);
      palms.peak_compression = Math.max(palms.peak_compression, palmState.compression);
    }
    const contacts = view.inspectCarry();
    if (anchors && contacts) {
      if (contacts.hand) anchors.hand_error_m = Math.max(anchors.hand_error_m, maxGap([contacts.hand]));
      anchors.support_error_m = Math.max(anchors.support_error_m, maxGap(contacts.supports));
    }
    const obb = new Map();
    for (const item of items) {
      item.node.updateMatrixWorld(true);
      obb.set(item.id, {
        solid: measure(item),
        near: clearance ? worldObb(THREE, OBB, item.box, item.node.matrixWorld, clearance / 2) : null,
      });
    }
    for (const pair of pairs) {
      const [a, b, contact, near, worst] = pair;
      const isPayloadPair = carry && (a.id === spec.physics_drop || b.id === spec.physics_drop);
      const actor = [a, b].find(item => item.id === carry?.actor);
      const cube = actor && (a === actor ? b : a);
      // The stationary payload touches its support on purpose before being lifted.
      if (isPayloadPair && !actor && seconds <= carry.walk_at) continue;
      const A = obb.get(a.id), B = obb.get(b.id);
      // Both are bounding volumes, so a real overlap needs both to overlap: the oriented box is tight along
      // the object's axes, the world box (posed meshes) is tight along X/Y/Z. Either one alone over-reports.
      const solid = A.solid.intersectsOBB(B.solid)
        && worldBox.setFromObject(a.node, a.posed).intersectsBox(otherBox.setFromObject(b.node, b.posed));
      // For the studio carry, confirm overlap against skinned vertices and the cube's rigid volume.
      // The handle is a grip target above that volume.
      if (solid && (!actor || carryPenetration(actor.node, cube.node) > .002)) {
        contact.push(frame);
        worldBox.intersect(otherBox).getSize(size);
        const volume = size.x * size.y * size.z;
        if (volume > worst.volume) Object.assign(worst, { volume, frame, depth: [size.x, size.z].map((v) => +v.toFixed(2)) });
      } else if (A.near && A.near.intersectsOBB(B.near)
          && !(actor && isPayloadPair && seconds >= carry.reach_at && seconds <= carry.release_at + .48)) {
        near.push(frame);
      }
    }
    const current = { source: view.getCameraPose().source_frame, obb };
    if (previous) auditWindow(frame, previous, current);
    previous = current;
  }
  const report = { fps, frames, clearance, checked: items.map((item) => item.id), contacts: [], near_misses: [],
    between_frames: betweenFrames.sort((a, b) => a.screen_frame - b.screen_frame), between_frames_sample_hz: auditHz };
  for (const [a, b, contact, near, worst] of pairs) {
    for (const run of intervals(contact, fps)) {
      const inside = worst.frame >= run.start_frame && worst.frame <= run.end_frame;
      report.contacts.push({ a: a.id, b: b.id, ...run,
        ...(inside ? { worst_frame: worst.frame, worst_seconds: +((worst.frame - 1) / fps).toFixed(3), overlap_m: worst.depth } : {}) });
    }
    for (const run of intervals(near, fps)) report.near_misses.push({ a: a.id, b: b.id, ...run });
  }
  if (interaction) {
    // A pressure peak can fall entirely between video frames. Include the
    // source samples only for the full take, never events outside a cut.
    const pair = spec.body_interaction;
    if (interaction.multicontact) {
      const stats = interaction.multicontact;
      const hz = pair.track.tick_hz;
      const times = pair.captured_seconds;
      const start = times ? Math.min(...times) : 0;
      const end = times ? Math.max(...times) : Infinity;
      const visible = tick => pair.at + tick / hz >= start - 1e-8 && pair.at + tick / hz <= end + 1e-8;
      stats.events = (pair.track.events ?? []).filter(e => visible(e.tick));
      stats.max_patches = 0;
      stats.peak_simultaneous = stats.max_active;
      for (const [i, sample] of pair.track.samples.entries()) {
        if (!visible(i * hz / pair.track.sample_hz)) continue;
        const active = (sample.contacts ?? []).filter(c=>c.force_n>0);
        stats.peak_simultaneous = Math.max(stats.peak_simultaneous, active.length);
        stats.max_patches = Math.max(stats.max_patches, new Set(active.map(c=>c.patch_id ?? c.id)).size);
      }
    }
    if (!pair.captured_seconds) {
      const metrics = pair.track.metrics ?? {};
      if (metrics.max_joint_drift_m != null || !pair.locomotion)
        interaction.max_joint_drift_m = metrics.max_joint_drift_m ?? 0;
      if (pair.locomotion) {
        // Full-take peaks can occur between playback samples. Never copy
        // them into a cut whose source interval may exclude the impact.
        if (Number.isFinite(metrics.max_floor_m)) interaction.solver_floor_m = metrics.max_floor_m;
        if (Number.isFinite(metrics.entry_floor_m) && (!metrics.hybrid || pair.track.events.some(e=>e.kind==='physics_start')))
          interaction.entry_floor_m = metrics.entry_floor_m;
        if (metrics.max_floor_at) interaction.solver_floor_at = metrics.max_floor_at;
        if (Number.isFinite(metrics.max_contact_force_n))
          interaction.solver_peak_force_n = metrics.max_contact_force_n;
        interaction.motion_metrics = metrics.actors ?? {};
        const slips = pair.actors.map(id => interaction.motion_metrics[id]?.worst_stance_slip_m);
        if (slips.length && slips.every(Number.isFinite)) interaction.max_stance_slip_m = Math.max(...slips);
      }
      interaction.max_penetration_m = Math.max(interaction.max_penetration_m, metrics.max_penetration_m ?? 0);
      for (const sample of pair.track.samples) {
        interaction.peak_force_n = Math.max(interaction.peak_force_n, sample.force_n);
        interaction.peak_impulse_ns = Math.max(interaction.peak_impulse_ns, sample.impulse_ns ?? 0);
        interaction.max_penetration_m = Math.max(interaction.max_penetration_m, sample.penetration_m ?? 0);
      }
    }
    if (pair.locomotion) {
      interaction.locomotion = true;
      interaction.motion_review = motionReview(pair, spec.animation);
      const times = pair.captured_seconds;
      const first = times ? Math.min(...times) : 0;
      const last = times ? Math.max(...times) : Infinity;
      interaction.events = pair.track.events.filter(event => {
        const t = pair.at + event.tick / pair.track.tick_hz;
        return t >= first - 1e-8 && t <= last + 1e-8;
      });
    }
    if (pair.multicontact && !pair.locomotion) interaction.motion_review = motionReview(pair, spec.animation);
    report.body_interaction = interaction;
  }
  if(spec.fall) report.floor_contact=floor;
  if (anchors) report.carry_anchors = anchors;
  if (spec.soft_contact) {
    const {captured_seconds, touch, release} = spec.soft_contact;
    if (captured_seconds) palms.contact_expected = captured_seconds.some(t => t >= touch && t <= release);
    if (spec.soft_contact.palm_stiffness) {
      const {start, end} = spec.soft_contact;
      palms.short_phases = [];
      if (touch-start < .25) palms.short_phases.push('approach');
      if (end-release < .25) palms.short_phases.push('separate');
    }
    report.soft_contact = palms;
  }
  report.contacts.sort((x, y) => x.start_frame - y.start_frame);
  report.near_misses.sort((x, y) => x.start_frame - y.start_frame);
  process.stdout.write(JSON.stringify(report));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
