import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { engine } from '../scripts/node-scene.mjs';
import { footSide, owner, skins } from '../web/ual-rig.js';

const fixture = JSON.parse(await readFile(new URL('fixtures/ual-stop-24.json', import.meta.url)));
const runtime = await engine();
const { Vector3 } = runtime.THREE;

function take(model, id) {
  const spec = structuredClone(fixture);
  spec.objects[0].actor.model = model;
  spec.objects[0].id = id;
  spec.direction = { version: 'direction/1', performances: [{ actor: id, root: 'trajectory' }] };
  return spec;
}

async function build(spec) {
  await runtime.preloadRiders(spec);
  const view = runtime.buildScene(spec);
  const id = spec.objects[0].id, root = view.getSceneObject(id);
  function at(q) {
    view.draw(q);
    view.scene.updateMatrixWorld(true);
    return view.getDirectedState(id);
  }
  return { view, root, at };
}

const delta = (a, b) => Math.hypot(...a.map((x, i) => x - b[i]));
function origins(root) {
  const points = {};
  root.traverse(b => {
    if (b.isBone) points[b.name] = b.matrixWorld.elements.slice(12, 15);
  });
  assert.equal(Object.keys(points).length, 65);
  return points;
}

for (const model of ['universal_pro', 'universal_female']) for (const id of ['atriz', 'ator']) {
  test(model + ' ' + id + ' • both sides of blend, hold, roll and release', async t => {
    const { root, at } = await build(take(model, id));
    const { windows, issues } = at(1).transition;
    assert.deepEqual(windows, [[61.480000000000004, 73, 121, 132.52]]);
    assert.deepEqual(issues.map(x => x.frame), [73, 121]);
    for (const issue of issues) assert.ok(Math.abs(issue.speed - 1.30) < 1e-6 && issue.reason);
    const boundaries = new Set([...windows.flat(), 73.01, 120.99]);
    // Each integer beat is a heel strike. Locate all support changes on
    // the actual local clock, including those between displayed frames.
    const first = at(1).transition.beat, last = at(192).transition.beat;
    for (let n = Math.floor(first) - 1; n <= last; n++) {
      for (const offset of [0, .25, .47, 1.08]) {
        const beat = n + offset;
        if (beat <= first || beat >= last) continue;
        let a = 1, b = 192;
        for (let i = 0; i < 36; i++) {
          const m = (a + b) / 2;
          if (at(m).transition.beat < beat) a = m;
          else b = m;
        }
        boundaries.add((a + b) / 2);
      }
    }
    let worst = { metres: 0 };
    for (const frame of boundaries) {
      at(frame - .00001);
      const left = origins(root);
      at(frame + .00001);
      for (const [bone, point] of Object.entries(origins(root))) {
        const metres = delta(left[bone], point);
        assert.ok(metres <= .001, JSON.stringify({ frame, bone, metres }));
        if (metres > worst.metres) worst = { frame, bone, metres };
      }
    }
    t.diagnostic(JSON.stringify({ boundaries: boundaries.size, worst }));
    at(67.234);
    const before = origins(root);
    for (const q of [190, 41.2, 85, 134.5, 67.234]) at(q);
    assert.deepEqual(origins(root), before);
  });

  test(model + ' ' + id + ' • skin, lengths and uninterrupted pause', async t => {
    const { root, at } = await build(take(model, id));
    const parts = skins(root), points = [];
    for (const mesh of parts) {
      for (let i = 0; i < mesh.geometry.attributes.position.count; ++i) {
        if (footSide(owner(mesh, i))) points.push([mesh, i]);
      }
    }
    const p = new Vector3(), plants = new Map(), lengths = new Map();
    let depth = 0, drift = 0, pause = 0, released = 0;
    for (let q = 1; q <= 192; q += .25) {
      const { transition } = at(q);
      if (q >= 73 && q <= 121) {
        assert.equal(root.position.length(), 0);
        assert.equal(transition.weight, 0);
        assert.deepEqual(transition.feet.map(f => f.state), ['plant', 'plant']);
        ++pause;
      }
      for (const [mesh, i] of points) {
        mesh.getVertexPosition(i, p).applyMatrix4(mesh.matrixWorld);
        depth = Math.max(depth, -p.y);
        assert.ok(p.y >= -.003, JSON.stringify({ q, i, y: p.y }));
      }
      for (const { side, state, point, residual } of transition.feet) {
        assert.ok(residual < 1e-5);
        for (const name of ['calf_', 'foot_']) {
          const bone = root.getObjectByName(name + side.toLowerCase());
          const length = bone.getWorldPosition(p).distanceTo(bone.parent.getWorldPosition(new Vector3()));
          if (!lengths.has(bone)) lengths.set(bone, length);
          assert.ok(Math.abs(lengths.get(bone) - length) < 1e-5);
        }
        if (state !== 'plant') {
          plants.delete(side);
          if (q > 121 && q <= 145 && state === 'swing') ++released;
          continue;
        }
        const { part, index } = point, mesh = parts[part];
        assert.equal(footSide(owner(mesh, index)), side);
        mesh.getVertexPosition(index, p).applyMatrix4(mesh.matrixWorld);
        assert.ok(Math.abs(p.y) <= .003);
        if (!plants.has(side)) plants.set(side, { part, index, x: p.x, z: p.z });
        const anchor = plants.get(side);
        assert.deepEqual([part, index], [anchor.part, anchor.index]);
        drift = Math.max(drift, Math.hypot(p.x - anchor.x, p.z - anchor.z));
      }
    }
    assert.equal(pause, 193);
    assert.ok(released && points.length && drift <= .010);
    t.diagnostic(JSON.stringify({ vertices: points.length, depth, drift }));
  });
}

test('motion follows scaled distance and local time, discontinuous velocity is reported only for the linear route', async () => {
  const spec = take('universal_female', 'atriz'), object = spec.objects[0];
  const normal = await build(spec);
  object.scale = [1.5, 1.5, 1.5];
  for (const key of [object, ...object.keyframes]) key.location[0] *= 1.5;
  spec.object_speed_windows = { atriz: [{ start: 2.75, end: 3, rate: 0 }] };
  const scaled = await build(spec);
  for (const q of [1, 25, 67, 73, 92, 121, 132]) {
    const a = normal.at(q), b = scaled.at(q > 67 ? q + 6 : q);
    assert.ok(Math.abs(a.transition.beat - b.transition.beat) < 1e-9);
    assert.equal(a.transition.weight, b.transition.weight);
    assert.equal(a.seconds, b.seconds);
  }
  const smooth = take('universal_pro', 'ator');
  smooth.objects[0].interpolation = 'smooth';
  const alternative = await build(smooth);
  assert.deepEqual(alternative.at(73).transition.issues, []);
  assert.equal(alternative.at(121).pose.location[0], 0);
});

test('stationary and repeated nonzero marks retain a single pair of planted feet through each hold', async () => {
  const spec = take('universal_pro', 'atriz'), actor = spec.objects[0];
  actor.interpolation = 'smooth';
  actor.keyframes = [];
  const still = await build(spec);
  assert.equal(still.at(50).transition.weight, 0);
  actor.keyframes = [[37, -2.3], [57, -2.3], [109, .8], [145, .8], [192, 3.5]]
    .map(([frame, x]) => ({ frame, location: [x, 0, 0] }));
  const { at } = await build(spec);
  for (const [start, end] of [[37, 57], [109, 145]]) {
    const initial = at(start).transition.feet;
    for (let q = start; q <= end; q += .5) {
      const { transition } = at(q);
      assert.equal(transition.weight, 0);
      for (const [i, foot] of transition.feet.entries()) {
        assert.equal(foot.state, 'plant');
        assert.ok(delta(foot.point.position, initial[i].point.position) < .010);
      }
    }
  }
  assert.ok(at(80).transition.weight > 0);
});

// The proposal remains a separate input. No change to the linear reference.
function proposal(model = 'universal_female') {
  const spec = take(model, 'atriz'), actor = spec.objects[0];
  actor.interpolation = 'smooth';
  actor.keyframes.splice(2, 0, { frame: 133, location: [.36, 0, 0] });
  actor.keyframes.unshift({ frame: 61, location: [-.36, 0, 0] });
  return spec;
}

function skinProbe(root) {
  const p = new Vector3(), points = [], parts = skins(root);
  for (const mesh of parts) {
    for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
      const side = footSide(owner(mesh, i));
      if (side) points.push({ mesh, i, side });
    }
  }
  return feet => {
    const min = { L: Infinity, R: Infinity };
    for (const { mesh, i, side } of points) {
      const y = mesh.getVertexPosition(i, p).applyMatrix4(mesh.matrixWorld).y;
      min[side] = Math.min(min[side], y);
    }
    for (const { side, state, point, clearance } of feet) {
      const mesh = parts[point.part];
      mesh.getVertexPosition(point.index, p).applyMatrix4(mesh.matrixWorld);
      assert.ok(delta(point.position, p.toArray()) < 1e-8);
      assert.ok(Math.abs(clearance - min[side]) < 1e-8);
      assert.ok(min[side] >= -.003);
      if (state === 'plant') assert.ok(Math.abs(p.y) <= .003);
    }
    return min;
  };
}

test('initial pitch does not change the material points after returning upright', async () => {
  for (const [model, pitch, indices] of [['universal_pro', 5, [308, 2048]], ['universal_female', 10, [1885, 4446]]]) {
    const spec = proposal(model), actor = spec.objects[0];
    actor.pitch = pitch;
    actor.keyframes[0].pitch = 0;
    const { root, at } = await build(spec), probe = skinProbe(root);
    const first = at(104).transition;
    for (const q of [104, 141.5, 1, 61.25, 104]) {
      const { transition } = at(q);
      assert.deepEqual(transition.feet.map(f => f.point.index), indices);
      probe(transition.feet);
      if (q === 104) {
        assert.deepEqual(transition.feet.map(f => f.state), ['plant', 'plant']);
        assert.deepEqual(transition.issues, []);
        assert.deepEqual(transition, first);
      }
    }
  }
});

test('backward step has a local diagnostic, rotating to face the path preserves support', async () => {
  for (const yaw of [0, 180]) {
    const spec = proposal(), actor = spec.objects[0];
    for (const key of [actor, ...actor.keyframes]) {
      key.location[0] *= -1;
      key.rotation_z = yaw;
    }
    const { root, at } = await build(spec), probe = skinProbe(root);
    const pause = at(104).transition;
    assert.deepEqual(pause.issues, []);
    for (let q = 139; q <= 141.5; q += .125) {
      const { feet, issues } = at(q).transition;
      const left = feet.find(f => f.side === 'L');
      if (yaw) {
        assert.equal(left.state, 'plant');
        assert.deepEqual(issues, []);
        probe(feet);
      } else {
        assert.equal(left.state, 'invalid');
        assert.ok(left.issue);
        assert.ok(issues.some(i => i.frame === q && i.interval[0] <= 139 && i.interval[1] >= 141.5 && /recuo/.test(i.reason)));
        if (q === 141.5) {
          assert.ok(left.point.position[1] > .003);
          assert.ok(issues.some(i => i.side === 'L' && /alcance/.test(i.reason)));
        }
      }
    }
    assert.deepEqual(at(104).transition, pause);
  }
});

test('triple scale keeps beat and marks while limiting penetration on the solved skin', async () => {
  const spec = proposal(), normal = await build(spec), actor = spec.objects[0];
  actor.scale = [3, 3, 3];
  for (const key of [actor, ...actor.keyframes]) key.location[0] *= 3;
  const { root, at } = await build(spec), probe = skinProbe(root);
  for (const q of [61.25, 104, 139, 141.5, 61.125, 61.25, 192]) {
    const ref = normal.at(q), state = at(q), { transition } = state;
    assert.ok(Math.abs(state.pose.location[0] - 3 * ref.pose.location[0]) < 1e-9);
    assert.equal(state.scale, 3);
    assert.ok(Math.abs(transition.beat - ref.transition.beat) < 1e-9);
    assert.deepEqual(transition.issues, []);
    probe(transition.feet);
  }
});
