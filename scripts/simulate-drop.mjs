import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { carryPose } from '../web/carry-motion.js';

const hz = 240;
const gravity = -9.81;
// Solver model of the baked poses, independent of `schema` (the payload layout). Absent = original solver.
//   1: PGS=4, CCD, soft CCD 0.1 m.
//   2: v1 + 2 substeps per tick (poses are still one per 1/240 s) + contact natural frequency 240 Hz.
// Any change to the integration parameters below must bump this number.
export const SOLVER_VERSION = 2;
const substeps = 2;
const contactFrequency = 240;

export async function simulateDrop(scene) {
  const { default: rapier } = await import('@dimforge/rapier3d-compat');
  await rapier.init();
  const box = scene.objects.find(({ id }) => id === scene.physics_drop);
  const [x, y, z] = box.location;
  const [width, depth, height] = box.scale;
  const half = height / 2;
  const yaw = (box.rotation_z ?? 0) * Math.PI / 360;
  const carry = scene.physics_carry;
  const actor = carry && scene.objects.find(({ id }) => id === carry.actor);
  const support = carry && scene.objects.find(({ id }) => id === carry.support);
  const release = carry?.release_at ?? 0;
  const initial = carry ? carryPose(carry, actor, box, release).center : [x, z + half, -y];
  const previous = carry ? carryPose(carry, actor, box, release - 1 / hz).center : initial;
  const velocity = initial.map((position, i) => (position - previous[i]) * hz);
  const world = new rapier.World({ x: 0, y: gravity, z: 0 });
  try {
    world.timestep = 1 / hz / substeps;
    // Extra internal PGS passes: a flat 20 m impact otherwise slid 1-2 cm sideways and sank 1-2 cm into the floor.
    world.integrationParameters.numInternalPgsIterations = 4;
    // Stiffer soft contacts: at 19.8 m/s the default 30 Hz let a 1 cm plate sink 1.2 cm (fully under the floor) for a tick.
    world.integrationParameters.raw.contact_natural_frequency = contactFrequency;
    world.createCollider(rapier.ColliderDesc.cuboid(65, 0.1, 65).setTranslation(0, -0.1, 0));
    if (support) {
      const [x, y, z] = support.location;
      const [w, d, h] = support.scale;
      world.createCollider(rapier.ColliderDesc.cuboid(w / 2, h / 2, d / 2).setTranslation(x, z + h / 2, -y));
    }
    // Soft CCD predicts contacts one tick ahead (0.1 m > 19.8 m/s * 1/240 s at the 20 m limit); full CCD stops
    // tunnelling beyond it. Without both, a 20 m drop sank 5 cm into the floor and a 150 m drop fell through.
    const body = world.createRigidBody(rapier.RigidBodyDesc.dynamic().setCcdEnabled(true).setSoftCcdPrediction(0.1)
      .setTranslation(...initial).setLinvel(...velocity)
      .setRotation({ x: 0, y: Math.sin(yaw), z: 0, w: Math.cos(yaw) }));
    world.createCollider(rapier.ColliderDesc.cuboid(width / 2, half, depth / 2)
      .setRestitution(0).setFriction(0.8), body);
    const read = () => {
      const { x, y, z } = body.translation();
      const { x: qx, y: qy, z: qz, w } = body.rotation();
      return [x, y, z, qx, qy, qz, w];
    };
    const poses = [read()];
    // First sampled contact with the top of the floor (world Y = 0).
    let impactTick = !carry && z === 0 ? 0 : null;
    for (let tick = 1; tick <= 10 * hz && !body.isSleeping(); tick++) {
      for (let step = 0; step < substeps; step++) world.step();
      const pose = read();
      poses.push(pose);
      if (impactTick === null) {
        const [, centerY, , qx, qy, qz, qw] = pose;
        const extent = Math.abs(qx * qy + qz * qw) * width
          + Math.abs(1 - 2 * (qx * qx + qz * qz)) * half
          + Math.abs(qy * qz - qx * qw) * depth;
        if (centerY <= extent + 0.0005) impactTick = tick;
      }
    }
    if (!body.isSleeping() || impactTick === null) {
      throw new Error('A caixa não atingiu o repouso no piso do piloto.');
    }
    return { schema: 1, solver_version: SOLVER_VERSION, engine: rapier.version(), hz, object: box.id, impact_tick: impactTick, poses,
      ...(carry && { release_seconds: release, release_velocity: velocity }) };
  } finally {
    world.free();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scene = JSON.parse(await readFile(process.argv[2], 'utf8'));
  process.stdout.write(JSON.stringify(await simulateDrop(scene)));
}
