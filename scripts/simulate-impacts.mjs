import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sourceFrameAt } from '../web/motion-offsets.js';
import { roundSourceFrame } from '../web/transport-clock.js';

const hz = 240;
const dt = 1 / hz;
const massByKind = { cone: 3, cube: 8, sphere: 3, cylinder: 5 };
const bulkDensity = { cone: 24, cube: 250, sphere: 110, cylinder: 100 };
const colliderVolume = { cone: Math.PI / 12, cube: 1, sphere: Math.PI / 6, cylinder: Math.PI / 4 };
const placementTolerance = .02; // metres
// Cars resumed from Rapier's own saved state may start inside the solver's soft contact (predictive up to the soft-CCD
// distance, see reboundContactReach) plus one tick of their closing motion. Never deeper.
const resumeOverlap = .1; // metres
// Frame 1 of a raw resume, once its lead is simulated, against the scene pose: metres and radians.
const resumeMismatch = .05;
// Newton's restitution between two cars, applied as an explicit impulse (see reboundCarPairs). Rapier's own restitution
// depends on how far the bodies are from touching when the contact solver first sees them, so the same crash bounced
// or stopped dead with a one-frame change of the take.
const carRestitution = .22;
const reboundMinimumClosing = .2; // m/s along the contact normal; slower approaches settle without a bounce
const reboundContactReach = .1; // metres: contacts are predictive up to the soft-CCD distance (.08) before the hulls touch
const reboundPendingTicks = 8; // the solver may spread one impact over a few ticks; remember the approach that long
// Isolate chassis restitution from the existing contacts with props and the floor.
const contactGroup = (membership, filter) => (membership << 16) | filter;
const sceneContacts = contactGroup(1, 1 | 2);
const shellSceneContacts = contactGroup(2, 1);
const shellPairContacts = contactGroup(4, 4);
const maxPoses = 120_000; // Keep the complete take within the MCP panel payload budget.
const root = fileURLToPath(new URL('../', import.meta.url));
const timeKey = seconds => Math.round(seconds * 1e12) / 1e12;
const toSeconds = (at, fps) => timeKey((at - 1) / fps);

class ImpactPlacementError extends Error {
  name = 'ImpactPlacementError';
}

async function loadEngine() {
  const bundle = await build({
    stdin: { contents: "export * as THREE from 'three'; export { buildScene } from './web/scene.js';",
      sourcefile: 'impacts-entry.js', resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'esm', target: 'node22',
    loader: { '.glb': 'binary' }, logLevel: 'silent',
  });
  return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
}

const pathKey = id => id === 'camera' ? 'object:camera' : id;

function isDrivenCar(entry, groundPaths) {
  if (entry.kind !== 'car') return false;
  if (groundPaths?.[pathKey(entry.id)]) return true;
  const [x, y] = entry.location ?? [0, 0, 0];
  return entry.keyframes?.some(key => key.location[0] !== x || key.location[1] !== y);
}

export function hasImpactParticipants(spec) {
  const objects = spec.objects ?? [];
  if ((spec.preset ?? 'studio') !== 'studio') return false;
  if (Object.keys(spec.vehicle_resume ?? {}).length) return true;
  const drivenCount = objects.filter(entry => isDrivenCar(entry, spec.ground_paths)).length;
  return reactsBetweenCars(spec, drivenCount) || (drivenCount > 0
    && objects.some(entry => Object.hasOwn(massByKind, entry.kind) && spec.pose_events?.[entry.id]?.length));
}

function reactsBetweenCars(spec, drivenCount) {
  return spec.vehicle_impact_response === true && drivenCount >= 2
    && !spec.choreography && !spec.physics_drop && !spec.physics_carry;
}

function geometryHull(rapier, THREE, node, mesh) {
  const local = node.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
  const positions = mesh.geometry.getAttribute('position');
  const vertices = new Float32Array(positions.count * 3);
  const point = new THREE.Vector3();
  for (let i = 0; i < positions.count; i++) {
    point.fromBufferAttribute(positions, i).applyMatrix4(local).multiply(node.scale);
    point.toArray(vertices, 3 * i);
  }
  return rapier.ColliderDesc.convexHull(vertices);
}

function samplePose(body) {
  const { x, y, z } = body.translation();
  const { x: qx, y: qy, z: qz, w: qw } = body.rotation();
  const pose = [x, y, z, qx, qy, qz, qw];
  if (!pose.every(Number.isFinite)) throw new Error('A simulação do impacto produziu uma pose inválida.');
  return pose;
}

function authoredPose(THREE, entry, event) {
  const [x, y, z] = event.location;
  const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(
    (entry.roll ?? 0) * Math.PI / 180, event.rotation_z * Math.PI / 180, (entry.pitch ?? 0) * Math.PI / 180, 'YZX',
  ));
  return [{ x, y: z, z: -y }, rotation];
}

function propMass(entry) {
  const [x, y, z] = entry.scale ?? [1, 1, 1];
  return Math.min(10_000, Math.max(.05, x * y * z * colliderVolume[entry.kind] * bulkDensity[entry.kind]));
}

function estimateAngularVelocity(THREE, previous, next, step) {
  const delta = new THREE.Quaternion().multiplyQuaternions(next, previous.clone().invert());
  const sine = Math.hypot(delta.x, delta.y, delta.z);
  const rate = sine > 1e-12 ? 2 * Math.atan2(sine, Math.abs(delta.w)) * Math.sign(delta.w || 1) / (step * sine) : 0;
  return { x: delta.x * rate, y: delta.y * rate, z: delta.z * rate };
}

function nearSolid(car, segments, step) {
  const { origin, node, radius } = car;
  const travel = origin.distanceTo(node.position);
  for (const { body, radius: propRadius } of segments.values()) {
    const point = body.translation();
    const speed = body.linvel();
    const reach = radius + propRadius + travel + Math.hypot(speed.x, speed.y, speed.z) * step + .2;
    if (node.position.distanceToSquared(point) < reach * reach) return true;
  }
  return false;
}

function carStep(THREE, car, step = 0) {
  let start, end, rotation, endRotation;
  if (!car.track) {
    ({ origin: start, rotation } = car);
    ({ position: end, quaternion: endRotation } = car.node);
  } else {
    const { body } = car;
    start = new THREE.Vector3().copy(body.translation());
    rotation = new THREE.Quaternion().copy(body.rotation());
    const spin = new THREE.Vector3().copy(body.angvel());
    const angle = spin.length() * step;
    const delta = new THREE.Quaternion();
    if (angle > 0) delta.setFromAxisAngle(spin.normalize(), angle);
    endRotation = delta.clone().multiply(rotation);
    // The velocity belongs to the centre of mass, not to the authored origin.
    const centre = new THREE.Vector3().copy(body.worldCom());
    end = start.clone().sub(centre).applyQuaternion(delta)
      .add(centre).addScaledVector(body.linvel(), step);
  }
  const travel = new THREE.Vector3().subVectors(end, start);
  return { start, end, rotation, endRotation, travel, distance: travel.length(),
    turning: Math.abs(rotation.dot(endRotation)) < 1 - 1e-10 };
}

function carPairContact(left, right, A, B, initial = false, tolerance = placementTolerance) {
  const reach = left.radius + right.radius + (initial ? 0 : A.distance + B.distance);
  if (A.start.distanceToSquared(B.start) > reach * reach) return false;
  for (const a of left.shells) for (const b of right.shells) {
    if (initial) {
      const overlap = a.contactShape(A.start, A.rotation, b, B.start, B.rotation, 0);
      if (overlap && overlap.distance < -tolerance) return true;
      continue;
    }
    const hit = a.castShape(A.start, A.rotation, A.travel, b, B.start, B.rotation, B.travel, 0, 1, false);
    if (hit) return true;
    // Shape casts translate the start orientation. Check the authored end orientation
    // as well, so a body that turns into the other can hand over on the same tick.
    if (A.turning || B.turning) {
      const overlap = a.contactShape(A.end, A.endRotation, b, B.end, B.endRotation, 0);
      if (overlap && overlap.distance <= 0) return true;
    }
  }
  return false;
}

function applyLateralGrip(THREE, world, floorCollider, car) {
  const { body, wheelHandles } = car;
  if (body.isSleeping()) return;
  const velocity = body.linvel();
  // Local X is the car's forward axis. Its horizontal normal neither
  // brakes along the heading nor changes vertical speed.
  const side = new THREE.Vector3(1, 0, 0).applyQuaternion(body.rotation());
  side.set(-side.z, 0, side.x);
  if (side.lengthSq() < 1e-6) return;
  side.normalize();
  const slip = velocity.x * side.x + velocity.z * side.z;
  if (Math.abs(slip) < 1e-5) return;

  const contactTolerance = .003;
  let groundedWheels = 0;
  for (const handle of wheelHandles) {
    const wheel = world.getCollider(handle);
    // The manifold is from the last step. Confirm the wheel is still near the floor.
    if (wheel.translation().y - wheel.radius() > contactTolerance) continue;
    // Resumed wheels have no prior contact manifold until the first step.
    let grounded = car.resuming === true;
    world.contactPair(wheel, floorCollider, manifold => {
      for (let i = 0; i < manifold.numSolverContacts(); i++) {
        if (manifold.solverContactDist(i) <= contactTolerance) grounded = true;
      }
    });
    if (grounded) groundedWheels++;
  }
  if (!groundedWheels) return;

  // Approximate lateral tyre force at the centre of mass, capped by the
  // available grip and the fraction of the car supported on its tyres.
  const lateralGrip = .65;
  const maxChange = lateralGrip * Math.abs(world.gravity.y) * world.timestep * groundedWheels / wheelHandles.length;
  const change = Math.min(Math.abs(slip), maxChange);
  body.applyImpulse(side.multiplyScalar(-Math.sign(slip) * change * body.mass()), false);
}

// The velocity of a point of a body whose state before the step is `state` ({ v, w } as THREE vectors).
function pointVelocity(THREE, body, state, point) {
  const centre = body.worldCom();
  const arm = new THREE.Vector3(point.x - centre.x, point.y - centre.y, point.z - centre.z);
  return state.v.clone().add(state.w.clone().cross(arm));
}

// The closest contact between the restitution shells of two cars, with its normal pointing from `a` towards `b`.
function shellContact(THREE, world, a, b) {
  let best = null;
  for (const handleA of a.pairHandles) for (const handleB of b.pairHandles) {
    world.contactPair(world.getCollider(handleA), world.getCollider(handleB), manifold => {
      for (let i = 0; i < manifold.numSolverContacts(); i++) {
        const distance = manifold.solverContactDist(i);
        if (!best || distance < best.distance) best = { distance, point: manifold.solverContactPoint(i), raw: manifold.normal() };
      }
    });
  }
  if (!best) return null;
  const normal = new THREE.Vector3(best.raw.x, best.raw.y, best.raw.z).normalize();
  const apart = new THREE.Vector3().subVectors(b.body.worldCom(), a.body.worldCom());
  if (normal.dot(apart) < 0) normal.negate();
  return { distance: best.distance, point: best.point, normal };
}

function respondToImpact(rapier, THREE, world, carColliders, car, step, vehiclePairs, resume) {
  const { body, origin, rotation, node, wheels } = car;
  const worldVector = ([x,y,z]) => new THREE.Vector3(x,z,-y);
  // Rapier's own saved state: centre-of-mass linvel and angvel in engine axes, restored without any conversion.
  const raw = car.raw && resume?.state;
  const velocity = raw ? new THREE.Vector3(raw[7], raw[8], raw[9])
    : resume ? worldVector(resume.velocity) : node.position.clone().sub(origin).multiplyScalar(1 / step);
  const spin = raw ? new THREE.Vector3(raw[10], raw[11], raw[12])
    : resume ? worldVector(resume.spin) : estimateAngularVelocity(THREE, rotation, node.quaternion, step);
  body.setBodyType(rapier.RigidBodyType.Dynamic, true);
  body.setTranslation(origin, true);
  body.setRotation(rotation, true);
  body.enableCcd(true);
  body.setSoftCcdPrediction(.08);
  body.setLinearDamping(.025);
  body.setAngularDamping(.1);
  // The shell hulls retain their authored shape; their mass is distributed through
  // a low centre of mass representing the chassis, engine and cabin.
  const scale = node.scale;
  const mass = Math.min(12_000, Math.max(250, 1400 * scale.x * scale.y * scale.z));
  const [length, height, width] = [4 * scale.x, 1.2 * scale.y, 1.7 * scale.z];
  const inertia = (a, b) => mass * (a * a + b * b) / 12;
  const centre = new THREE.Vector3(0, .58 * scale.y, 0);
  body.setAdditionalMassProperties(mass, centre,
    { x: inertia(height, width), y: inertia(length, width), z: inertia(length, height) },
    { x: 0, y: 0, z: 0, w: 1 }, true);
  // Wheel contacts support the car without treating its rolling tyres as locked brakes.
  car.wheelHandles = [];
  for (const wheel of wheels) {
    const shape = rapier.ColliderDesc.ball(wheel.y).setTranslation(wheel.x, wheel.y, wheel.z)
      .setDensity(0).setFriction(.018).setFrictionCombineRule(rapier.CoefficientCombineRule.Min);
    if (vehiclePairs) shape.setCollisionGroups(sceneContacts);
    const collider = world.createCollider(shape, body);
    carColliders.set(collider.handle, car.id);
    car.wheelHandles.push(collider.handle);
  }
  body.recomputeMassPropertiesFromColliders();
  // Rapier integrates the centre of mass while the directed track follows the authored pivot.
  if (!raw) velocity.add(new THREE.Vector3(spin.x, spin.y, spin.z).cross(centre.applyQuaternion(rotation)));
  body.setLinvel(velocity, true);
  body.setAngvel(spin, true);
}

export async function simulateImpacts(spec, branch = null) {
  const objects = spec.objects ?? [];
  if (!hasImpactParticipants(spec)) {
    if (Object.keys(spec.route_redirects ?? {}).length) {
      const { buildScene } = await loadEngine();
      buildScene({ ...spec, objects: objects.filter(entry => spec.route_redirects[entry.id]) });
    }
    return { schema: 1, engine: 'none', hz, tracks: {} };
  }
  const props = objects.filter(entry => Object.hasOwn(massByKind, entry.kind) && spec.pose_events?.[entry.id]?.length);
  const cars = objects.filter(entry => isDrivenCar(entry, spec.ground_paths) || Object.hasOwn(spec.vehicle_resume ?? {}, entry.id));
  const tracks = Object.fromEntries(props.map(entry => [entry.id, []]));

  const [{ THREE, buildScene }, { default: rapier }] = await Promise.all([
    loadEngine(), import('@dimforge/rapier3d-compat'),
  ]);
  await rapier.init();
  const { frames = 1, fps = 24, speed_windows = [] } = spec.animation ?? {};
  const sourceEnd = sourceFrameAt(frames, fps, speed_windows);
  // Pose selection uses the same clock as the preview, both for a restart
  // and for a replay. Keep the raw horizon for integration and sampling.
  const lastPose = roundSourceFrame(sourceEnd);
  const visibleEnd = toSeconds(sourceEnd, fps);
  const vehicleResponse = spec.vehicle_impact_response === true;
  const vehiclePairs = reactsBetweenCars(spec, cars.length);
  const vehicleTracks = {};
  const vehicleCollisions = [];
  const reportedPairs = new Set();
  // Sample the authored car in source time. Clock effects will be applied once, during playback.
  const scene = buildScene({
    ...spec, objects: [...cars, ...props], pose_events: {}, impact_poses: undefined,
    animation: { ...spec.animation, speed_windows: [] },
  });
  scene.draw(1);
  scene.scene.updateMatrixWorld(true);
  let world = new rapier.World({ x: 0, y: -9.81, z: 0 });
  const queue = new rapier.EventQueue(true);
  try {
    world.integrationParameters.numInternalPgsIterations = 4;
    world.integrationParameters.raw.contact_natural_frequency = 240;
    world.integrationParameters.maxCcdSubsteps = 4;
    // A car handed to physics rolls on almost freely, far past the pieces' floor.
    // ponytail: 1 km of floor, not a plane (this Rapier build has no half-space); 5 km already shifts contacts.
    const floor = vehicleResponse ? 1_000 : 65;
    const floorShape = rapier.ColliderDesc.cuboid(floor, .1, floor)
      .setTranslation(0, -.1, 0).setFriction(.8);
    if (vehiclePairs) floorShape.setCollisionGroups(sceneContacts);
    const floorHandle = world.createCollider(floorShape).handle;

    const carColliders = new Map();
    const kinematics = cars.map(entry => {
      const node = scene.getSceneObject(entry.id);
      const body = world.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased()
        .setTranslation(node.position.x, node.position.y, node.position.z).setRotation(node.quaternion));
      const shells = [];
      const pairHandles = [];
      // Use separate convex hulls for the visible shell sections, keeping the underbody gap.
      for (const name of ['assoalho e para-choques', 'carroceria com ombros', 'vidros e massas internas', 'teto']) {
        const mesh = node.getObjectByName(name);
        const shape = mesh?.isMesh && geometryHull(rapier, THREE, node, mesh);
        if (shape) {
          shape.setFriction(.45);
          if (vehicleResponse) shape.setDensity(0);
          if (vehiclePairs) shape.setCollisionGroups(shellSceneContacts);
          carColliders.set(world.createCollider(shape, body).handle, entry.id);
          shells.push(shape.shape);
          if (vehiclePairs) {
            shape.setCollisionGroups(shellPairContacts).setRestitution(0); // the bounce is explicit: reboundCarPairs
            pairHandles.push(world.createCollider(shape, body).handle);
          }
        }
      }
      const wheels = [];
      node.traverse(child => {
        if (child.isGroup && child.name === 'roda') {
          const position = node.worldToLocal(child.getWorldPosition(new THREE.Vector3())).multiply(node.scale);
          if (position.y > 0) wheels.push(position);
        }
      });
      return { id: entry.id, node, body, shells, pairHandles, wheels, handle: body.handle,
        origin: node.position.clone(), rotation: node.quaternion.clone(),
        radius: Math.hypot(2.25 * node.scale.x, 1.7 * node.scale.y, 1.25 * node.scale.z), track: null };
    });

    // A car resumed from Rapier's saved state restarts lead_ticks before frame 1, from exactly that state. Once the lead
    // is simulated, its pose on frame 1 must be the scene pose (the cut): an edited or stale state is refused.
    const resumes = Object.entries(spec.vehicle_resume ?? {});
    const raw = resumes.length > 0 && resumes.every(([, resume]) => resume.state);
    const resumeLead = raw ? Math.max(...resumes.map(([, resume]) => resume.lead_ticks ?? 0)) * dt : 0;
    for (const car of kinematics) {
      const state = raw && spec.vehicle_resume[car.id]?.state;
      if (!state) continue;
      car.origin.set(state[0], state[1], state[2]);
      car.rotation.set(state[3], state[4], state[5], state[6]);
      car.raw = true;
    }
    const confirmResume = car => {
      const lead = resumeLead * hz, k = Math.floor(lead + 1e-9), f = lead - k, poses = car.track.poses;
      if (car.confirmed || poses.length <= k + (f > 1e-9)) return;
      car.confirmed = true;
      const [a, b] = [poses[k], poses[Math.min(k + 1, poses.length - 1)]];
      const position = new THREE.Vector3(...[0, 1, 2].map(j => a[j] + f * (b[j] - a[j])));
      const rotation = new THREE.Quaternion(a[3], a[4], a[5], a[6]).normalize()
        .slerp(new THREE.Quaternion(b[3], b[4], b[5], b[6]).normalize(), f);
      if (position.distanceTo(car.node.position) > resumeMismatch || rotation.angleTo(car.node.quaternion) > resumeMismatch) {
        throw new ImpactPlacementError(`A retomada de “${car.id}” não confere com a pose do carro no quadro 1. Capture o corte de novo.`);
      }
    };

    const schedule = new Map();
    const slot = seconds => {
      const key = timeKey(seconds);
      if (!schedule.has(key)) schedule.set(key, { edits: [], captures: [] });
      return schedule.get(key);
    };
    let totalSamples = 0;
    for (const entry of props) {
      const node = scene.getSceneObject(entry.id);
      const mesh = node.children.find(child => child.isMesh);
      const shape = mesh && geometryHull(rapier, THREE, node, mesh);
      if (!shape) throw new Error(`Não foi possível construir o colisor de “${entry.id}”.`);
      shape.setMass(vehicleResponse ? propMass(entry) : massByKind[entry.kind])
        .setFriction(.65).setRestitution(.12).setActiveEvents(rapier.ActiveEvents.COLLISION_EVENTS);
      if (vehiclePairs) shape.setCollisionGroups(sceneContacts);
      if (vehicleResponse && entry.kind === 'cone') {
        // Keep the solid hull and impulse, but let a knocked-over cone slide
        // instead of gripping the bumper and floor like a wheel chock.
        shape.setFriction(.12).setFrictionCombineRule(rapier.CoefficientCombineRule.Min);
      }
      const events = spec.pose_events[entry.id];
      for (let index = 0; index < events.length; index++) {
        const event = events[index];
        if (event.at > lastPose) continue;
        const at = toSeconds(event.at, fps);
        const next = events[index + 1]?.at;
        const end = toSeconds(Math.min(next ?? Infinity, sourceEnd), fps);
        const count = Math.max(0, Math.ceil((end - at) * hz - 1e-8));
        totalSamples += count + 1;
        if (totalSamples > maxPoses) throw new Error('A simulação do impacto excede 120.000 poses. Reduza o take ou o número de peças.');
        const track = { at: event.at, hz, poses: [] };
        tracks[entry.id].push(track);
        const segment = { entry, event, shape, track, body: null, radius: node.scale.length() };
        slot(at).edits.push(segment);
        for (let sample = 0; sample <= count; sample++) slot(at + sample * dt).captures.push(segment);
      }
    }

    const pairs = [];
    if (vehiclePairs || Object.keys(spec.vehicle_resume ?? {}).length) {
      // A raw resume steps on the saved state's own 240 Hz grid, lead seconds before frame 1: every scheduled time
      // stays on that grid, or a partial step would break the exact restart.
      slot(resumeLead ? -resumeLead : 0);
      if (!resumeLead) slot(visibleEnd);
      // Keep the final pose sample for interpolation without starting any new
      // vehicle handover outside the visible take.
      slot(Math.ceil((visibleEnd + resumeLead) * hz - 1e-8) * dt - resumeLead);
      const starts = kinematics.map(car => carStep(THREE, car));
      for (let i = 0; i < kinematics.length; i++) for (let j = i + 1; j < kinematics.length; j++) {
        const left = kinematics[i], right = kinematics[j];
        // Two cars resumed from the solver's own state may keep its soft contact plus one tick of their closing motion
        // (how far a predictive contact lets them in); a deeper overlap is still refused.
        const [a, b] = [left, right].map(car => car.raw && spec.vehicle_resume[car.id].state);
        const tolerance = a && b ? resumeOverlap + Math.hypot(a[7] - b[7], a[8] - b[8], a[9] - b[9]) * dt : placementTolerance;
        if (carPairContact(left, right, starts[i], starts[j], true, tolerance)) {
          throw new ImpactPlacementError(
            `Os carros “${left.id}” e “${right.id}” começam sobrepostos no quadro-fonte 1. Separe os carros no início do take.`,
          );
        }
        pairs.push([left, right]);
      }
    }

    const active = new Map();
    const propByCollider = new Map();
    const times = [...schedule.keys()].sort((left, right) => left - right);
    let seconds = times[0] ?? 0;
    const moveCars = (time, direct = false) => {
      scene.draw(1 + time * fps);
      for (const car of kinematics) {
        const { node, body } = car;
        if (car.track || car.excluded) continue;
        if (direct) {
          body.setTranslation(node.position, false);
          body.setRotation(node.quaternion, false);
        } else {
          body.setNextKinematicTranslation(node.position);
          body.setNextKinematicRotation(node.quaternion);
        }
      }
    };
    moveCars(seconds, true);
    if (vehicleResponse) world.propagateModifiedBodyPositionsToColliders();
    const dynamic = [];
    for (const car of kinematics) {
      if (!Object.hasOwn(spec.vehicle_resume ?? {}, car.id)) continue;
      const lead = car.raw ? resumeLead : 0;
      totalSamples += Math.ceil((visibleEnd + lead) * hz) + 1;
      if (totalSamples > maxPoses) throw new Error('Reduza a duração ou a quantidade de carros retomados.');
      if (!car.raw) {
        car.origin.copy(car.node.position);
        car.rotation.copy(car.node.quaternion);
      }
      respondToImpact(rapier, THREE, world, carColliders, car, dt, vehiclePairs, spec.vehicle_resume[car.id]);
      // The track starts at the saved state; frame 1 falls lead ticks into it, exactly where the cut was.
      car.track = {at: Math.round((1 - lead * fps) * 1e9) / 1e9, hz, poses:[[...car.origin.toArray(), ...car.rotation.toArray()]]};
      car.resuming = true;
      car.firstSample = -lead;
      car.nextSample = dt - lead;
      dynamic.push(car);
      vehicleTracks[car.id] = car.track;
      if (car.raw) confirmResume(car);
    }
    let stepStart = new Map(); // each physical car's velocity just before the last solver step
    const advance = () => {
      const floorCollider = world.getCollider(floorHandle);
      for (const car of dynamic) applyLateralGrip(THREE, world, floorCollider, car);
      stepStart = new Map(dynamic.map(car => [car, {
        v: new THREE.Vector3().copy(car.body.linvel()), w: new THREE.Vector3().copy(car.body.angvel()) }]));
      world.step(queue);
    };
    // Newton's law of restitution for two physical cars that were closing in on each other when the step began: the solver
    // has already stopped the approach (inelastically), so add the impulse that leaves the speed at which their centres of
    // mass separate along the contact normal at carRestitution times the closing speed. Equal and opposite at the centres
    // of mass: momentum is conserved and the spin the contact solver produced is left alone.
    // Two measures, on purpose. Whether the solver has stopped the approach is read at the contact point, because a pitching
    // hull keeps its centre of mass moving for several ticks after the contact itself has settled. How much to bounce is
    // read on the centres of mass: that is the motion the take shows, and it does not depend on how the hulls pitched.
    // A predictive contact can take the approach away over more than one tick (a part of it, then the rest, depending on
    // where inside a tick the hulls meet). A tick that still leaves a large approach only remembers how fast it began; the
    // tick that finally stops it applies the impulse for the largest approach seen, not for the leftover.
    const approaching = new Map(); // pair -> { point, centres, ticks }
    const stateOf = car => ({ v: new THREE.Vector3().copy(car.body.linvel()), w: new THREE.Vector3().copy(car.body.angvel()) });
    const reboundCarPairs = () => {
      for (const pair of pairs) {
        const [a, b] = pair;
        const before = [stepStart.get(a), stepStart.get(b)];
        if (!before[0] || !before[1]) continue;
        const pending = approaching.get(pair);
        const contact = shellContact(THREE, world, a, b);
        if (!contact || contact.distance > reboundContactReach) {
          if (pending && ++pending.ticks > reboundPendingTicks) approaching.delete(pair);
          continue;
        }
        const atPoint = (stateA, stateB) => pointVelocity(THREE, b.body, stateB, contact.point)
          .sub(pointVelocity(THREE, a.body, stateA, contact.point)).dot(contact.normal);
        const atCentres = (stateA, stateB) => stateB.v.clone().sub(stateA.v).dot(contact.normal);
        const closingPoint = Math.min(atPoint(before[0], before[1]), pending?.point ?? 0);
        if (closingPoint > -reboundMinimumClosing) { approaching.delete(pair); continue; }
        const closingCentres = Math.min(atCentres(before[0], before[1]), pending?.centres ?? 0);
        const now = [stateOf(a), stateOf(b)];
        if (atPoint(...now) < -reboundMinimumClosing) {
          // The solver has not stopped the approach yet: not the impact tick, but remember how fast it began.
          const ticks = pending ? pending.ticks + 1 : 0;
          if (ticks <= reboundPendingTicks) approaching.set(pair, { point: closingPoint, centres: closingCentres, ticks });
          else approaching.delete(pair);
          continue;
        }
        approaching.delete(pair);
        const impulse = (-carRestitution * closingCentres - atCentres(...now)) / (1 / a.body.mass() + 1 / b.body.mass());
        if (Math.abs(impulse) < 1e-6) continue;
        const push = contact.normal.clone().multiplyScalar(impulse);
        a.body.applyImpulse({ x: -push.x, y: -push.y, z: -push.z }, true);
        b.body.applyImpulse(push, true);
      }
    };
    const markImpacts = time => {
      queue.drainCollisionEvents((left, right, started) => {
        if (!started) return;
        const carId = carColliders.get(left) ?? carColliders.get(right);
        const prop = carColliders.has(left) ? propByCollider.get(right) : carColliders.has(right) ? propByCollider.get(left) : null;
        if (prop && prop.track.impact_at === undefined) {
          prop.track.impact_at = Math.round((1 + time * fps) * 1e9) / 1e9;
          prop.track.car_id = carId;
        }
      });
    };

    let branched = false;
    for (const time of times) {
      while (time - seconds > 1e-10) {
        // Keep the original solver islands through the last sample used by the cut.
        // Disable whole bodies, including wheel colliders. Keep the surviving bodies in the same world.
        if (branch && !branched && seconds + 1e-9 >= branch.seconds) {
          branched = true;
          // Disabled in place, an excluded body still reaches the kept cars through the step in this Rapier build
          // (solver contacts with its disabled colliders, then a hit even outside every collision group). Park it
          // 10 km below the floor, out of every group, then disable it: same world and solver order, no contact.
          let parked = 0;
          const park = body => {
            body.setTranslation({ x: 0, y: -1e4 - 50 * parked++, z: 0 }, false);
            if (body.isDynamic()) {
              body.setLinvel({ x: 0, y: 0, z: 0 }, false);
              body.setAngvel({ x: 0, y: 0, z: 0 }, false);
            }
            body.setEnabled(false);
          };
          for (const car of kinematics) if (!branch.keep.has(car.id)) {
            for (const [handle,id] of carColliders) if (id === car.id) {
              world.getCollider(handle).setCollisionGroups(0);
              carColliders.delete(handle);
            }
            for (const handle of car.pairHandles) world.getCollider(handle).setCollisionGroups(0);
            park(car.body);
            car.excluded = true;
          }
          for (const [id, prop] of active) if (!branch.keep.has(id)) {
            prop.collider.setCollisionGroups(0);
            park(prop.body);
            propByCollider.delete(prop.collider.handle);
            active.delete(id);
          }
          for (let i = pairs.length - 1; i >= 0; i--) {
            if (pairs[i].some(car => !branch.keep.has(car.id))) pairs.splice(i, 1);
          }
        }
        const step = Math.min(time - seconds, dt, ...dynamic.map(car => car.nextSample - seconds));
        const next = seconds + step;
        if (vehicleResponse) {
          scene.draw(1 + seconds * fps);
          for (const car of kinematics) if (!car.track) {
            car.origin.copy(car.node.position);
            car.rotation.copy(car.node.quaternion);
          }
        }
        moveCars(next);
        world.timestep = step;
        const withinTake = seconds < visibleEnd - 1e-10;
        const candidates = vehicleResponse && (!vehiclePairs || withinTake)
          ? kinematics.filter(car => (!branched || branch.keep.has(car.id)) && !car.track && nearSolid(car, active, step)) : [];
        const motions = pairs.length && withinTake && kinematics.some(car => !car.track)
          ? new Map(kinematics.map(car => [car, carStep(THREE, car, step)])) : null;
        const carContacts = motions
          ? pairs.filter(([a, b]) => (!a.track || !b.track) && carPairContact(a, b, motions.get(a), motions.get(b))) : [];
        const snapshot = candidates.length || carContacts.length ? world.takeSnapshot() : null;
        advance();
        if (snapshot) {
          // Probe for real solver contacts. Replay only this tick with both masses
          // dynamic, so the first impact already sends a reciprocal impulse.
          const activatedByProp = candidates.filter(car => {
            let hit = false;
            for (const [handle, id] of carColliders) if (id === car.id) {
              const shell = world.getCollider(handle);
              world.contactPairsWith(shell, solid => {
                if (hit || !propByCollider.has(solid.handle)) return;
                world.contactPair(shell, solid, manifold => {
                  for (let i = 0; i < manifold.numContacts(); i++) {
                    if (manifold.contactImpulse(i) > 1e-5) hit = true;
                  }
                });
              });
            }
            return hit;
          });
          const activated = new Set([...activatedByProp, ...carContacts.flat().filter(car => !car.track)]);
          for (const pair of carContacts) {
            if (reportedPairs.has(pair)) continue;
            reportedPairs.add(pair);
            const [a, b] = pair.map(car => car.id).sort();
            vehicleCollisions.push({ a, b, at: Math.round((1 + seconds * fps) * 1e9) / 1e9 });
          }
          if (activated.size) {
            queue.drainCollisionEvents(() => {});
            const restored = rapier.World.restoreSnapshot(snapshot);
            for (const car of kinematics) car.body = restored.getRigidBody(car.handle);
            for (const prop of active.values()) {
              prop.body = restored.getRigidBody(prop.body.handle);
              prop.collider = restored.getCollider(prop.collider.handle);
            }
            world.free();
            world = restored;
            moveCars(next);
            for (const car of activated) {
              totalSamples += Math.ceil(Math.max(0, (times.at(-1) - seconds) * hz - 1e-8)) + 1;
              if (totalSamples > maxPoses) throw new Error('A simulação do impacto excede 120.000 poses. Reduza o take ou o número de peças.');
              respondToImpact(rapier, THREE, world, carColliders, car, step, vehiclePairs);
              const { x, y, z } = car.origin;
              const { x: qx, y: qy, z: qz, w } = car.rotation;
              car.track = { at: Math.round((1 + seconds * fps) * 1e9) / 1e9, hz, poses: [[x, y, z, qx, qy, qz, w]] };
              car.firstSample = seconds;
              car.nextSample = seconds + dt;
              dynamic.push(car);
              vehicleTracks[car.id] = car.track;
            }
            advance();
          }
        }
        if (vehiclePairs) reboundCarPairs();
        markImpacts(next);
        seconds = next;
        for (const car of dynamic) if (seconds >= car.nextSample - 1e-10) {
          car.resuming = false;
          // Cache pivot velocity at source-frame boundaries. Rapier reports COM velocity.
          // Sparse samples keep the sidecar small and independent of editorial timing.
          const index = car.track.poses.length;
          const frame = car.track.at + index * fps / hz;
          if (Math.abs(frame - Math.round(frame)) < 1e-7 || seconds >= visibleEnd - 1e-10) {
            const spin = new THREE.Vector3().copy(car.body.angvel());
            const offset = new THREE.Vector3().copy(car.body.translation()).sub(car.body.worldCom());
            const v = offset.crossVectors(spin, offset).add(car.body.linvel());
            const samples = car.track.pivot_motion ??= {};
            samples[index] = [v.x,-v.z,v.y,spin.x,-spin.z,spin.y].map(x => Math.round(x*1e7)/1e7);
          }
          // Rapier's own linvel (centre of mass) and angvel, unrounded, beside the raw pose of the same index: the first
          // tick after the handover, then the tick each whole source frame falls in. Source time only: the sidecar stays
          // the same under any clock.
          if (index === 1 || Math.ceil(frame - 1e-9) < frame + fps / hz - 1e-9 || seconds >= visibleEnd - 1e-10) {
            const v = car.body.linvel(), w = car.body.angvel();
            (car.track.rapier_state ??= {})[index] = [v.x, v.y, v.z, w.x, w.y, w.z];
          }
          car.track.poses.push(samplePose(car.body));
          car.nextSample = car.firstSample + car.track.poses.length * dt;
          if (car.raw) confirmResume(car);
        }
      }
      seconds = time;
      const { edits, captures } = schedule.get(time);
      // Capture the parent pose first at a shared boundary; the edited pose then starts without interpolation.
      for (const segment of captures) if (segment.body) {
        const {body,track} = segment;
        const index = track.poses.length;
        const frame = track.at + index * fps / hz;
        if (index && (Math.abs(frame-Math.round(frame)) < 1e-7 || seconds >= visibleEnd-1e-10)) {
          const w = new THREE.Vector3().copy(body.angvel());
          const offset = new THREE.Vector3().copy(body.translation()).sub(body.worldCom());
          const v = offset.crossVectors(w,offset).add(body.linvel());
          (track.pivot_motion ??= {})[index] = [v.x,-v.z,v.y,w.x,-w.z,w.y];
        }
        track.poses.push(samplePose(body));
      }
      for (const segment of edits) {
        const id = segment.entry.id;
        if (branched && !branch.keep.has(id)) continue;
        const previous = active.get(id);
        if (previous) {
          propByCollider.delete(previous.collider.handle);
          world.removeRigidBody(previous.body);
          previous.body = null;
        }
        const [position, rotation] = authoredPose(THREE, segment.entry, segment.event);
        const resume = segment.event.at === 1 && spec.prop_resume?.[id];
        const grounded = !resume && position.y === 0 && !segment.entry.pitch && !segment.entry.roll;
        const desc = rapier.RigidBodyDesc.dynamic().setSleeping(grounded).setCcdEnabled(true).setSoftCcdPrediction(.08)
          .setTranslation(position.x, position.y, position.z).setRotation(rotation)
          .setLinearDamping(.12).setAngularDamping(.45);
        segment.body = world.createRigidBody(desc);
        segment.collider = world.createCollider(segment.shape, segment.body);
        if (resume) {
          const [x,y,z] = resume.velocity, [a,b,c] = resume.spin;
          const spin = new THREE.Vector3(a,c,-b);
          const offset = new THREE.Vector3().copy(segment.body.worldCom()).sub(position);
          segment.body.setLinvel(new THREE.Vector3(x,z,-y).add(spin.clone().cross(offset)),true);
          segment.body.setAngvel(spin,true);
        }
        if (vehicleResponse) {
          for (const [handle, carId] of carColliders) {
            const contact = segment.collider.contactCollider(world.getCollider(handle), 0);
            if (contact && contact.distance < -placementTolerance) {
              throw new ImpactPlacementError(
                `“${id}” começa dentro do carro “${carId}” no quadro-fonte ${segment.event.at}. Mova a peça para fora do carro ou escolha outro quadro.`,
              );
            }
          }
        }
        propByCollider.set(segment.collider.handle, segment);
        active.set(id, segment);
        const { x, y, z } = position;
        segment.track.poses.push([x, y, z, rotation.x, rotation.y, rotation.z, rotation.w]);
      }
    }
    return { schema: 1, engine: rapier.version(), hz,
      tracks: Object.fromEntries(Object.entries(tracks).filter(([, segments]) => segments.length)),
      ...(dynamic.length ? { vehicle_tracks: vehicleTracks } : {}),
      ...(vehicleCollisions.length ? { vehicle_collisions: vehicleCollisions } : {}) };
  } finally {
    queue.free();
    world.free();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const scene = JSON.parse(await readFile(process.argv[2], 'utf8'));
    process.stdout.write(JSON.stringify(await simulateImpacts(scene)));
  } catch (error) {
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
