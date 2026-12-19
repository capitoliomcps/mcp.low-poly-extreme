import { readGestureFrame } from './gesture-visibility.js';
import { continuedPoseEvents } from './transport-clock.js';
import { inspectionPasses } from './inspection-passes.js';
import * as THREE from 'three';
import { pairView } from './pair-view.js';
import { locomotionView } from './locomotion-view.js';
import { floorContact } from './floor-contact.js';
import { SEGMENTS, applySegmentPoses } from './body-segments.js';
import { captureBodyState, restoreBodyState } from './body-state.js';
import { carryHandle, carryPose } from './carry-motion.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { buildCinematicCity, buildScaffolding } from './city.js';
import { buildRider, buildStandingActor, buildSeatedActor, buildAnimatedActor } from './rider.js';
import { seatPlayer } from './seat-exit.js';
import { constrainedActors, usesClips, seatBinding } from './actor-mode.js';
import { buildLibraryVehicle } from './library-vehicles.js';
import { buildCar, buildHeavyVehicle, buildMotorcycle, MOTORCYCLE_MOUNTS } from './vehicles.js';
import { applyAppearance, neutralColor } from './appearance.js';
import { sampleGroundPath } from './ground-path.js';
import { prepareRedirects, sampleRedirect } from './route-redirect.js';
import { correctedPosition, motionHeadingOffset, prepareMotionOffsets, sourceFrameAt, wheelDistanceOffset } from './motion-offsets.js';
import { actingPlayer } from './ual-acting.js';
import { resolveDirectedClip, createMannequin, seatClips } from './universal-characters.js';
import { directedSampler, performanceFrame, validateDirection, worldFrame } from './directed-state.js';
import { walkingPhase } from './walking.js';
import { buildVegetation } from './vegetation.js';
import { createChoreography, installArticulations } from './choreography.js';
import { createDepthPass, createClayPreview } from './depth.js';
import { addScenery, finishMannequin } from './scenery.js';
import { authoredLighting, cameraMove, worldLighting } from './photography.js';
import { simulateFlight, flightStateAt, flightAnchor } from './flight.js';
import { contactTime, createSoftContact } from './soft-contact.js';

const TO_RADIANS = Math.PI / 180;
const DEFAULT_PALETTE = {
  terrain: '#98938a', foliage: '#626c61', accent: '#a75036', water: '#507481',
};

function vector([x, y, z]) {
  return new THREE.Vector3(x, z, -y);
}

function rotateObject(object, { pitch = 0, roll = 0, rotation_z = 0 }) {
  object.rotation.set(roll * TO_RADIANS, rotation_z * TO_RADIANS, pitch * TO_RADIANS, 'YZX');
}

function addMeshParts(parent, parts, fallbackColor) {
  for (const [partIndex, part] of parts.entries()) {
    const positions = [];
    const vertices = part.vertices.map(([x, y, z]) => [x, z, -y]);
    for (const face of part.faces) {
      for (let index = 1; index + 1 < face.length; index += 1) {
        positions.push(...vertices[face[0]], ...vertices[face[index]], ...vertices[face[index + 1]]);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    const material = new THREE.MeshStandardMaterial({
      color: part.color ?? fallbackColor,
      roughness: part.roughness ?? 0.78,
      metalness: part.metalness ?? 0,
      emissive: part.emissive ?? '#000000',
      emissiveIntensity: part.emissive_strength ?? 0,
      flatShading: true,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.userData.partIndex = partIndex;
    mesh.userData.depthRole = part.depth_role ?? 'surface';
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
  }
}

function randomFor(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeKit(palette, carryActor, constrained) {
  const materials = new Map();
  const geometries = new Map();

  function add(parent, key, makeGeometry, color, location, castShadow = true) {
    if (!materials.has(color)) {
      materials.set(color, new THREE.MeshStandardMaterial({ color, flatShading: true }));
    }
    if (!geometries.has(key)) geometries.set(key, makeGeometry());
    const object = new THREE.Mesh(geometries.get(key), materials.get(color));
    object.position.copy(vector(location));
    object.castShadow = castShadow;
    object.receiveShadow = true;
    parent.add(object);
    return object;
  }

  function box(parent, color, location, [x, y, z], castShadow) {
    const object = add(parent, 'box', () => new THREE.BoxGeometry(), color, location, castShadow);
    object.scale.set(x, z, y);
    return object;
  }

  function taper(parent, color, location, top, bottom, height, sides = 8) {
    const key = ['taper', top, bottom, height, sides].join('/');
    return add(parent, key, () => new THREE.CylinderGeometry(top, bottom, height, sides), color, location);
  }

  function polyhedron(parent, color, location, [x, y, z], detail = 0) {
    const object = add(parent, 'icosahedron/' + detail, () => new THREE.IcosahedronGeometry(0.5, detail), color, location);
    object.scale.set(x, z, y);
    return object;
  }

  function tree(parent, color) {
    taper(parent, '#695748', [0, 0, 0.65], 0.11, 0.17, 1.3, 6);
    taper(parent, color ?? palette.foliage, [0, 0, 1.22], 0.06, 0.65, 1.1, 6);
    taper(parent, color ?? palette.foliage, [0, 0, 1.82], 0, 0.49, 1.25, 6);
  }

  function house(parent, color) {
    box(parent, color ?? '#cbb9a5', [0, 0, 0.69], [1.75, 1.48, 1.38]);
    add(parent, 'roof', () => {
      const shape = new THREE.Shape();
      shape.moveTo(-0.99, 0);
      shape.lineTo(0.99, 0);
      shape.lineTo(0, 0.74);
      shape.closePath();
      return new THREE.ExtrudeGeometry(shape, { depth: 1.66, bevelEnabled: false }).translate(0, 0, -0.83);
    }, palette.accent, [0, 0, 1.38]);
    box(parent, '#685f56', [0.23, -0.744, 0.35], [0.36, 0.045, 0.7]);
    box(parent, '#817d74', [-0.49, -0.75, 0.83], [0.35, 0.045, 0.35]);
    box(parent, '#9f8d7a', [-0.45, 0.3, 1.91], [0.18, 0.24, 0.55]);
  }

  const assets = {
    cube: (parent, color) => box(parent, color ?? palette.terrain, [0, 0, 0.5], [1, 1, 1]),
    sphere: (parent, color) => polyhedron(parent, color ?? palette.accent, [0, 0, 0.5], [1, 1, 1], 1),
    cylinder: (parent, color) => taper(parent, color ?? palette.terrain, [0, 0, 0.5], 0.5, 0.5, 1),
    cone: (parent, color) => taper(parent, color ?? palette.accent, [0, 0, 0.5], 0, 0.5, 1),
    rock: (parent, color) => polyhedron(parent, color ?? '#8a8174', [0, 0, 0.32], [1.24, 0.87, 0.74]),
    water: (parent, color) => box(parent, color ?? palette.water, [0, 0, -0.03], [1, 1, 0.06], false),
    ground: (parent, color) => box(parent, color ?? palette.terrain, [0, 0, -0.08], [1, 1, 0.16], false),
    pillar: (parent, color) => taper(parent, color ?? palette.terrain, [0, 0, 0.95], 0.29, 0.37, 1.9, 6),
    tree: (parent, color, entry) => entry.vegetation ? parent.add(buildVegetation(entry.vegetation, color ?? palette.foliage)) : tree(parent, color), house,
    mesh: (parent, color, entry) => addMeshParts(parent, entry.parts, color ?? palette.terrain),
    car: (parent, color, entry) => parent.add(buildCar(color ?? (entry.variant === 'taxi' ? undefined : palette.accent), entry.variant)),
    library_vehicle: (parent, _color, entry) => parent.add(buildLibraryVehicle(entry.library_asset)),
    bus: (parent, color) => parent.add(buildHeavyVehicle('bus', color)),
    truck: (parent, color, entry) => parent.add(buildHeavyVehicle('truck', color, entry.variant)),
    scaffolding: (parent, color) => parent.add(buildScaffolding(color)),
    actor: (parent, color, entry) => parent.add(
      entry.actor?.seat_exit ? createMannequin(entry.actor.color ?? color, entry.actor.model) :
      usesClips(entry, constrained)
        ? buildAnimatedActor(entry.actor?.model ?? 'universal_pro', entry.actor?.color ?? color,
          entry.actor?.motion)
        : ['seated', 'driving'].includes(entry.actor?.pose)
        ? buildSeatedActor(entry.actor.model ?? 'universal_pro', entry.actor.color ?? color ?? undefined, entry.actor.pose === 'driving', entry.actor.seated_action)
        : buildStandingActor(entry.actor?.model ?? 'universal_pro', entry.actor?.color ?? color ?? undefined, entry.id === carryActor)),
    motorcycle: (parent, color, entry) => {
      parent.add(buildMotorcycle(color, entry.variant));
      if (entry.rider) parent.add(buildRider(entry.rider.model ?? 'universal_pro', MOTORCYCLE_MOUNTS, entry.rider.color ?? undefined));
    },
  };

  function place(parent, entry) {
    const { kind, id, location = [0, 0, 0], scale = [1, 1, 1], color } = entry;
    const asset = Object.hasOwn(assets, kind) ? assets[kind] : undefined;
    if (!asset) throw new Error('Unknown low-poly asset: ' + kind);
    const group = new THREE.Group();
    const [x, y, z] = scale;
    group.name = id ?? kind;
    group.position.copy(vector(location));
    rotateObject(group, entry);
    group.scale.set(x, z, y);
    asset(group, color, entry);
    const finish = entry.actor?.finish ?? entry.rider?.finish;
    if (finish) finishMannequin(group, finish);
    installArticulations(group, entry);
    parent.add(group);
    return group;
  }

  return { box, place, taper };
}

function coastalVillage(scene, kit, palette, random) {
  const { box, place, taper } = kit;
  box(scene, palette.water, [0, 0, -0.39], [95, 95, 0.3], false);
  const shore = taper(scene, '#b5a28b', [0, 0, -0.43], 1, 0.86, 0.9, 11);
  shore.scale.set(7.5, 1, 5.2);
  const grass = taper(scene, palette.terrain, [0, 0, -0.019], 1, 1, 0.12, 11);
  grass.scale.set(6.7, 1, 4.25);
  for (let i = 0; i < 13; i += 1) {
    const angle = 2 * Math.PI * i / 13;
    const radius = 0.79 + 0.16 * random();
    place(scene, {
      kind: 'rock', location: [6.9 * radius * Math.cos(angle), 4.65 * radius * Math.sin(angle), -0.09],
      scale: [0.45 + random(), 0.6, 0.35 + random() * 0.8], rotation_z: 360 * random(),
    });
  }
  for (const [x, y, rotation_z] of [[-2.9, 0.8, -16], [-0.4, 1.64, 14], [2.1, 0.76, 5], [0.7, -1.36, -13]]) {
    place(scene, { kind: 'house', location: [x, y, 0.05], rotation_z });
  }
  for (const [x, y] of [[-4.4, 0.9], [-3.8, -2.2], [2.7, 2.35], [3.6, 1.65], [3.7, -1.8], [-1.8, 2.66]]) {
    const size = 0.65 + random() * 0.5;
    place(scene, { kind: 'tree', location: [x, y, 0.05], scale: [size, size, size], rotation_z: random() * 60 });
  }
  box(scene, '#827466', [4.27, -2.96, -0.06], [1.15, 3.35, 0.22]);
  for (const x of [3.8, 4.72]) {
    for (const y of [-2.05, -3.27, -4.51]) {
      taper(scene, '#73695e', [x, y, -0.13], 0.094, 0.106, 0.72, 5);
    }
  }
}

function lightScene(scene, lighting, appearance, skyColor, fogDensity) {
  const styles = {
    clay: { sky: '#b7b5ac', ambient: 1.74, color: '#fff0d7', sun: 2.15, position: [8, -13, 17], fog: 0.01 },
    golden_hour: { sky: '#bfaa9e', ambient: 1.35, color: '#ffd0a0', sun: 2.7, position: [13, -16, 7], fog: 0.013 },
    overcast: { sky: '#abb2b9', ambient: 2.35, color: '#e0ecf7', sun: 0.85, position: [7, -11, 20], fog: 0.014 },
    cinematic: {
      sky: '#afb5ba', ground: '#85838a', ambient: 2.25, color: '#fff8ed', sun: 2.95,
      position: [6, -11, 16], fog: 0.0105, rim: '#d5e1ed',
    },
  };
  const style = styles[lighting] ?? styles.clay;
  const sky = skyColor ?? style.sky;
  scene.background = new THREE.Color(sky);
  scene.fog = new THREE.FogExp2(sky, fogDensity ?? style.fog);
  scene.add(new THREE.HemisphereLight(sky, style.ground ?? '#76685a', style.ambient));
  const sunlight = new THREE.DirectionalLight(style.color, style.sun);
  sunlight.position.copy(vector(style.position));
  sunlight.castShadow = true;
  sunlight.shadow.mapSize.set(2048, 2048);
  Object.assign(sunlight.shadow.camera, {
    left: -20, right: 20, bottom: -20, top: 20, near: 0.3, far: 65,
  });
  sunlight.shadow.bias = -0.00016;
  sunlight.shadow.normalBias = 0.045;
  sunlight.shadow.radius = 3;
  scene.add(sunlight, sunlight.target);
  if (style.rim) {
    const rim = new THREE.DirectionalLight(style.rim, 0.65);
    rim.position.copy(vector([-3, 7, 5]));
    scene.add(rim);
  }
  if (appearance === 'clay') {
    neutralColor(scene.background);
    neutralColor(scene.fog.color);
    scene.traverse((object) => {
      if (!object.isLight) return;
      neutralColor(object.color);
      if (object.groundColor) neutralColor(object.groundColor);
    });
  }
  return { sunlight, offset: vector(style.position) };
}

function prepareTrack(initial, keyframes = []) {
  const byFrame = new Map([[1, initial]]);
  for (const entry of keyframes) {
    const changes = Object.fromEntries(Object.entries(entry).filter(([, value]) => value != null));
    byFrame.set(entry.frame, { ...byFrame.get(entry.frame), ...changes });
  }
  let current = initial;
  return [...byFrame.keys()].sort((a, b) => a - b).map((frame) => {
    current = { ...current, ...byFrame.get(frame), frame };
    return current;
  });
}

function smoothValue(track, low, high, read, amount) {
  const previous = track[low];
  const next = track[high];
  const start = read(previous);
  const end = read(next);
  const duration = next.frame - previous.frame;
  const slope = (end - start) / duration;
  function tangent(neighborSlope) {
    return slope * neighborSlope > 0 ? 2 * slope * neighborSlope / (slope + neighborSlope) : 0;
  }
  const before = track[low - 1];
  const after = track[high + 1];
  const left = before ? tangent((start - read(before)) / (previous.frame - before.frame)) : slope;
  const right = after ? tangent((read(after) - end) / (after.frame - next.frame)) : slope;
  const t2 = amount * amount;
  const t3 = t2 * amount;
  return (2 * t3 - 3 * t2 + 1) * start + (t3 - 2 * t2 + amount) * left * duration
    + (-2 * t3 + 3 * t2) * end + (t3 - t2) * right * duration;
}

function frameAt(track, frame, interpolateSmoothly = false) {
  let low = 0;
  let high = track.length - 1;
  if (frame <= track[low].frame) return track[low];
  if (frame >= track[high].frame) return track[high];
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (track[middle].frame > frame) high = middle;
    else low = middle;
  }
  const previous = track[low];
  const next = track[high];
  const amount = (frame - previous.frame) / (next.frame - previous.frame);
  const result = {};
  for (const [key, start] of Object.entries(previous)) {
    const interpolate = (read) => interpolateSmoothly
      ? smoothValue(track, low, high, read, amount)
      : THREE.MathUtils.lerp(read(previous), read(next), amount);
    result[key] = Array.isArray(start) ? start.map((_, index) => interpolate((pose) => pose[key][index]))
      : interpolate((pose) => pose[key]);
  }
  return result;
}

function defaultCamera(preset, objects) {
  if (preset === 'urban_street') {
    const subject = objects[0]?.position ?? new THREE.Vector3();
    return {
      location: [subject.x - 7, THREE.MathUtils.clamp(-subject.z + 2.3, -3.8, 3.8), 3.15],
      target: [subject.x + 0.9, -subject.z, subject.y + 0.82],
      lens: 31,
    };
  }
  if (preset === 'coastal_village') {
    return { location: [14, -17, 13], target: [0, 0, 0.6], lens: 39 };
  }
  const bounds = new THREE.Box3();
  for (const object of objects) bounds.expandByObject(object);
  const center = bounds.isEmpty() ? new THREE.Vector3(0, 0.6, 0) : bounds.getCenter(new THREE.Vector3());
  const size = Math.max(2.5, bounds.getSize(new THREE.Vector3()).length());
  return {
    location: [center.x + size, -center.z - size * 1.45, center.y + size * 0.93],
    target: [center.x, -center.z, center.y],
    lens: 36,
  };
}

export function buildScene(spec, constrained = constrainedActors(spec), isolateSkins = false, captureWorld) {
  // A build owns its dependency snapshot (including clocks, events and UAL rigs).
  // Only the route editor can replace a directed trajectory within that revision.
  if (spec.direction != null) spec = structuredClone(spec);
  const seat = seatBinding(spec);
  const directed = spec.direction == null ? null : validateDirection(spec);
  const cut = spec.direction?.continuation;
  const samplers = new Map(), directedStates = new Map();
  const counts = { world: 0, actors: 0, cameras: 0 };
  let revision = 0, evaluated;
  const scene = new THREE.Scene();
  const palette = { ...DEFAULT_PALETTE };
  for (const key of Object.keys(palette)) {
    palette[key] = spec.palette?.[key] ?? palette[key];
  }
  const random = randomFor(spec.seed ?? 0);
  const kit = makeKit(palette, spec.physics_carry?.actor, constrained);
  const appearance = spec.appearance ?? 'color';
  const rig = spec.light_rig ? authoredLighting(scene, spec.light_rig, appearance)
    : worldLighting(scene, spec.lighting, appearance);
  const legacy = rig ? null : lightScene(scene, spec.lighting, appearance, spec.sky_color, spec.fog_density);
  const environment = new THREE.Group();
  environment.name = 'Cenário';
  environment.userData.lowPolyEnvironment = true;
  scene.add(environment);
  let flightFloor;
  if (spec.preset === 'urban_street') {
    buildCinematicCity(environment, palette, spec.seed ?? 0);
  } else if (spec.preset === 'coastal_village') {
    coastalVillage(environment, kit, palette, random);
  } else {
    const controlled = spec.flight?.model === 'flight-2';
    const floorSize = controlled ? 512 : spec.flight ? 40000 : 130;
    const floor = kit.box(environment, palette.terrain, [0, 0, spec.physics_drop || spec.flight ? -0.1 : -0.11], [floorSize, floorSize, 0.2], false);
    if (controlled) flightFloor = floor;
  }
  if (spec.scenery) addScenery(environment, spec.scenery, rotateObject);
  applyAppearance(environment, appearance);

  const objects = [];
  // Animated objects by id. A record is rebuilt when a path is previewed (setGroundPath below).
  const animated = new Map();
  const placed = new Map();

  function animateObject(entry, object, groundRoute, useRedirects = true) {
    if (directed?.has(entry.id)) {
      const track = prepareTrack({ location: entry.location ?? [0, 0, 0], rotation_z: entry.rotation_z ?? 0,
        pitch: entry.pitch ?? 0, roll: entry.roll ?? 0 }, entry.keyframes);
      const sample = directedSampler(spec, entry, directed.get(entry.id), groundRoute, track, frameAt);
      const walker = entry.actor?.seat_exit ? object.children[0] : object.children.find(child => child.userData.updateWalk);
      const score = directed.get(entry.id).score;
      const act = score && actingPlayer(walker, score, entry.actor?.model, resolveDirectedClip, placed);
      samplers.set(entry.id, { object, walker, sample, act });
      return null;
    }
    // Bézier routes are sampled by arc length in ground-path.js; linear routes keep the original code below.
    const groundCurve = groundRoute?.interpolation === 'bezier' ? groundRoute : undefined;
    let groundTrack = groundRoute && !groundCurve ? groundRoute.keyframes : undefined;
    if (!(entry.keyframes?.length || groundTrack || groundCurve || Object.hasOwn(spec.vehicle_resume ?? {}, entry.id))) return null;
    const track = prepareTrack({
      location: entry.location ?? [0, 0, 0],
      rotation_z: entry.rotation_z ?? 0,
      pitch: entry.pitch ?? 0,
      roll: entry.roll ?? 0,
    }, entry.keyframes);
    const smooth = entry.interpolation === 'smooth';
    const axles = object.children.flatMap((child) => child.userData.axles ?? []);
    if (axles.length && groundTrack) {
      let travelled = 0;
      groundTrack = groundTrack.map((point, index, path) => {
        const previous = path[index - 1];
        if (previous) {
          const heading = frameAt(track, (previous.frame + point.frame) / 2, smooth).rotation_z * TO_RADIANS;
          travelled += (point.position[0] - previous.position[0]) * Math.cos(heading)
            + (point.position[1] - previous.position[1]) * Math.sin(heading);
        }
        return { ...point, travelled };
      });
    } else if (axles.length) {
      let travelled = entry.initial_wheel_distance ?? 0;
      track.forEach((pose, index) => {
        const previous = track[index - 1];
        if (previous) {
          const dx = pose.location[0] - previous.location[0];
          const dy = pose.location[1] - previous.location[1];
          const heading = (pose.rotation_z + previous.rotation_z) * TO_RADIANS / 2;
          travelled += dx * Math.cos(heading) + dy * Math.sin(heading);
        }
        pose.travelled = travelled;
      });
    }
    const walker = entry.kind === 'actor' ? object.children.find(child => child.userData.updateWalk) : null;
    let walkTrack;
    if (walker && !groundCurve) {
      let travelled = 0;
      walkTrack = (groundTrack ?? track).map((pose, index, list) => {
        const point = pose.position ?? pose.location;
        const previous = list[index - 1];
        const before = previous && (previous.position ?? previous.location);
        if (before) travelled += Math.hypot(point[0] - before[0], point[1] - before[1]);
        return { frame: pose.frame, travelled };
      });
    }
    const groundAt = frame => groundCurve ? sampleGroundPath(groundCurve, frame) : groundTrack ? frameAt(groundTrack, frame) : null;
    const redirects = prepareRedirects(useRedirects ? (spec.route_redirects?.[entry.id] ?? []) : [], frame => {
      const pose = frameAt(track, frame, smooth);
      const ground = groundAt(frame);
      return { position: ground?.position ?? pose.location.slice(0, 2), yaw: pose.rotation_z * TO_RADIANS,
        distance: ground?.travelled ?? pose.travelled ?? 0 };
    });
    return { entry, object, track, axles, smooth, groundCurve, groundAt, redirects, walker, walkTrack, phase: walkingPhase(entry.id) };
  }

  for (const entry of spec.objects ?? []) {
    const object = kit.place(scene, entry);
    if (spec.physics_carry && entry.id === spec.physics_drop) {
      const [width, depth, height] = entry.scale;
      const { offset, span, rise, thickness } = carryHandle(entry);
      const x = offset[0] / width;
      const y = -offset[2] / depth;
      const crossbar = span / depth;
      const color = '#2f2a24';
      kit.box(object, color, [x, y, 1 + rise / height], [thickness / width, crossbar, thickness / height]);
      for (const side of [-1, 1]) {
        kit.box(object, color, [x, y + side * (crossbar - thickness / depth) / 2, 1 + rise / (2 * height)],
          [thickness / width, thickness / depth, rise / height]);
      }
    }
    applyAppearance(object, entry.appearance ?? appearance);
    objects.push(object);
    placed.set(entry.id, { entry, object });
    const pathKey = entry.id === 'camera' ? 'object:camera' : entry.id;
    const record = animateObject(entry, object,
      Object.hasOwn(spec.ground_paths ?? {}, pathKey) ? spec.ground_paths[pathKey] : undefined);
    if (record) animated.set(entry.id, record);
  }
  const dropObject = placed.get(spec.physics_drop);
  const carry = spec.physics_carry;
  const carrier = placed.get(carry?.actor);
  const carrierRig = carrier?.object.children.find(child => child.userData.updateCarry);
  let dropTrack = spec.physics_poses;
  let dropOffset = [0, 0, 0];
  const dropRotation = new THREE.Quaternion();
  const dropCenter = new THREE.Vector3();
  const dropPivot = new THREE.Vector3();

  function drawDrop(sourceFrame) {
    if (!dropObject) return;
    const { entry, object } = dropObject;
    const seconds = (sourceFrame - 1) / fps;
    if (carry && carrierRig) {
      const pose = carryPose(carry, carrier.entry, entry, seconds);
      carrier.object.position.x = carrier.entry.location[0] + pose.distance;
      carrierRig.userData.updateCarry(carry, pose, carrier.entry, entry, seconds);
      if (seconds < carry.release_at) {
        object.quaternion.identity();
        object.position.fromArray(pose.center);
        object.position.y -= entry.scale[2] / 2;
        return;
      }
    }
    if (!dropTrack) return;
    const { hz, poses } = dropTrack;
    const tick = THREE.MathUtils.clamp((seconds - (dropTrack.release_seconds ?? 0)) * hz, 0, poses.length - 1);
    const first = poses[Math.floor(tick)];
    const second = poses[Math.ceil(tick)];
    const mix = tick % 1;
    object.quaternion.set(first[3], first[4], first[5], first[6]);
    dropRotation.set(second[3], second[4], second[5], second[6]);
    object.quaternion.slerp(dropRotation, mix);
    dropCenter.set(
      THREE.MathUtils.lerp(first[0], second[0], mix) + dropOffset[0],
      THREE.MathUtils.lerp(first[1], second[1], mix) + dropOffset[2],
      THREE.MathUtils.lerp(first[2], second[2], mix) - dropOffset[1],
    );
    dropPivot.set(0, entry.scale[2] / 2, 0).applyQuaternion(object.quaternion);
    object.position.copy(dropCenter).sub(dropPivot);
  }
  const [width, height] = [spec.width ?? 1280, spec.height ?? 720];
  const camera = new THREE.PerspectiveCamera(45, width / height, 0.06, 210);
  const cameraKey = spec.active_camera ? 'camera:' + spec.active_camera : 'camera';
  const defaults = defaultCamera(spec.preset, objects);
  const cameras = new Map();
  function prepareCamera(key, selected) {
    const { keyframes, interpolation, id, name, event_move, ...base } = selected ?? {};
    // Only event cameras opt into the schema's lens default for raw scenes.
    if (event_move && base.lens === undefined) base.lens = 32;
    const track = prepareTrack({ ...defaults, roll: 0, focus_distance: 0, depth_of_field: 0, ...base }, keyframes);
    const orbit = keyframes?.length ? 0 : (spec.animation?.camera_orbit ?? 0) * TO_RADIANS;
    const move = cameraMove(spec, key, selected);
    cameras.set(key, { track, orbit, interpolation, move, ...routeCamera(spec.ground_paths?.[key]) });
  }
  prepareCamera('camera', spec.camera);
  for (const item of spec.cameras ?? []) {
    if (directed || item.event_move || item.id === spec.active_camera) prepareCamera('camera:' + item.id, item);
  }
  if (!cameras.has(cameraKey)) cameras.set(cameraKey, cameras.get('camera'));
  const frames = spec.animation?.frames ?? 1;
  const fps = spec.animation?.fps ?? 24;
  const speedWindows = spec.animation?.speed_windows ?? [];
  const exitPlayer = seat && seatPlayer(placed, seat, fps, seatClips());
  const flying = placed.get(spec.flight?.object_id);
  const flight = flying ? simulateFlight(spec.flight, flying.entry.location ?? [0, 0, 0],
    (sourceFrameAt(frames, fps, speedWindows) - 1) / fps, flying.entry.rotation_z ?? 0) : null;
  let flightExtents;
  if (flight?.controlled) {
    const { object, entry } = flying;
    rotateObject(object, {});
    const { min, max } = new THREE.Box3().setFromObject(object);
    flightExtents = [
      Math.max(Math.abs(min.x - object.position.x), Math.abs(max.x - object.position.x)),
      Math.max(Math.abs(min.z - object.position.z), Math.abs(max.z - object.position.z)),
    ];
    rotateObject(object, entry);
  }
  // Contact solvers retain the attributes they deform. Never replace them afterwards.
  if (isolateSkins) {
    // SkeletonUtils clones the bones but shares the provider's geometry.
    // A renderer subscribes to geometry disposal. Keep those subscriptions
    // local to this view, even when a second monitor uses the same UAL body.
    const localSkins = new Map();
    scene.traverse(node => {
      if (!node.isSkinnedMesh) return;
      if (!localSkins.has(node.geometry)) localSkins.set(node.geometry, node.geometry.clone());
      node.geometry = localSkins.get(node.geometry);
    });
  }
  const applySoftContact = createSoftContact(spec.soft_contact, placed);
  const isLocomotion = Boolean(spec.body_interaction?.locomotion || spec.body_interaction?.track?.schema === 2);
  const drawLocomotion = isLocomotion ? locomotionView(spec.body_interaction, placed, fps) : null;
  const locomotionActors = new Set(drawLocomotion ? (spec.body_interaction?.actors ?? []) : []);
  const drawPair = isLocomotion ? null : pairView(spec.body_interaction, placed, fps);
  let pairState;
  const fall = spec.fall;
  const falling = fall?.track && placed.get(fall.actor).object;
  const restBody = falling && captureBodyState(falling);
  const floorPatch=falling && floorContact(falling);
  let fallState;
  function drawFall(frame) {
    const t = contactTime(fall,frame,fps)-fall.at;
    fallState = {phase:'gait',seconds:t};
    if(t<0)return;
    const {walk,frames:poses}=fall.track;
    const walker=falling.children.find(c=>c.userData.updateWalk);
    walker.userData.updateWalk(walk[0],walkingPhase(fall.actor),walk[1],placed.get(fall.actor).entry.actor.gait??'walk',fall.at);
    const tick=Math.min(poses.length-1,t*60), a=poses[Math.floor(tick)], b=poses[Math.ceil(tick)], u=tick%1;
    const segments=SEGMENTS.map(({name},i)=>{
      const k=i*7;
      const position=new THREE.Vector3().fromArray(a,k).lerp(new THREE.Vector3().fromArray(b,k),u);
      const quaternion=new THREE.Quaternion().fromArray(a,k+3).normalize().slerp(new THREE.Quaternion().fromArray(b,k+3).normalize(),u);
      return {name,position:position.toArray(),quaternion:quaternion.toArray()};
    });
    applySegmentPoses(falling, segments, poses[0]);
    fallState={phase:fall.track.outcome==='step'?'step':'dynamic',seconds:t,pelvis:segments[0].position,...floorPatch.solve()};
  }
  let softContactState;
  let flightState;
  const objectSpeedWindows = spec.object_speed_windows ?? {};
  const objectFrameAt = (id, source) => Object.hasOwn(objectSpeedWindows, id)
    ? sourceFrameAt(source, fps, objectSpeedWindows[id]) : source;
  const up = new THREE.Vector3(0, 1, 0);
  const choreography = createChoreography(spec, placed, cameraKey, directed);
  let cameraPose;
  function routeCamera(path) {
    const cameraCurve = path?.interpolation === 'bezier' ? path : undefined;
    const cameraRoute = cameraCurve ? undefined : path?.keyframes;
    const cameraAim = path?.aim === 'path' ? { yaw: (path.aim_yaw ?? 0) * TO_RADIANS, pitch: (path.aim_pitch ?? 0) * TO_RADIANS } : undefined;
    const cameraLift = Boolean(path?.keyframes?.some(key => key.height_offset));
    return { cameraPath: path, cameraCurve, cameraRoute, cameraAim, cameraLift };
  }

  const motion = new Map();
  const motionDrafts = new Map();
  const poseEvents = continuedPoseEvents(spec);
  const poseObjectIds = Object.keys(poseEvents);
  const poseDrafts = new Map();
  const publishedImpacts = spec.impact_poses;
  let impactDraft;
  const impactRotation = new THREE.Quaternion();
  const nextImpactRotation = new THREE.Quaternion();
  const impactAngles = new THREE.Euler();
  const vehicleDistances = new WeakMap();
  const roundSource = frame => Math.round(frame * 1e9) / 1e9;
  const sourceMoment = frame => roundSource(sourceFrameAt(frame, fps, speedWindows));

  function poseAt(id, at, draft) {
    const item = placed.get(id);
    if (!item) return null;
    const event = poseEvents[id]?.findLast(event => event.at <= at);
    if (draft && draft.at <= at && (!event || draft.at >= event.at)) return draft;
    return event ?? { location: item.entry.location ?? [0, 0, 0], rotation_z: item.entry.rotation_z ?? 0 };
  }

  function setPoseDraft(id, pose) {
    const item = placed.get(id);
    if (directed || exitPlayer?.owns(id) || !item || animated.has(id) || motion.has(id)) return false;
    if (!pose) {
      poseDrafts.delete(id);
      if (!poseEvents[id]) setPropDraft(id, null);
      return true;
    }
    const { frame, location, rotation_z } = pose;
    if (pose.at === undefined && (!Number.isFinite(frame) || frame < 1 || frame > frames)) return false;
    const at = pose.at ?? sourceMoment(frame);
    if (!Number.isFinite(at) || at < 1 || at > sourceMoment(frames)
      || !Array.isArray(location) || location.length !== 3
      || !location.every(value => Number.isFinite(value) && Math.abs(value) <= 10_000)
      || !Number.isFinite(rotation_z) || Math.abs(rotation_z) > 3_600) return false;
    poseDrafts.set(id, { at, location: [...location], rotation_z });
    return true;
  }

  function impactSample(id, event, at, useDraft = false) {
    if (event?.at === undefined) return null;
    const track = (useDraft ? impactDraft : publishedImpacts)?.tracks?.[id]?.find(item => item.at === event.at);
    return sampleImpactTrack(track, at);
  }

  function sampleImpactTrack(track, at) {
    if (!track?.poses.length || at < track.at) return null;
    const tick = THREE.MathUtils.clamp((at - track.at) * track.hz / fps, 0, track.poses.length - 1);
    const index = Math.floor(tick);
    const next = Math.min(index + 1, track.poses.length - 1);
    return { before: track.poses[index], after: track.poses[next], fraction: tick - index, index, next };
  }

  function applyImpactSample(object, { before, after, fraction }) {
    object.position.set(
      THREE.MathUtils.lerp(before[0], after[0], fraction),
      THREE.MathUtils.lerp(before[1], after[1], fraction),
      THREE.MathUtils.lerp(before[2], after[2], fraction),
    );
    object.quaternion.set(before[3], before[4], before[5], before[6])
      .slerp(impactRotation.set(after[3], after[4], after[5], after[6]), fraction);
  }

  function vehicleWheelDistance(track, sample) {
    let distances = vehicleDistances.get(track);
    if (!distances) {
      distances = [0];
      for (let i = 1; i < track.poses.length; i++) {
        const [x, , z, qx, qy, qz, qw] = track.poses[i - 1];
        const [nextX, , nextZ] = track.poses[i];
        // Roll the wheels for forward travel; lateral skid does not add spin.
        const forwardX = 1 - 2 * (qy * qy + qz * qz);
        const forwardZ = 2 * (qx * qz - qy * qw);
        distances.push(distances[i - 1] + (nextX - x) * forwardX + (nextZ - z) * forwardZ);
      }
      vehicleDistances.set(track, distances);
    }
    return THREE.MathUtils.lerp(distances[sample.index], distances[sample.next], sample.fraction);
  }

  const wheelTravel = new Map();
  function drawVehicleImpacts(at) {

    const active = impactDraft ?? (poseDrafts.size ? undefined : publishedImpacts);
    for (const [id, track] of Object.entries(active?.vehicle_tracks ?? {})) {
      const record = animated.get(id);
      const sample = sampleImpactTrack(track, at);
      if (!record || !sample) continue;
      applyImpactSample(record.object, sample);
      if (!record.axles.length) continue;
      const incoming = sampleRedirect(record.redirects, track.at)?.distance ?? record.groundAt(track.at)?.travelled
        ?? frameAt(record.track, track.at, record.smooth).travelled ?? 0;
      const offsets = motion.get(id)?.offsets;
      const distance = (spec.vehicle_resume?.[id]?.wheel_distance ?? 0) + incoming + (offsets ? wheelDistanceOffset(offsets, track.at) : 0) + vehicleWheelDistance(track, sample);
      wheelTravel.set(id, distance);
      for (const axle of record.axles) axle.group.rotation[axle.axis ?? 'z'] = -distance / (axle.radius * record.object.scale.x);
    }
  }

  function drawPose(id, at) {
    const draft = poseDrafts.get(id);
    const pose = poseAt(id, at, draft);
    const sample = impactSample(id, pose, at, Boolean(impactDraft) || pose === draft);
    if (!sample) {
      setPropDraft(id, pose);
      return;
    }
    applyImpactSample(placed.get(id).object, sample);
  }

  function originalPosition(id, frame) {
    const item = placed.get(id);
    if (!item) return null;
    const record = animated.get(id);
    if (!record) return item.entry.location ?? [0, 0, 0];
    const pose = frameAt(record.track, frame, record.smooth);
    const ground = record.groundAt(frame);
    return ground ? [ground.position[0], ground.position[1], pose.location[2]] : pose.location;
  }

  function rebuildMotion(id) {
    let offsets = spec.motion_offsets?.[id] ?? [];
    const draft = motionDrafts.get(id);
    if (draft) {
      offsets = [...offsets.filter(item => item.start_frame !== draft.start_frame || item.end_frame !== draft.end_frame), draft]
        .sort((a, b) => a.start_frame - b.start_frame);
    }
    if (!offsets.length) {
      motion.delete(id);
      return;
    }
    const record = animated.get(id);
    const positionAt = frame => originalPosition(id, frame);
    const headingAt = record?.axles.length
      ? frame => frameAt(record.track, frame, record.smooth).rotation_z * TO_RADIANS : null;
    motion.set(id, { positionAt, offsets: prepareMotionOffsets(offsets, positionAt, headingAt) });
  }

  function setMotionDraft(id, correction) {
    if (directed || exitPlayer?.owns(id) || !placed.has(id)) return false;
    if (!correction) {
      motionDrafts.delete(id);
      rebuildMotion(id);
      if (!animated.has(id) && !motion.has(id)) setPropDraft(id, null);
      return true;
    }
    const { start_frame, end_frame, offset } = correction;
    if (!Number.isFinite(start_frame) || !Number.isFinite(end_frame) || start_frame < 1 || end_frame > frames
      || !Array.isArray(offset) || offset.length !== 2
      || !offset.every(value => Number.isFinite(value) && Math.abs(value) <= 1000)) return false;
    const start = Math.round(sourceFrameAt(start_frame, fps, speedWindows) * 1e9) / 1e9;
    const end = Math.round(sourceFrameAt(end_frame, fps, speedWindows) * 1e9) / 1e9;
    if (!(end - start > 2) || (spec.motion_offsets?.[id] ?? []).some(segment =>
      (segment.start_frame !== start || segment.end_frame !== end)
      && Math.max(start, segment.start_frame) < Math.min(end, segment.end_frame))) return false;
    motionDrafts.set(id, { start_frame: start, end_frame: end, offset: [...offset] });
    rebuildMotion(id);
    return true;
  }

  for (const id of Object.keys(spec.motion_offsets ?? {})) {
    if (placed.has(id)) rebuildMotion(id);
  }

  const walkStates = new Map();
  const capturedWalks = [...placed.values()].filter(({entry}) => entry.captured_walk?.length);
  function evaluateWorld(sourceFrame, actorFrame) {
    counts.world++;
    if(falling) {floorPatch.reset();restoreBodyState(falling,restBody);}
    drawLocomotion?.reset();
    wheelTravel.clear();
    const locomotionFrame = drawLocomotion
      ? Math.min(1 + contactTime(spec.body_interaction, sourceFrame, fps) * fps, 1 + spec.body_interaction.at * fps)
      : sourceFrame;
    choreography.resetObjects();
    const at = roundSource(sourceFrame);
    for (const id of poseObjectIds) drawPose(id, at);
    for (const id of poseDrafts.keys()) {
      if (!Object.hasOwn(poseEvents, id)) drawPose(id, at);
    }
    for (const { entry, object, track, axles, smooth, groundAt, groundCurve, redirects, walker, walkTrack, phase } of animated.values()) {
      const objectFrame = locomotionActors.has(entry.id) ? locomotionFrame : objectFrameAt(entry.id, sourceFrame);
      const pose = frameAt(track, objectFrame, smooth);
      object.position.copy(vector(pose.location));
      // On a curve the wheels turn by the real distance along it (the heading stays as directed; see Chamada 02).
      const ground = groundAt(objectFrame);
      if (ground) {
        object.position.x = ground.position[0];
        object.position.z = -ground.position[1];
      }
      rotateObject(object, pose);
      const redirect = sampleRedirect(redirects, objectFrame);
      if (redirect) {
        object.position.x = redirect.position[0];
        object.position.z = -redirect.position[1];
        object.rotation.y = redirect.yaw;
      }
      const distance = redirect?.distance ?? ground?.travelled ?? pose.travelled;
      if (axles.length) wheelTravel.set(entry.id,distance);
      for (const axle of axles) axle.group.rotation[axle.axis ?? 'z'] = -distance / (axle.radius * object.scale.x);
      if (walker && !entry.captured_walk?.length) {
        const walkAt = frame => groundCurve ? sampleGroundPath(groundCurve, frame) : frameAt(walkTrack, frame, smooth);
        const walk = groundCurve ? ground : walkAt(objectFrame);
        const moving = walkAt(objectFrame + .01).travelled - walkAt(objectFrame - .01).travelled > 1e-8;
        walkStates.set(entry.id, [walk.travelled / object.scale.x, moving]);
        walker.userData.updateWalk(walk.travelled / object.scale.x, phase, moving, entry.actor?.gait ?? 'walk', (objectFrame - 1) / fps);
      }
    }
    for (const [id, { positionAt, offsets }] of motion) {
      const { object } = placed.get(id);
      const [x, y] = correctedPosition(positionAt(sourceFrame), offsets, sourceFrame);
      object.position.x = x;
      object.position.z = -y;
      const record = animated.get(id);
      if (record?.axles.length) {
        object.rotation.y += motionHeadingOffset(positionAt, offsets, sourceFrame);
        const distance = wheelDistanceOffset(offsets, sourceFrame);
        wheelTravel.set(id,(wheelTravel.get(id) ?? 0)+distance);
        for (const axle of record.axles) axle.group.rotation[axle.axis ?? 'z'] -= distance / (axle.radius * object.scale.x);
      }
    }
    for (const { entry, object } of placed.values()) {
      if (entry.kind !== 'actor' || directed || animated.has(entry.id)) continue;
      const actor = object.children.find(child => child.userData.updateUniversal);
      actor?.userData.updateUniversal(0, 0, false, entry.actor?.gait ?? 'walk', (sourceFrame - 1) / fps);
    }
    for (const {entry,object} of capturedWalks) {
      const samples = entry.captured_walk;
      const walkFrame = locomotionActors.has(entry.id) ? locomotionFrame : objectFrameAt(entry.id, sourceFrame);
      const i = THREE.MathUtils.clamp(walkFrame - 1, 0, samples.length - 1);
      const distance = THREE.MathUtils.lerp(samples[Math.floor(i)][0],samples[Math.ceil(i)][0],i-Math.floor(i));
      const moving = samples[Math.round(i)][1];
      walkStates.set(entry.id,[distance,moving]);
      const walker = object.children.find(child => child.userData.updateWalk);
      walker?.userData.updateWalk(distance,walkingPhase(entry.id),moving,entry.actor?.gait ?? 'walk');
    }
    drawVehicleImpacts(at);
    drawDrop(sourceFrame);
    if (flight) {
      flightState = flightStateAt(flight, (sourceFrame - 1) / fps);
      const [x, y, z] = flightState.position;
      flying.object.position.set(x, z, -y);
      if (flightState.attitude) {
        const { rotation_z, pitch, roll } = flightState.attitude;
        // Bound the downward displacement of a base corner. Yaw does not affect height.
        const reach = TO_RADIANS * (Math.abs(pitch) * flightExtents[0] + Math.abs(roll) * flightExtents[1]);
        const clearance = reach ? Math.min(1, z / reach) : 1;
        rotateObject(flying.object, { rotation_z, pitch: pitch * clearance, roll: roll * clearance });
      }
    }
    if (applySoftContact) softContactState = applySoftContact(contactTime(spec.soft_contact, sourceFrame, fps));
    choreography.applyObjects(sourceFrame);
    for (const [id, { object, walker, sample, act }] of samplers) {
      if (cut && directedStates.get(id)?.sourceFrame === actorFrame) continue;
      const state = sample(actorFrame, object.scale.x);
      counts.actors++;
      const { pose, distance, phase, moving, gait, seconds } = state;
      object.position.copy(vector(pose.location));
      rotateObject(object, pose);
      walkStates.set(id, [distance, moving]);
      // The seat supplies the base pose and leg IK, including standing idle.
      // Apply the upper layer once, after that pose and before camera reuse.
      if (id === seat?.id) exitPlayer.draw(actorFrame);
      else if (!['body', 'dance'].includes(state.performance?.channel)) {
        if (state.transition) walker.userData.updateWalk(distance, phase, moving, gait, seconds, state.transition);
        else walker.userData.updateWalk(distance, phase, moving, gait, seconds);
      }
      act?.(state);
      directedStates.set(id, state);
    }
    if (drawPair) pairState = drawPair(sourceFrame);
    if (drawLocomotion) pairState = drawLocomotion.draw(sourceFrame, walkStates);
    if(falling) drawFall(sourceFrame);
    if (!directed) exitPlayer?.draw(sourceFrame);
    for (const { entry, object } of placed.values()) {
      const action = entry.actor?.seated_action;
      if (action) {
        const actor = object.children.find(child => child.userData.updateSeatedAction);
        actor?.userData.updateSeatedAction((sourceFrame - 1) / fps, placed.get(action.prop)?.object);
      }
    }
  }

  function draw(frame, key = cameraKey) {
    if (!directed) key = cameraKey;
    if (!cameras.has(key)) throw Error('Câmera inexistente: ' + key);
    const sourceFrame = directed ? worldFrame(spec, frame) : sourceFrameAt(frame, fps, speedWindows);
    // Map the original clock before rounding, even on fractional seeks.
    const actorFrame = cut ? performanceFrame(cut, frame) : sourceFrame;
    // The live scene is a one-state cache. A seek away replaces it. Reading any
    // number of cameras or holding a freeze never advances the mixer.
    if (!directed || evaluated?.revision !== revision || evaluated.sourceFrame !== sourceFrame || evaluated.actorFrame !== actorFrame) {
      evaluated = undefined;
      if (directed && captureWorld) {
        captureWorld(placed, sourceFrame, actorFrame, () => evaluateWorld(sourceFrame, actorFrame));
      } else evaluateWorld(sourceFrame, actorFrame);
      if (directed) evaluated = { revision, sourceFrame, actorFrame };
    }
    // Coverage is editorial. A freeze can enter a screen requirement while
    // the body stays on the exact same source sample.
    if (directed) evaluated.screenFrame = frame;
    return readCamera(key, sourceFrame);
  }

  function readCamera(key, sourceFrame) {
    counts.cameras++;
    const { track, orbit, interpolation, move, cameraAim, cameraPath, cameraCurve, cameraRoute, cameraLift } = cameras.get(key);
    const shot = { ...frameAt(track, sourceFrame, interpolation === 'smooth') };
    const target = vector(shot.target);
    const cameraPosition = vector(shot.location);
    if (move) shot.lens = move(sourceFrame, cameraPosition, target, shot.lens);
    if (orbit && frames > 1) {
      const progress = THREE.MathUtils.clamp((sourceFrame - 1) / (frames - 1), 0, 1);
      cameraPosition.sub(target).applyAxisAngle(up, progress * orbit).add(target);
    }
    if (cameraAim) {
      // Look along the route: the view turns with the travel direction at this exact source frame. The directed
      // distance to the target and its elevation are kept, so lens, roll and height stay as they were.
      const { position, tangent, lookYaw, lookPitch, heightOffset } = sampleGroundPath(cameraPath, sourceFrame);
      const offset = target.clone().sub(cameraPosition);
      const reach = Math.max(offset.length(), 1e-3);
      const limit = 89 * TO_RADIANS;
      const elevation = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(offset.y / reach, -1, 1))
        + cameraAim.pitch + lookPitch * TO_RADIANS, -limit, limit);
      const heading = Math.atan2(tangent[1], tangent[0]) + cameraAim.yaw + lookYaw * TO_RADIANS;
      cameraPosition.x = position[0];
      cameraPosition.z = -position[1];
      // Height first, aim second: the view is built from the lifted position, so going under a lintel does not tilt it.
      cameraPosition.y += heightOffset;
      const flat = Math.cos(elevation) * reach;
      target.set(cameraPosition.x + Math.cos(heading) * flat, cameraPosition.y + Math.sin(elevation) * reach,
        cameraPosition.z - Math.sin(heading) * flat);
    } else if (cameraRoute || cameraCurve) {
      const { position } = cameraCurve ? sampleGroundPath(cameraCurve, sourceFrame) : frameAt(cameraRoute, sourceFrame);
      // Keeping the direction, a height cue moves camera and target together: it is position, not aim.
      const lift = cameraLift ? sampleGroundPath(cameraPath, sourceFrame).heightOffset : 0;
      target.x += position[0] - cameraPosition.x;
      target.z += -position[1] - cameraPosition.z;
      target.y += lift;
      cameraPosition.x = position[0];
      cameraPosition.z = -position[1];
      cameraPosition.y += lift;
    }
    const overlay = choreography.cameraPose(sourceFrame, key);
    if (overlay.location) cameraPosition.copy(vector(overlay.location));
    if (overlay.look_at) target.copy(vector(overlay.look_at));
    if (overlay.lens != null) shot.lens = overlay.lens;
    if (overlay.roll != null) shot.roll = overlay.roll;
    camera.position.copy(cameraPosition);
    if (flightFloor) {
      // Cover the entire camera frustum without rasterizing a single 40 km box near the plane.
      flightFloor.position.x = cameraPosition.x;
      flightFloor.position.z = cameraPosition.z;
    }
    camera.lookAt(target);
    camera.rotateZ(shot.roll * TO_RADIANS);
    if (camera.getFocalLength() !== shot.lens) camera.setFocalLength(shot.lens);
    if (!directed && legacy) {
      legacy.sunlight.target.position.copy(target);
      legacy.sunlight.position.copy(target).add(legacy.offset);
    }
    cameraPose = { location: [cameraPosition.x, -cameraPosition.z, cameraPosition.y],
      target: [target.x, -target.z, target.y], lens: shot.lens, roll: shot.roll, source_frame: sourceFrame };
    return { focus: shot.focus_distance || cameraPosition.distanceTo(target), blur: shot.depth_of_field };
  }
  // Replaces the ground route of one target without rebuilding the scene, for the path editor's preview.
  // key uses the scene format: 'camera', 'camera:<id>', 'object:camera' or an object id. null removes the route.
  // Returns false when the target is not part of this view (a camera other than the active one).
  function setGroundPath(key, path, useRedirects = true) {
    if (key === 'camera' || key.startsWith('camera:')) {
      if (!cameras.has(key) || cameras.get(key).move || (!directed && key !== cameraKey)) return false;
      Object.assign(cameras.get(key), routeCamera(path ?? undefined));
      return true;
    }
    const id = key === 'object:camera' ? 'camera' : key;
    const item = placed.get(id);
    if (!item || exitPlayer?.owns(id) || item === flying) return false;
    if (directed) {
      if (directed.get(id)?.root === 'choreography') return false;
      path = path ? structuredClone(path) : undefined;
      const ground_paths = { ...spec.ground_paths };
      if (path) ground_paths[key] = path;
      else delete ground_paths[key];
      validateDirection({ ...spec, ground_paths });
      spec.ground_paths = ground_paths;
      directedStates.delete(id);
      walkStates.delete(id);
      revision++;
    }
    const record = animateObject(item.entry, item.object, path ?? undefined, useRedirects);
    if (directed?.has(id)) return true;
    if (record) animated.set(id, record);
    else {
      animated.delete(id);
      item.object.position.copy(vector(item.entry.location ?? [0, 0, 0]));
      rotateObject(item.object, item.entry);
      for (const axle of item.object.children.flatMap((child) => child.userData.axles ?? [])) axle.group.rotation.z = 0;
      for (const child of item.object.children) child.userData.updateWalk?.(0, 0, false);
    }
    if (motion.has(id)) rebuildMotion(id);
    return true;
  }

  function pickSceneObject(raycaster) {
    scene.updateMatrixWorld(true);
    const roots = [environment, ...Array.from(placed.values(), item => item.object)];
    for (const { object, point } of raycaster.intersectObjects(roots, true)) {
      let root = object;
      while (root.parent !== scene && root.parent && root.visible) root = root.parent;
      if (!root.visible || root.parent !== scene) continue;
      if (root === environment) return null;
      if (placed.get(root.name)?.object === root) return { id: root.name, point };
    }
    return null;
  }

  function setPropDraft(id, pose) {
    const item = placed.get(id);
    if (!item || exitPlayer?.owns(id) || directed?.has(id) || animated.has(id) || spec.direction?.bindings?.some(b => b.surface === id)) return false;
    const transform = { ...item.entry, ...pose };
    item.object.position.copy(vector(transform.location ?? [0, 0, 0]));
    rotateObject(item.object, transform);
    return true;
  }

  const routeTrack = id => (impactDraft ?? (poseDrafts.size ? null : publishedImpacts))?.vehicle_tracks?.[id];
  draw(1);
  return { scene, camera, draw, setGroundPath, cameraKey, width, height, fps, frames,
    getEvaluationCounts: () => ({ ...counts }),
    getExposure: () => rig?.exposure() ?? 1.03,
    setWorldLighting(name) {
      if (!rig) throw Error('A cena usa um preset legado.');
      rig.select(name);
    },
    renderClay: render => rig ? rig.clay(render) : render(),
    getSceneObject: id => placed.get(id)?.object,
    getRouteHandover: id => routeTrack(id)?.at,
    getPairState: () => pairState,
    getFallState: () => fallState,
    getSeatState: () => exitPlayer?.inspect(),
    getDirectedState(id) {
      const state = directedStates.get(id), score = directed?.get(id)?.score;
      if (state && id === seat?.id && !state.transition) {
        // Keep expensive skin/triangle checks out of clean playback.
        const { frame, feet, issues } = exitPlayer.inspect();
        for (const foot of feet) {
          const error = issues.find(i => i.region === foot.side);
          if (error) Object.assign(foot, { state: 'invalid', issue: error.reason });
        }
        state.transition = { frame, feet, issues };
      }
      if (!state || !score) return structuredClone(state);
      const q = evaluated.screenFrame;
      const coverage = score.coverage.filter(c => q >= c.interval.first && q <= c.interval.last);
      return structuredClone({ ...state, coverage });
    },
    getWalkState: id => walkStates.get(id)?.slice(),
    getRouteTrack: routeTrack,
    getWheelTravel: id => wheelTravel.get(id) ?? 0,
    getRedirectNodeFrames(id) {
      const redirect = animated.get(id)?.redirects.at(-1);
      return redirect ? [redirect.at, ...redirect.segments.map(segment => segment.to.frame)] : [];
    },
    getRoutePosition(id, frame) {
      const actor = samplers.get(id);
      if (actor) return actor.sample(cut ? performanceFrame(cut, frame) : worldFrame(spec, frame),
        actor.object.scale.x).pose.location.slice(0, 2);
      const source = sourceFrameAt(frame, fps, speedWindows);
      const physical = sampleImpactTrack(routeTrack(id), roundSource(source));
      if (physical) {
        const { before, after, fraction } = physical;
        return [THREE.MathUtils.lerp(before[0], after[0], fraction), -THREE.MathUtils.lerp(before[2], after[2], fraction)];
      }
      const shifted = motion.get(id);
      if (shifted) return correctedPosition(shifted.positionAt(source), shifted.offsets, source).slice(0, 2);
      const objectFrame = objectFrameAt(id, source);
      const record = animated.get(id);
      return (record && sampleRedirect(record.redirects, objectFrame)?.position) ?? originalPosition(id, objectFrame)?.slice(0, 2);
    },
    pickSceneObject, setPropDraft, setMotionDraft, setPoseDraft,
    setImpactDraft(track) { if (!directed) impactDraft = track; },
    getPosePosition(id, frame) {
      const at = sourceMoment(frame);
      const pose = poseAt(id, at);
      const sample = impactSample(id, pose, at);
      if (sample) {
        const { before, after, fraction } = sample;
        const x = THREE.MathUtils.lerp(before[0], after[0], fraction);
        const y = THREE.MathUtils.lerp(before[1], after[1], fraction);
        const z = THREE.MathUtils.lerp(before[2], after[2], fraction);
        impactRotation.set(before[3], before[4], before[5], before[6])
          .slerp(nextImpactRotation.set(after[3], after[4], after[5], after[6]), fraction);
        impactAngles.setFromQuaternion(impactRotation, 'YZX');
        return { location: [x, -z, y], rotation_z: impactAngles.y / TO_RADIANS };
      }
      return pose && { location: [...pose.location], rotation_z: pose.rotation_z };
    },
    getMotionPosition(id, frame) {
      const source = sourceFrameAt(frame, fps, speedWindows);
      const base = originalPosition(id, source);
      return base && correctedPosition(base, spec.motion_offsets?.[id] ?? [], source);
    },
    getMotionPreviewFrame(start, end) {
      const at = (sourceFrameAt(start, fps, speedWindows) + sourceFrameAt(end, fps, speedWindows)) / 2;
      let left = start, right = end;
      // Find the corresponding display frame even when only part of the interval is slowed down.
      for (let i = 0; i < 32; i++) {
        const center = (left + right) / 2;
        if (sourceFrameAt(center, fps, speedWindows) < at) left = center;
        else right = center;
      }
      return (left + right) / 2;
    },
    getDropObject: () => dropObject?.object,
    getSoftContactState: () => softContactState,
    getFlightAnchor: seconds => flightAnchor(flight, seconds),
    getFlightState: () => flightState && { ...flightState,
      touchdown_seconds: flight.touchdown ? flight.touchdown.seconds - (flight.offset ?? 0) : undefined },
    inspectCarry: () => carrierRig?.userData.inspectCarry(),
    setDropPreview(track = spec.physics_poses, offset = [0, 0, 0]) {
      dropTrack = track;
      dropOffset = offset;
    },
    getCameraPose: () => structuredClone(cameraPose) };
}

export function createScene(canvas, spec, {mask=false, profile=false, captureWorld}={}) {
  const view = buildScene(spec, undefined, true, captureWorld);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: !mask, preserveDrawingBuffer: true });
  renderer.setSize(view.width, view.height, false);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = view.getExposure();

  let composer;
  let bokeh;
  let output;
  const depthPass = createDepthPass(renderer, view.scene, view.camera, view.width, view.height, spec.depth ?? {});
  const passes = inspectionPasses(view,spec,renderer);
  let legend;
  const clayPreview = createClayPreview(view.scene);
  let mode = 'color', currentFrame = 1, currentCamera;
  let rendered = false, blur;
  let selection;
  let selectedObject;

  function setPropSelection(id) {
    const object = view.getSceneObject(id);
    if (!object && !selection) return;
    selectedObject = object;
    if (!selection) {
      selection = new THREE.BoxHelper(object, 0xe5ad62);
      view.scene.add(selection);
    } else if (object) {
      selection.setFromObject(object);
    }
    if (!object) selection.position.set(0, 0, 0);
  }

  function setMotionGuide(offset) {
    if (selection) selection.position.set(offset?.[0] ?? 0, 0, -(offset?.[1] ?? 0));
  }

  function renderBeauty({ focus, blur }) {
    if (!(blur > 0)) {
      renderer.render(view.scene, view.camera);
      return;
    }
    if (!composer) {
      composer = new EffectComposer(renderer);
      bokeh = new BokehPass(view.scene, view.camera, {});
      output = new OutputPass();
      composer.addPass(new RenderPass(view.scene, view.camera));
      composer.addPass(bokeh);
      composer.addPass(output);
    }
    bokeh.uniforms.focus.value = focus;
    bokeh.uniforms.aperture.value = 0.013 * blur;
    bokeh.uniforms.maxblur.value = 0.028 * blur;
    composer.render(0);
  }
  function pose(frame, key) {
    const options = view.draw(frame, key);
    rendered = false;
    blur = options.blur;
    currentFrame = frame;
    currentCamera = key;
    return options;
  }
  function draw(frame, key) {
    const begin = profile && performance.now();
    const options = pose(frame, key);
    if (profile) window.lowPolyTiming = {evaluation:performance.now()-begin};
    legend = undefined;
    if (selection) {
      selection.visible = Boolean(selectedObject) && mode !== 'depth';
      if (selection.visible) selection.update();
    }
    if (mode === 'depth') depthPass.render();
    else if (mode === 'clay') view.renderClay(() => clayPreview.render(() => renderBeauty(options)));
    else if (mode === 'color') renderBeauty(options);
    else legend = passes.render(mode, () => renderBeauty(options));
    rendered = (mode === 'color' || mode === 'clay') && !selection?.visible;
  }
  draw(1);
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    bokeh?.dispose();
    output?.dispose();
    composer?.dispose();
    depthPass.dispose(); clayPreview.dispose(); passes.dispose();
    if (selection) {
      selection.removeFromParent();
      selection.dispose();
    }
    // Shared within the view: dispose each shadow, skeleton and mesh resource once.
    const resources = new Set();
    view.scene.traverse(node => {
      if (node.isLight || node.isInstancedMesh) resources.add(node);
      if (node.isSkinnedMesh) resources.add(node.skeleton);
      if (node.isMesh) resources.add(node.geometry);
      if (node.material) for (const m of [node.material].flat()) resources.add(m);
    });
    for (const resource of resources) resource.dispose();
    renderer.dispose();
  }
  // pose(frame) moves the scene without rendering, for the path editor's plan view.
  return { ...view, pose, renderer, draw, dispose, setPropSelection, setMotionGuide,
    setWorldLighting(name) {
      view.setWorldLighting(name);
      renderer.toneMappingExposure = view.getExposure();
      draw(currentFrame, currentCamera);
    },
    readGestureVisibility(rules, options) {
      const camera = spec.direction ? currentCamera ?? view.cameraKey : view.cameraKey;
      return readGestureFrame(view, spec, renderer.domElement, rules, {
        frame: currentFrame, camera, rendered: rendered && !disposed && !renderer.getContext().isContextLost(), blur, mode,
      }, options);
    },
    getLegend: () => legend,
    setViewMode(value) { if (!['color','clay','depth','ids','regions','wire','clean'].includes(value)) throw new TypeError('Passe inválido.'); mode = value; draw(currentFrame, currentCamera); return mode; },
    getViewMode: () => mode,
    setDepthSettings(value) { const settings = depthPass.setSettings(value); if (mode === 'depth') draw(currentFrame, currentCamera); return settings; },
    getDepthSettings: depthPass.getSettings,
    readDepth16(frame) { if (frame !== undefined) draw(frame); return depthPass.readDepth16(); },
  };
}
